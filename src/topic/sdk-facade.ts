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
  getTopicTransactionBinding,
  resolveTopicTransaction,
} from './transaction-binding.js';

export interface YdbTopicOperationOptions {
  trx?: YdbExecutor;
}
export type YdbTopicWriterOptions = Omit<TopicWriterOptions, 'tx'>;
export type YdbTopicTxReader = Pick<TopicTxReader, 'read'>;
export type YdbTopicTxWriter = Pick<TopicTxWriter, 'write' | 'flush'>;
export type YdbTopicReader = TopicReader | YdbTopicTxReader;
export type YdbTopicWriter = TopicWriter | YdbTopicTxWriter;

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
    // Even a JS caller cannot bypass the transaction check via SDK options.tx.
    const sdkOptions = options as TopicWriterOptions;
    if (sdkOptions.tx !== undefined)
      throw new Error(
        'Pass the ORM transaction via { trx }, not writer options.tx.',
      );
    const tx = this.resolveTransaction(operation);
    if (tx) {
      const writer = this.client.createTxWriter(tx, { ...options });
      return {
        write: (payload, extra) => writer.write(payload, extra),
        flush: () => writer.flush(),
      };
    }
    const writer = this.client.createWriter({ ...options });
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

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.closing = (async () => {
      const results = await Promise.allSettled(
        [...this.resources].map((resource) => resource.close()),
      );
      // Release every resource even if a graceful close of one of them failed.
      for (const resource of this.resources) resource.destroy();
      this.resources.clear();
      const errors = results
        .filter((result) => result.status === 'rejected')
        .map((result) => result.reason as unknown);
      if (errors.length)
        throw new AggregateError(errors, 'Failed to close topic resources.');
    })();
    return this.closing;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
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
