import type { Driver } from '@ydbjs/core';
import { topic, type TopicClient } from '@ydbjs/topic';
import type {
  TopicReader,
  TopicReaderOptions,
  TopicTxReader,
} from '@ydbjs/topic/reader';
import type {
  TopicWriter,
  TopicWriterOptions,
  TopicTxWriter,
} from '@ydbjs/topic/writer';
import type { YdbExecutor } from '../core/interfaces.js';
import { getActiveTransaction } from '../transaction/transaction-context.js';
import type { YdbTransactionManager } from '../transaction/transaction.manager.js';
import {
  assertMessageGroupOptions,
  resolveMessageGroupProducer,
} from './message-group.js';
import {
  getTopicTransactionBinding,
  resolveTopicTransaction,
} from './transaction-binding.js';

export interface YdbTopicOperationOptions {
  trx?: YdbExecutor;
}
/**
 * Writer options accepted by the raw facade.
 *
 * `partitionId` and `messageGroupId` are honoured by the SDK writer at runtime
 * but are missing from the `@ydbjs/topic/writer` typings, so they are declared
 * here. The two options are mutually exclusive.
 */
export type YdbTopicWriterOptions = Omit<TopicWriterOptions, 'tx'> & {
  partitionId?: bigint;
  messageGroupId?: string;
};
export type YdbTopicTxReader = Pick<TopicTxReader, 'read'>;
export type YdbTopicTxWriter = Pick<TopicTxWriter, 'write' | 'flush'>;
export type YdbTopicReader = TopicReader | YdbTopicTxReader;
export type YdbTopicWriter = TopicWriter | YdbTopicTxWriter;

/** Resolves true when the promise settles before the signal aborts. */
async function settlesWithin(
  promise: Promise<void>,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!signal) {
    await promise;
    return true;
  }
  if (signal.aborted) {
    // The graceful close is abandoned below, but its eventual rejection must
    // still be observed: attaching a handler keeps it from surfacing as an
    // unhandled rejection.
    void promise.catch(() => undefined);
    return false;
  }
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<boolean>((resolve) => {
    const handleAbort = (): void => resolve(false);
    onAbort = handleAbort;
    signal.addEventListener('abort', handleAbort, { once: true });
  });
  try {
    return await Promise.race([promise.then(() => true), aborted]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Raw SDK surface exposed as `YdbTopics.raw`. It works with existing topics and
 * carries none of the high-level guarantees (typed payloads, producer
 * ownership, consumer loop): transactional resources are owned by the SDK.
 */
export class YdbTopicSdkFacade implements AsyncDisposable {
  /**
   * Transaction manager of this configuration. Transactional topic flows use
   * it in a follow-up plan; the raw reader/writer routing resolves ambient
   * transactions from the async context instead.
   */
  private readonly transactions?: YdbTransactionManager;
  private readonly client: TopicClient;
  private readonly resources = new Set<TopicReader | TopicWriter>();
  private readonly closeController = new AbortController();
  private closed = false;
  private closing?: Promise<void>;

  constructor(
    private readonly driver: Driver,
    transactions?: YdbTransactionManager,
  ) {
    this.transactions = transactions;
    this.client = topic(driver);
  }

  /**
   * Whether a resource created right now would be transactional. Resolution is
   * side-effect free: no SDK resource is created, but the same transaction
   * errors (mixing, escaping a non-ambient transaction) are thrown.
   */
  usesTransaction(operation?: YdbTopicOperationOptions): boolean {
    this.assertOpen();
    return this.resolveTransaction(operation) !== undefined;
  }

  createReader(
    options: TopicReaderOptions,
    operation?: YdbTopicOperationOptions,
  ): YdbTopicReader {
    this.assertOpen();
    const tx = this.resolveTransaction(operation);
    if (tx) {
      const reader = this.client.createTxReader(tx, { ...options });
      return {
        read: (options) =>
          reader.read({
            ...options,
            signal:
              tx.signal && options?.signal
                ? AbortSignal.any([tx.signal, options.signal])
                : (tx.signal ?? options?.signal),
          }),
      };
    }
    const reader = this.client.createReader({ ...options });
    return this.track(reader);
  }

  createWriter(
    options: YdbTopicWriterOptions,
    operation?: YdbTopicOperationOptions,
  ): YdbTopicWriter {
    this.assertOpen();
    // Reject an invalid or conflicting group before any SDK resource exists:
    // the SDK itself rejects partitionId + messageGroupId with a bare Error.
    assertMessageGroupOptions({
      messageGroupId: options.messageGroupId,
      partitionId: options.partitionId,
    });
    // YDB requires producer === messageGroupId: default an omitted producer to
    // the group, so the raw facade matches the high-level behaviour.
    const producer = resolveMessageGroupProducer({
      producer: options.producer,
      messageGroupId: options.messageGroupId,
    });
    const resolved: YdbTopicWriterOptions = {
      ...options,
      ...(producer !== undefined ? { producer } : {}),
    };
    // Even a JS caller cannot bypass the transaction check via SDK options.tx.
    const sdkOptions = resolved as TopicWriterOptions;
    if (sdkOptions.tx !== undefined)
      throw new Error(
        'Pass the ORM transaction via { trx }, not writer options.tx.',
      );
    const tx = this.resolveTransaction(operation);
    if (tx) {
      const writer = this.client.createTxWriter(tx, { ...resolved });
      return {
        write: (payload, extra) => writer.write(payload, extra),
        flush: () => writer.flush(),
      };
    }
    const writer = this.client.createWriter({ ...resolved });
    return this.track(writer);
  }

  private track<T extends TopicReader | TopicWriter>(resource: T): T {
    // The tracking wrapper must keep the cancellation argument: plain writers
    // close with a signal that has to reach the SDK writer.
    const close: (signal?: AbortSignal) => Promise<void> =
      resource.close.bind(resource);
    const destroy = resource.destroy.bind(resource);
    resource.close = async (signal?: AbortSignal) => {
      try {
        await close(signal);
      } finally {
        destroy();
        this.resources.delete(resource);
      }
    };
    resource.destroy = (reason?: Error) => {
      destroy(reason);
      this.resources.delete(resource);
    };
    resource[Symbol.asyncDispose] = () => resource.close();
    if (Symbol.dispose in resource)
      resource[Symbol.dispose] = () => resource.destroy();
    this.resources.add(resource);
    return resource;
  }

  /**
   * Closes every tracked resource. The core close is cached and, without a
   * signal, unbounded. With a signal the returned per-call promise is bounded:
   * on timeout/abort the core's graceful waits are aborted (each tracked
   * resource is destroyed) and the call settles instead of hanging. A core
   * close already started without a signal still gets the deadline.
   *
   * A signal that is already aborted destroys the resources immediately: a
   * graceful close is never started for a shutdown that was already requested.
   */
  close(signal?: AbortSignal): Promise<void> {
    if (this.closing)
      return signal ? this.closeWithin(this.closing, signal) : this.closing;
    if (signal?.aborted) {
      this.closed = true;
      this.closeController.abort(signal.reason);
      this.destroyTracked();
      this.closing = Promise.resolve();
      return this.closing;
    }
    const core = this.startClose();
    return signal ? this.closeWithin(core, signal) : core;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  private startClose(): Promise<void> {
    this.closed = true;
    const core = (async () => {
      const resources = [...this.resources];
      const results = await Promise.allSettled(
        resources.map((resource) =>
          this.closeResource(resource, this.closeController.signal),
        ),
      );
      this.resources.clear();
      const errors = results
        .filter((result) => result.status === 'rejected')
        .map((result) => result.reason as unknown);
      if (errors.length)
        throw new AggregateError(errors, 'Failed to close topic resources.');
    })();
    this.closing = core;
    return core;
  }

  private async closeWithin(
    core: Promise<void>,
    signal: AbortSignal,
  ): Promise<void> {
    // The core result is authoritative when it settles before the deadline: a
    // real close failure must not be masked by a timeout that raced it.
    if (await settlesWithin(core, signal)) return;
    // The deadline elapsed: abort the core's per-resource graceful waits so
    // the core settles (every remaining tracked resource is destroyed) instead
    // of remaining pending forever. The settled result still propagates, so an
    // independent close failure is reported alongside the timeout.
    this.closeController.abort(signal.reason);
    await core;
  }

  private destroyTracked(): void {
    for (const resource of [...this.resources]) this.destroyResource(resource);
    this.resources.clear();
  }

  private async closeResource(
    resource: TopicReader | TopicWriter,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) {
      this.destroyResource(resource);
      return;
    }
    if (await settlesWithin(resource.close(), signal)) return;
    // The graceful close outlived the shutdown deadline: release instead of
    // waiting. The tracking wrapper also untracks the resource on destroy.
    this.destroyResource(resource);
  }

  private destroyResource(resource: TopicReader | TopicWriter): void {
    try {
      resource.destroy();
    } catch {
      // A failing destroy must not stop the rest of the shutdown.
    }
    this.resources.delete(resource);
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('YdbTopicSdkFacade is closed.');
  }

  private resolveTransaction(operation?: YdbTopicOperationOptions) {
    const active = getActiveTransaction();
    const explicit = operation?.trx;
    // Resolve the explicit executor first: it may be a wrapper that inherited
    // the SDK transaction binding.
    const explicitTx = explicit
      ? resolveTopicTransaction(explicit, this.driver)
      : undefined;

    if (!active) return explicitTx;

    const activeBinding = getTopicTransactionBinding(active.trx);
    const belongsToAnotherDriver =
      activeBinding !== undefined && activeBinding.driver !== this.driver;

    if (belongsToAnotherDriver && !active.ambient) {
      // A non-ambient ALS context of another configuration does not constrain
      // resources of this facade instance.
      return explicitTx;
    }

    if (active.ambient) {
      const ambient = resolveTopicTransaction(active.trx, this.driver);
      if (explicitTx && explicitTx !== ambient)
        throw new Error('Topic transaction mixing detected.');
      return ambient;
    }

    // Non-ambient transaction: a resource without an explicit { trx } would
    // escape it (a writer would publish even on rollback). An explicit
    // transaction is allowed, but it must be the active one to prevent mixing
    // two transactions in the same async context.
    if (!explicitTx) {
      throw new Error(
        'Topic resource would escape the active transaction: ' +
          'pass { trx } or enable ambient transactions.',
      );
    }
    if (!belongsToAnotherDriver && activeBinding !== undefined) {
      const activeTx = resolveTopicTransaction(active.trx, this.driver);
      if (explicitTx !== activeTx)
        throw new Error('Topic transaction mixing detected.');
    }
    return explicitTx;
  }
}
