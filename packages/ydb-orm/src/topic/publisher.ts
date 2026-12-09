import type { YdbExecutor } from '../core/interfaces.js';
import type { YdbTopicDefinition } from './topic-definition.js';
import { validateTopicValue } from './topic-definition.js';
import { acquireProducer } from './producer-registry.js';
import {
  assertMessageGroupOptions,
  resolveMessageGroupProducer,
} from './message-group.js';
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
 * with the transaction.
 *
 * `seqNo` is present only for an explicitly sequenced write (manual mode): an
 * auto-sequenced SDK writer assigns the real seqNo at send time and returns a
 * pre-initialization placeholder (`1n` until the session is ready), so a guessed
 * value is not reported as an acknowledgement.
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
  /**
   * Binds this writer to a YDB message group (`message_group_id`).
   *
   * YDB orders the pair `(producer, messageGroupId)` in write order for as long
   * as the writer exists. Ordering is therefore a property of one long-lived
   * writer: messages of one group written through this writer keep their order.
   * Group affinity is preserved across writers, but a one-shot `publish()` per
   * call gives only affinity, not cross-call ordering.
   *
   * At most 2048 characters, no control characters (`U+0000-U+001F`,
   * `U+007F`). Invalid values throw `TopicMessageGroupError`
   * (`TOPIC_MESSAGE_GROUP_INVALID`) before an SDK writer is created.
   *
   * YDB currently requires the writer init request to use the same
   * `producer_id` and `message_group_id` (the restriction will be lifted in a
   * future YDB release). An omitted `producer` therefore defaults to the group;
   * a mismatched pair throws `TopicMessageGroupError`
   * (`TOPIC_MESSAGE_GROUP_CONFLICT`) before an SDK writer or a producer claim
   * is created.
   */
  messageGroupId?: string;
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
  messageGroupId?: string;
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
  messageGroupId?: string;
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
  /** Manual mode: entries keyed by their stable seqNo. */
  private readonly inFlight = new Map<bigint, PublishEntry>();
  /** Manual mode: acks that arrived before their entry was registered. */
  private readonly earlyAcks = new Map<bigint, AckStatus | undefined>();
  /**
   * Auto mode: acks that arrived before their entry was registered. The SDK
   * acknowledges a prefix of the in-flight window in message order, so acks are
   * matched to the oldest unacknowledged entry, never to the guessed write()
   * return value (which is `1n` before the session is initialized).
   */
  private readonly pendingAcks: Array<{
    seqNo: bigint;
    status?: AckStatus;
  }> = [];
  private activeWrites = 0;
  private entries: PublishEntry[] = [];
  private closing?: Promise<void>;

  constructor(
    private readonly topic: YdbTopicDefinition<T>,
    connectionName: string,
    factory: SdkWriterFactory,
    options: YdbWriterOptionsPlain & { sequencing?: YdbSequencing },
  ) {
    // Fail before a producer claim and an SDK writer exist.
    assertMessageGroupOptions({ messageGroupId: options.messageGroupId });
    this.mode = options.sequencing ?? 'auto';
    this.connectionName = connectionName;
    // YDB requires producer === messageGroupId: default an omitted producer to
    // the group and reject a mismatched pair before claiming anything.
    const producer = resolveMessageGroupProducer({
      producer: options.producer,
      messageGroupId: options.messageGroupId,
    });
    this.producer = producer;
    const releaseOwnership = producer
      ? acquireProducer(connectionName, producer)
      : undefined;
    try {
      this.sdk = factory({
        topic: topic.path,
        ...(producer ? { producer } : {}),
        ...(options.maxBufferBytes
          ? { maxBufferBytes: options.maxBufferBytes }
          : {}),
        ...(options.flushIntervalMs
          ? { flushIntervalMs: options.flushIntervalMs }
          : {}),
        ...(options.messageGroupId !== undefined
          ? { messageGroupId: options.messageGroupId }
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
      const pendingBefore = this.pendingAcks.length;
      try {
        const seqNo = this.sdk.write(prepared.payload, sdkExtra);
        if (this.mode === 'manual') this.registerManual(seqNo);
        else this.registerAuto(seqNo);
        return { seqNo };
      } catch (error) {
        // Acks delivered during a failed write are not acknowledgements of a
        // sent message.
        if (this.mode === 'auto' && this.pendingAcks.length > pendingBefore) {
          this.pendingAcks.splice(pendingBefore);
        }
        throw error;
      } finally {
        this.activeWrites--;
        if (this.activeWrites === 0) this.earlyAcks.clear();
      }
    } catch (error) {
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
        this.pendingAcks.length = 0;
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

  /** Manual mode: seqNo is stable, so it is the matching key. */
  private registerManual(seqNo: bigint): void {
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

  /** Auto mode: the write() return value is a pre-init guess; match by order. */
  private registerAuto(guessedSeqNo: bigint): void {
    const entry: PublishEntry = { seqNo: guessedSeqNo };
    this.entries.push(entry);
    const ack = this.pendingAcks.shift();
    if (ack === undefined) return;
    entry.seqNo = ack.seqNo;
    entry.status = toStatus(ack.status);
  }

  private onAck(seqNo: bigint, status?: AckStatus): void {
    if (this.mode === 'auto') {
      // The SDK acknowledges the in-flight prefix in message order: attach the
      // ack (and the real seqNo) to the oldest entry without a status.
      const entry = this.entries.find(
        (candidate) => candidate.status === undefined,
      );
      if (entry !== undefined) {
        entry.seqNo = seqNo;
        entry.status = toStatus(status);
        return;
      }
      if (this.activeWrites > 0) this.pendingAcks.push({ seqNo, status });
      return;
    }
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
    this.pendingAcks.length = 0;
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
  /**
   * Binds this call to a YDB message group (`message_group_id`).
   *
   * A one-shot `publish()` creates its own writer, so the group gives partition
   * affinity only: consecutive calls with the same group are not ordered
   * relative to each other. Cross-message ordering requires one writer
   * (`writer({ messageGroupId })`) or a single `publishMany()` call, which
   * hands the whole batch to one writer in entry order.
   *
   * YDB currently requires the writer init request to use the same
   * `producer_id` and `message_group_id` (the restriction will be lifted in a
   * future YDB release). An omitted `producer` therefore defaults to the group;
   * a mismatched pair throws `TopicMessageGroupError`
   * (`TOPIC_MESSAGE_GROUP_CONFLICT`) before any SDK resource is created.
   */
  messageGroupId?: string;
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
  assertMessageGroupOptions({ messageGroupId: options.messageGroupId });
  const producer = resolveMessageGroupProducer({
    producer: options.producer,
    messageGroupId: options.messageGroupId,
  });
  // Validate and encode before the SDK writer exists: an invalid value must
  // not allocate (and then have to tear down) a writer.
  const prepared = prepareTopicWrite(topic, value, options.metadata);
  const writer = createPlainWriter(topic, connectionName, factory, {
    ...(producer ? { producer } : {}),
    ...(options.messageGroupId !== undefined
      ? { messageGroupId: options.messageGroupId }
      : {}),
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
  assertMessageGroupOptions({ messageGroupId: options.messageGroupId });
  const producer = resolveMessageGroupProducer({
    producer: options.producer,
    messageGroupId: options.messageGroupId,
  });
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
    ...(producer ? { producer } : {}),
    ...(options.messageGroupId !== undefined
      ? { messageGroupId: options.messageGroupId }
      : {}),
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

/**
 * Staged result: the auto SDK writer's synchronous seqNo is a pre-init guess,
 * so it is reported only for an explicitly sequenced (manual) write.
 */
function stagedResult(explicitSeqNo?: bigint): YdbStagedPublishResult {
  return explicitSeqNo !== undefined
    ? { seqNo: explicitSeqNo, status: 'staged' }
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
  assertMessageGroupOptions({ messageGroupId: options.messageGroupId });
  const producer = resolveMessageGroupProducer({
    producer: options.producer,
    messageGroupId: options.messageGroupId,
  });
  const prepared = prepareTopicWrite(topic, value, options.metadata);
  const writer = factory({
    topic: topic.path,
    ...(producer ? { producer } : {}),
    ...(options.messageGroupId !== undefined
      ? { messageGroupId: options.messageGroupId }
      : {}),
  });
  writer.write(prepared.payload, {
    ...(options.createdAt ? { createdAt: options.createdAt } : {}),
    metadataItems: prepared.metadata,
  });
  await writer.flush();
  // Auto-sequenced transaction writers return a pre-init placeholder; there is
  // no real seqNo to report before the message is actually sent.
  return stagedResult();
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
  assertMessageGroupOptions({ messageGroupId: options.messageGroupId });
  const producer = resolveMessageGroupProducer({
    producer: options.producer,
    messageGroupId: options.messageGroupId,
  });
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
    ...(producer ? { producer } : {}),
    ...(options.messageGroupId !== undefined
      ? { messageGroupId: options.messageGroupId }
      : {}),
  });
  const results = prepared.map((entry) => {
    writer.write(entry.write.payload, {
      ...(entry.seqNo !== undefined ? { seqNo: entry.seqNo } : {}),
      ...(entry.createdAt !== undefined ? { createdAt: entry.createdAt } : {}),
      metadataItems: entry.write.metadata,
    });
    return stagedResult(entry.seqNo);
  });
  await writer.flush();
  return results;
}
