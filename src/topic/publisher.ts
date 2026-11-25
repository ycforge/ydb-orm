import type { YdbTopicDefinition } from './topic-definition.js';
import { validateTopicValue } from './topic-definition.js';
import { acquireProducer } from './producer-registry.js';
import {
  DuplicateSequenceNumberError,
  MissingSequenceNumberError,
  MixedSequencingError,
  PublishAcknowledgementError,
  TransactionNotSupportedError,
} from './errors.js';

export type YdbSequencing = 'auto' | 'manual';
export type YdbPublishStatus =
  'written' | 'skipped' | 'staged' | 'indeterminate';

export interface YdbPublishResult {
  readonly seqNo: bigint;
  readonly status: YdbPublishStatus;
}
export interface YdbPublishAggregate {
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

interface PublishEntry {
  seqNo: bigint;
  status?: YdbPublishStatus;
}

// Process-wide claims: connection+producer -> seqNo -> owning writer token.
const sharedClaims = new Map<string, Map<bigint, symbol>>();

function sharedClaimKey(
  connectionName: string,
  producer: string | undefined,
): string | undefined {
  return producer ? `${connectionName}\u0000${producer}` : undefined;
}

function toBytes(value: Uint8Array | string): Uint8Array {
  return typeof value === 'string' ? new TextEncoder().encode(value) : value;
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
  private readonly sharedKey?: string;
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
    this.sharedKey = sharedClaimKey(connectionName, options.producer);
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
      if (this.sharedKey) {
        const claimed =
          sharedClaims.get(this.sharedKey) ?? new Map<bigint, symbol>();
        if (claimed.has(attemptedSeqNo))
          throw new DuplicateSequenceNumberError(attemptedSeqNo);
        claimed.set(attemptedSeqNo, this.token);
        sharedClaims.set(this.sharedKey, claimed);
      }
      this.claims.add(attemptedSeqNo);
    }
    try {
      const validated = this.topic.schema
        ? validateTopicValue(this.topic.schema, value)
        : value;
      const metadata: Record<string, Uint8Array> = {};
      for (const [key, raw] of Object.entries(extra?.metadata ?? {}))
        metadata[key] = toBytes(raw);
      if (!metadata['content-type']) {
        metadata['content-type'] = new TextEncoder().encode(
          this.topic.codec.contentType,
        );
      }
      const payload = this.topic.codec.encode(validated);
      const sdkExtra = {
        ...(attemptedSeqNo !== undefined ? { seqNo: attemptedSeqNo } : {}),
        ...(extra?.createdAt ? { createdAt: extra.createdAt } : {}),
        ...(Object.keys(metadata).length ? { metadataItems: metadata } : {}),
      };
      this.activeWrites++;
      try {
        const seqNo = this.sdk.write(payload, sdkExtra);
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
    if (!this.sharedKey) return;
    const claimed = sharedClaims.get(this.sharedKey);
    if (!claimed || claimed.get(seqNo) !== this.token) return;
    claimed.delete(seqNo);
    if (claimed.size === 0 && sharedClaims.get(this.sharedKey) === claimed)
      sharedClaims.delete(this.sharedKey);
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
  trx?: never;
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

function assertNoTrx(options: { trx?: unknown }): void {
  if (options.trx !== undefined) throw new TransactionNotSupportedError();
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
  assertNoTrx(options);
  const manual = options.seqNo !== undefined;
  const writer = createPlainWriter(topic, connectionName, factory, {
    ...(options.producer ? { producer: options.producer } : {}),
    sequencing: manual ? 'manual' : 'auto',
  });
  onWriter?.(writer);
  const outcome = await runPlainPublish(writer, () =>
    writer.write(value, {
      ...(manual ? { seqNo: options.seqNo } : {}),
      ...(options.metadata ? { metadata: options.metadata } : {}),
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
  assertNoTrx(options);
  const mode = options.sequencing ?? 'auto';
  if (entries.length === 0) {
    return mode === 'manual'
      ? []
      : { acknowledged: 0, skipped: 0, indeterminate: 0 };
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
  const writer = createPlainWriter(topic, connectionName, factory, {
    ...(options.producer ? { producer: options.producer } : {}),
    sequencing: mode,
  });
  onWriter?.(writer);
  return runPlainPublish(writer, () => {
    for (const entry of entries) {
      writer.write(entry.value, {
        ...(entry.seqNo !== undefined ? { seqNo: entry.seqNo } : {}),
        metadata: { ...(options.metadata ?? {}), ...(entry.metadata ?? {}) },
        ...((entry.createdAt ?? options.createdAt)
          ? { createdAt: entry.createdAt ?? options.createdAt }
          : {}),
      });
    }
  });
}
