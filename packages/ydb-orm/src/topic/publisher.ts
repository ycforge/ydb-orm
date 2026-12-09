import type { YdbExecutor } from '../core/interfaces.js';
import type { YdbTopicDefinition } from './topic-definition.js';
import { validateTopicValue } from './topic-definition.js';
import { acquireProducer } from './producer-registry.js';
import {
  DuplicateSequenceNumberError,
  MissingSequenceNumberError,
  MixedSequencingError,
  PublishAcknowledgementError,
} from './errors.js';

export type YdbSequencing = 'auto' | 'manual';
export type YdbPublishStatus =
  'written' | 'skipped' | 'staged' | 'indeterminate';

export interface YdbPublishResult {
  readonly seqNo: bigint;
  readonly status: YdbPublishStatus;
}

/**
 * Result of a transactional (staged) publication: the message is committed
 * with the transaction. `seqNo` is present only when the SDK transaction
 * writer reports one.
 */
export interface YdbStagedPublishResult {
  readonly seqNo?: bigint;
  readonly status: 'staged';
}
export interface YdbPublishAggregate {
  /** Discriminates an aggregate from a staged result. */
  readonly status: 'aggregate';
  readonly acknowledged: number;
  readonly skipped: number;
  readonly indeterminate: number;
}
export interface YdbWriteTicket {
  readonly seqNo: bigint;
}
export interface YdbWriteExtra {
  seqNo?: bigint;
  metadata?: Record<string, Uint8Array | string>;
  createdAt?: Date;
}
export interface YdbWriterOptionsBase {
  producer?: string;
  maxBufferBytes?: bigint;
  flushIntervalMs?: number;
  sequencing?: YdbSequencing;
}
export type YdbWriterOptionsPlain = YdbWriterOptionsBase & { trx?: never };

type AckStatus = 'skipped' | 'written' | 'writtenInTx';
export interface SdkWriterLike {
  write(
    payload: Uint8Array,
    extra?: {
      seqNo?: bigint;
      createdAt?: Date;
      metadataItems?: Record<string, Uint8Array>;
    },
  ): bigint;
  flush(signal?: AbortSignal): Promise<bigint | undefined>;
  close(signal?: AbortSignal): Promise<void>;
  destroy?(reason?: Error): void;
}
export type SdkWriterFactory = (options: {
  topic: string;
  producer?: string;
  maxBufferBytes?: bigint;
  flushIntervalMs?: number;
  onAck?: (seqNo: bigint, status?: AckStatus) => void;
}) => SdkWriterLike;

/** SDK transaction writer surface used for staged publishing. */
export interface SdkTxWriterLike {
  write(
    payload: Uint8Array,
    extra?: {
      seqNo?: bigint;
      createdAt?: Date;
      metadataItems?: Record<string, Uint8Array>;
    },
  ): bigint;
  flush(): Promise<bigint | undefined>;
}
export type SdkTxWriterFactory = (options: {
  topic: string;
  producer?: string;
}) => SdkTxWriterLike;

interface PublishEntry {
  seqNo: bigint;
  status?: YdbPublishStatus;
}

// Process-wide claims: connection -> producer -> seqNo -> owning writer token.
// Nested maps keep arbitrary names unambiguous: no delimiter encoding can
// collide for connection/producer pairs.
const sharedClaims = new Map<string, Map<string, Map<bigint, symbol>>>();

function toBytes(value: Uint8Array | string): Uint8Array {
  return typeof value === 'string' ? new TextEncoder().encode(value) : value;
}

/** A topic value already validated and encoded for the SDK writer. */
export interface PreparedTopicWrite {
  readonly payload: Uint8Array;
  readonly metadata: Record<string, Uint8Array>;
}

/**
 * Validates and encodes without touching the SDK writer, so publication can
 * fail on an invalid value before an SDK resource is created.
 */
function prepareTopicWrite<T>(
  topic: YdbTopicDefinition<T>,
  value: T,
  metadata?: Record<string, Uint8Array | string>,
): PreparedTopicWrite {
  const validated = topic.schema
    ? validateTopicValue(topic.schema, value)
    : value;
  const items: Record<string, Uint8Array> = {};
  for (const [key, raw] of Object.entries(metadata ?? {}))
    items[key] = toBytes(raw);
  if (!items['content-type']) {
    items['content-type'] = new TextEncoder().encode(topic.codec.contentType);
  }
  return { payload: topic.codec.encode(validated), metadata: items };
}

function toStatus(status: AckStatus | undefined): YdbPublishStatus {
  switch (status) {
    case 'written':
      return 'written';
    case 'writtenInTx':
      return 'staged';
    case 'skipped':
      return 'skipped';
    default:
      return 'indeterminate';
  }
}

export class PlainTopicWriter<T> implements AsyncDisposable {
  private readonly sdk: SdkWriterLike;
  private readonly mode: YdbSequencing;
  private readonly releaseOwnership?: () => void;
  private readonly connectionName: string;
  private readonly producer?: string;
  private readonly token = Symbol('topic-writer');
  private readonly claims = new Set<bigint>();
  private readonly inFlight = new Map<bigint, PublishEntry>();
  private readonly earlyAcks = new Map<bigint, AckStatus | undefined>();
  private activeWrites = 0;
  private entries: PublishEntry[] = [];
  private closing?: Promise<void>;

  constructor(
    private readonly topic: YdbTopicDefinition<T>,
    connectionName: string,
    factory: SdkWriterFactory,
    options: YdbWriterOptionsPlain & { sequencing?: YdbSequencing },
  ) {
    this.mode = options.sequencing ?? 'auto';
    this.connectionName = connectionName;
    this.producer = options.producer;
    const releaseOwnership = options.producer
      ? acquireProducer(connectionName, options.producer)
      : undefined;
    try {
      this.sdk = factory({
        topic: topic.path,
        ...(options.producer ? { producer: options.producer } : {}),
        ...(options.maxBufferBytes
          ? { maxBufferBytes: options.maxBufferBytes }
          : {}),
        ...(options.flushIntervalMs
          ? { flushIntervalMs: options.flushIntervalMs }
          : {}),
        onAck: (seqNo, status) => this.onAck(seqNo, status),
      });
    } catch (error) {
      // No writer exists to release the producer, so release it here.
      releaseOwnership?.();
      throw error;
    }
    this.releaseOwnership = releaseOwnership;
  }

  write(value: T, extra?: YdbWriteExtra): YdbWriteTicket {
    return this.writePrepared(
      prepareTopicWrite(this.topic, value, extra?.metadata),
      extra,
    );
  }

  /**
   * Writes an already validated and encoded payload.
   *
   * @internal Publisher calls pre-flight this before they create the SDK
   * writer; the public entry point is {@link write}.
   */
  writePrepared(
    prepared: PreparedTopicWrite,
    extra?: YdbWriteExtra,
  ): YdbWriteTicket {
    if (this.closing) throw new Error('Writer is closing');
    const attemptedSeqNo = extra?.seqNo;
    if (this.mode === 'manual' && attemptedSeqNo === undefined)
      throw new MissingSequenceNumberError();
    if (this.mode === 'auto' && attemptedSeqNo !== undefined) {
      throw new MixedSequencingError(
        'seqNo is not allowed in auto sequencing mode.',
      );
    }
    if (attemptedSeqNo !== undefined) {
      if (this.inFlight.has(attemptedSeqNo) || this.claims.has(attemptedSeqNo))
        throw new DuplicateSequenceNumberError(attemptedSeqNo);
      if (this.producer !== undefined) {
        let byProducer = sharedClaims.get(this.connectionName);
        if (byProducer === undefined) {
          byProducer = new Map();
          sharedClaims.set(this.connectionName, byProducer);
        }
        let claimed = byProducer.get(this.producer);
        if (claimed === undefined) {
          claimed = new Map();
          byProducer.set(this.producer, claimed);
        }
        if (claimed.has(attemptedSeqNo))
          throw new DuplicateSequenceNumberError(attemptedSeqNo);
        claimed.set(attemptedSeqNo, this.token);
      }
      this.claims.add(attemptedSeqNo);
    }
    try {
      const sdkExtra = {
        ...(attemptedSeqNo !== undefined ? { seqNo: attemptedSeqNo } : {}),
        ...(extra?.createdAt ? { createdAt: extra.createdAt } : {}),
        metadataItems: prepared.metadata,
      };
      this.activeWrites++;
      try {
        const seqNo = this.sdk.write(prepared.payload, sdkExtra);
        this.register(seqNo);
        return { seqNo };
      } finally {
        this.activeWrites--;
        if (this.activeWrites === 0) this.earlyAcks.clear();
      }
    } catch (error) {
      // Auto sequence numbers are monotonic; a failed auto write cannot leave
      // an ACK that matches a later write.
      if (attemptedSeqNo !== undefined) {
        this.releaseClaim(attemptedSeqNo);
        this.earlyAcks.delete(attemptedSeqNo);
      }
      throw error;
    }
  }

  async flush(
    signal?: AbortSignal,
  ): Promise<readonly YdbPublishResult[] | YdbPublishAggregate> {
    signal?.throwIfAborted();
    await this.sdk.flush(signal);
    signal?.throwIfAborted();
    return this.collect();
  }

  /** Results still held by this writer, not yet returned through flush(). */
  get outstanding(): number {
    return this.entries.length;
  }

  /**
   * Shutdown drain: flushes the SDK buffer without collecting results, so a
   * later (or already in-flight) flush still observes its own entries.
   */
  async drain(signal?: AbortSignal): Promise<void> {
    // A concurrent close already flushes the buffer.
    if (this.closing) return this.closing;
    signal?.throwIfAborted();
    await this.sdk.flush(signal);
    signal?.throwIfAborted();
  }

  close(signal?: AbortSignal): Promise<void> {
    const existing = this.closing;
    if (existing) return existing;
    // Publish the closing state synchronously, before any SDK call may run, so
    // reentrant close() shares this promise and reentrant write() is rejected.
    const closing = Promise.resolve().then(() => this.teardown(signal));
    this.closing = closing;
    return closing;
  }

  /**
   * Shutdown path: destroys the SDK writer without flushing.
   *
   * A graceful close() flushes before closing, and that flush drains the result
   * buffer. When shutdown races an in-flight publish, the publish must still
   * observe its own acknowledgement, so abort() never calls flush()/collect()
   * and keeps the entries intact for the publish's own flush.
   */
  abort(reason?: Error): Promise<void> {
    const existing = this.closing;
    if (existing) return existing;
    const aborting = Promise.resolve().then(() => this.teardownAbort(reason));
    this.closing = aborting;
    return aborting;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  private async teardown(signal?: AbortSignal): Promise<void> {
    try {
      await this.flush(signal);
    } finally {
      try {
        await this.sdk.close(signal);
      } finally {
        this.releaseRemainingClaims();
        this.entries = [];
        this.inFlight.clear();
        this.earlyAcks.clear();
        this.releaseOwnership?.();
      }
    }
  }

  private teardownAbort(reason?: Error): void {
    try {
      this.sdk.destroy?.(reason);
    } finally {
      this.releaseRemainingClaims();
      this.releaseOwnership?.();
    }
  }

  private register(seqNo: bigint): void {
    const entry: PublishEntry = { seqNo };
    this.entries.push(entry);
    if (!this.earlyAcks.has(seqNo)) {
      this.inFlight.set(seqNo, entry);
      return;
    }
    entry.status = toStatus(this.earlyAcks.get(seqNo));
    this.earlyAcks.delete(seqNo);
    this.releaseClaim(seqNo);
  }

  private onAck(seqNo: bigint, status?: AckStatus): void {
    const entry = this.inFlight.get(seqNo);
    if (entry) {
      this.inFlight.delete(seqNo);
      entry.status = toStatus(status);
      this.releaseClaim(seqNo);
      return;
    }
    if (this.activeWrites > 0) this.earlyAcks.set(seqNo, status);
  }

  private releaseClaim(seqNo: bigint): void {
    this.claims.delete(seqNo);
    if (this.producer === undefined) return;
    const byProducer = sharedClaims.get(this.connectionName);
    if (byProducer === undefined) return;
    const claimed = byProducer.get(this.producer);
    if (claimed === undefined || claimed.get(seqNo) !== this.token) return;
    claimed.delete(seqNo);
    if (claimed.size > 0) return;
    if (byProducer.get(this.producer) === claimed)
      byProducer.delete(this.producer);
    if (
      byProducer.size === 0 &&
      sharedClaims.get(this.connectionName) === byProducer
    )
      sharedClaims.delete(this.connectionName);
  }

  private releaseRemainingClaims(): void {
    for (const seqNo of [...this.claims]) this.releaseClaim(seqNo);
    this.claims.clear();
  }

  private collect(): readonly YdbPublishResult[] | YdbPublishAggregate {
    const results: YdbPublishResult[] = this.entries.map((entry) => ({
      seqNo: entry.seqNo,
      status: entry.status ?? 'indeterminate',
    }));
    const aggregate: YdbPublishAggregate = {
      status: 'aggregate',
      acknowledged: results.filter(
        (r) => r.status === 'written' || r.status === 'staged',
      ).length,
      skipped: results.filter((r) => r.status === 'skipped').length,
      indeterminate: results.filter((r) => r.status === 'indeterminate').length,
    };
    this.entries = [];
    if (aggregate.indeterminate > 0) {
      throw new PublishAcknowledgementError(
        `Publish was not acknowledged: ${aggregate.indeterminate} indeterminate.`,
        aggregate,
        results,
      );
    }
    return this.mode === 'manual' ? results : aggregate;
  }
}

export function createPlainWriter<T>(
  topic: YdbTopicDefinition<T>,
  connectionName: string,
  factory: SdkWriterFactory,
  options: YdbWriterOptionsPlain & { sequencing?: YdbSequencing },
): PlainTopicWriter<T> {
  return new PlainTopicWriter(topic, connectionName, factory, options);
}

export interface YdbPublishOptionsBase {
  /**
   * Explicit transaction of the owning configuration. A publish running in an
   * ambient transaction joins it without this option. A transactional publish
   * is staged: the message is committed (or discarded) with the transaction.
   */
  trx?: YdbExecutor;
  producer?: string;
  metadata?: Record<string, Uint8Array | string>;
  createdAt?: Date;
}
export interface YdbAutoEntry<T> {
  value: T;
  metadata?: Record<string, Uint8Array | string>;
  createdAt?: Date;
  seqNo?: never;
}
export interface YdbManualEntry<T> {
  value: T;
  seqNo: bigint;
  metadata?: Record<string, Uint8Array | string>;
  createdAt?: Date;
}

// Array.isArray does not narrow a readonly array out of a union, so a
// user-defined guard is required to keep publishTopic's result typed.
function isResultList(
  value: readonly YdbPublishResult[] | YdbPublishAggregate,
): value is readonly YdbPublishResult[] {
  return Array.isArray(value);
}

// Cleanup runs in `finally`, so its failure would replace a publication
// failure. The publication error keeps precedence and carries the cleanup
// error as `cause` for diagnostics. Best-effort only: a throwing `cause`
// getter or a frozen error must never replace the primary error.
function preservePrimaryError(primary: unknown, cleanup: unknown): void {
  try {
    if (!(primary instanceof Error) || primary.cause !== undefined) return;
    primary.cause = cleanup;
  } catch {
    // Annotation is optional; the primary error stays untouched.
  }
}

type PlainPublishAttempt =
  | {
      readonly ok: true;
      readonly value: readonly YdbPublishResult[] | YdbPublishAggregate;
    }
  | { readonly ok: false; readonly error: unknown };

async function runPlainPublish<T>(
  writer: PlainTopicWriter<T>,
  write: () => void,
): Promise<readonly YdbPublishResult[] | YdbPublishAggregate> {
  let attempt: PlainPublishAttempt;
  let cleanupFailure: { error: unknown } | undefined;
  try {
    write();
    attempt = { ok: true, value: await writer.flush() };
  } catch (error) {
    attempt = { ok: false, error };
  } finally {
    try {
      await writer.close();
    } catch (error) {
      cleanupFailure = { error };
    }
  }
  if (!attempt.ok) {
    if (cleanupFailure !== undefined) {
      preservePrimaryError(attempt.error, cleanupFailure.error);
    }
    throw attempt.error;
  }
  if (cleanupFailure !== undefined) throw cleanupFailure.error;
  return attempt.value;
}

export async function publishTopic<T>(
  topic: YdbTopicDefinition<T>,
  connectionName: string,
  factory: SdkWriterFactory,
  value: T,
  options: YdbPublishOptionsBase & { seqNo?: bigint } = {},
  // Shutdown tracking hook: the writer is registered before the first write.
  onWriter?: (writer: PlainTopicWriter<T>) => void,
): Promise<YdbPublishResult | YdbPublishAggregate> {
  const manual = options.seqNo !== undefined;
  // Validate and encode before the SDK writer exists: an invalid value must
  // not allocate (and then have to tear down) a writer.
  const prepared = prepareTopicWrite(topic, value, options.metadata);
  const writer = createPlainWriter(topic, connectionName, factory, {
    ...(options.producer ? { producer: options.producer } : {}),
    sequencing: manual ? 'manual' : 'auto',
  });
  onWriter?.(writer);
  const outcome = await runPlainPublish(writer, () =>
    writer.writePrepared(prepared, {
      ...(manual ? { seqNo: options.seqNo } : {}),
      ...(options.createdAt ? { createdAt: options.createdAt } : {}),
    }),
  );
  // A manual publish always produces exactly one entry result.
  return isResultList(outcome) ? outcome[0] : outcome;
}

/**
 * Publishes a batch through a single writer and closes it.
 *
 * The batch is not atomic. Entries are handed to the SDK one by one, and the
 * writer flushes on close, so when a later entry fails the entries accepted
 * before it may still be published by that flush. A rejected batch therefore
 * does not mean nothing was published, and retrying an auto-sequenced batch
 * can duplicate messages.
 */
export async function publishManyTopic<T>(
  topic: YdbTopicDefinition<T>,
  connectionName: string,
  factory: SdkWriterFactory,
  entries: readonly (YdbAutoEntry<T> | YdbManualEntry<T>)[],
  options: YdbPublishOptionsBase & { sequencing?: YdbSequencing } = {},
  // Shutdown tracking hook: the writer is registered before the first write.
  onWriter?: (writer: PlainTopicWriter<T>) => void,
): Promise<readonly YdbPublishResult[] | YdbPublishAggregate> {
  const mode = options.sequencing ?? 'auto';
  if (entries.length === 0) {
    return mode === 'manual'
      ? []
      : { status: 'aggregate', acknowledged: 0, skipped: 0, indeterminate: 0 };
  }
  const allManual = entries.every((e) => e.seqNo !== undefined);
  const allAuto = entries.every((e) => e.seqNo === undefined);
  if (!allManual && !allAuto) {
    throw new MixedSequencingError(
      'publishMany requires either all or none of the entries to have seqNo.',
    );
  }
  if ((mode === 'manual') !== allManual) {
    throw new MixedSequencingError(
      `Sequencing mode "${mode}" does not match the entries.`,
    );
  }
  // Validate and encode every entry before the SDK writer exists.
  const prepared = entries.map((entry) => ({
    write: prepareTopicWrite(topic, entry.value, {
      ...(options.metadata ?? {}),
      ...(entry.metadata ?? {}),
    }),
    ...(entry.seqNo !== undefined ? { seqNo: entry.seqNo } : {}),
    ...((entry.createdAt ?? options.createdAt)
      ? { createdAt: entry.createdAt ?? options.createdAt }
      : {}),
  }));
  const writer = createPlainWriter(topic, connectionName, factory, {
    ...(options.producer ? { producer: options.producer } : {}),
    sequencing: mode,
  });
  onWriter?.(writer);
  return runPlainPublish(writer, () => {
    for (const entry of prepared) {
      writer.writePrepared(entry.write, {
        ...(entry.seqNo !== undefined ? { seqNo: entry.seqNo } : {}),
        ...(entry.createdAt !== undefined
          ? { createdAt: entry.createdAt }
          : {}),
      });
    }
  });
}

/** Maps the SDK writer return value to a staged result, omitting a missing seqNo. */
function stagedResult(seqNo: unknown): YdbStagedPublishResult {
  return typeof seqNo === 'bigint'
    ? { seqNo, status: 'staged' }
    : { status: 'staged' };
}

/**
 * Stages a single message in an SDK transaction writer owned by the caller's
 * transaction. The message is published only when the transaction commits.
 *
 * The value is validated and encoded before the SDK writer is created, so an
 * invalid payload cannot allocate a transaction resource.
 */
export async function publishTopicTrx<T>(
  topic: YdbTopicDefinition<T>,
  factory: SdkTxWriterFactory,
  value: T,
  options: YdbPublishOptionsBase = {},
): Promise<YdbStagedPublishResult> {
  const prepared = prepareTopicWrite(topic, value, options.metadata);
  const writer = factory({
    topic: topic.path,
    ...(options.producer ? { producer: options.producer } : {}),
  });
  const seqNo = writer.write(prepared.payload, {
    ...(options.createdAt ? { createdAt: options.createdAt } : {}),
    metadataItems: prepared.metadata,
  });
  await writer.flush();
  return stagedResult(seqNo);
}

/**
 * Stages a batch in one SDK transaction writer: entries are written in order,
 * then flushed once, so the whole batch is committed (or discarded) with the
 * transaction. Manual sequencing keeps the same all-or-none validation as the
 * plain batch.
 */
export async function publishManyTopicTrx<T>(
  topic: YdbTopicDefinition<T>,
  factory: SdkTxWriterFactory,
  entries: readonly (YdbAutoEntry<T> | YdbManualEntry<T>)[],
  options: YdbPublishOptionsBase & { sequencing?: YdbSequencing } = {},
): Promise<readonly YdbStagedPublishResult[]> {
  const mode = options.sequencing ?? 'auto';
  if (entries.length === 0) return [];
  const allManual = entries.every((e) => e.seqNo !== undefined);
  const allAuto = entries.every((e) => e.seqNo === undefined);
  if (!allManual && !allAuto) {
    throw new MixedSequencingError(
      'publishMany requires either all or none of the entries to have seqNo.',
    );
  }
  if ((mode === 'manual') !== allManual) {
    throw new MixedSequencingError(
      `Sequencing mode "${mode}" does not match the entries.`,
    );
  }
  const prepared = entries.map((entry) => ({
    write: prepareTopicWrite(topic, entry.value, {
      ...(options.metadata ?? {}),
      ...(entry.metadata ?? {}),
    }),
    ...(entry.seqNo !== undefined ? { seqNo: entry.seqNo } : {}),
    ...((entry.createdAt ?? options.createdAt)
      ? { createdAt: entry.createdAt ?? options.createdAt }
      : {}),
  }));
  const writer = factory({
    topic: topic.path,
    ...(options.producer ? { producer: options.producer } : {}),
  });
  const results = prepared.map((entry) =>
    stagedResult(
      writer.write(entry.write.payload, {
        ...(entry.seqNo !== undefined ? { seqNo: entry.seqNo } : {}),
        ...(entry.createdAt !== undefined
          ? { createdAt: entry.createdAt }
          : {}),
        metadataItems: entry.write.metadata,
      }),
    ),
  );
  await writer.flush();
  return results;
}
