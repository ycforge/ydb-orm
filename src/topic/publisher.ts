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
  private readonly inFlight = new Map<bigint, number>();
  private entries: PublishEntry[] = [];
  private closing?: Promise<void>;
  private ackSink?: Map<bigint, AckStatus | undefined>;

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
    if (this.mode === 'manual' && extra?.seqNo === undefined)
      throw new MissingSequenceNumberError();
    if (this.mode === 'auto' && extra?.seqNo !== undefined) {
      throw new MixedSequencingError(
        'seqNo is not allowed in auto sequencing mode.',
      );
    }
    if (extra?.seqNo !== undefined) {
      if (this.inFlight.has(extra.seqNo) || this.claims.has(extra.seqNo))
        throw new DuplicateSequenceNumberError(extra.seqNo);
      if (this.sharedKey) {
        const claimed =
          sharedClaims.get(this.sharedKey) ?? new Map<bigint, symbol>();
        if (claimed.has(extra.seqNo))
          throw new DuplicateSequenceNumberError(extra.seqNo);
        claimed.set(extra.seqNo, this.token);
        sharedClaims.set(this.sharedKey, claimed);
      }
      this.claims.add(extra.seqNo);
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
      let seqNo: bigint;
      // Each SDK write attempt owns a private sink: a reentrant write() must not
      // be able to discard an outer attempt's buffered ACK.
      const previousSink = this.ackSink;
      const sink = new Map<bigint, AckStatus | undefined>();
      this.ackSink = sink;
      try {
        seqNo = this.sdk.write(this.topic.codec.encode(validated), {
          ...(extra?.seqNo !== undefined ? { seqNo: extra.seqNo } : {}),
          ...(extra?.createdAt ? { createdAt: extra.createdAt } : {}),
          ...(Object.keys(metadata).length ? { metadataItems: metadata } : {}),
        });
      } finally {
        this.ackSink = previousSink;
      }
      this.register(seqNo, sink);
      return { seqNo };
    } catch (error) {
      if (extra?.seqNo !== undefined) this.releaseClaim(extra.seqNo);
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
        this.releaseOwnership?.();
      }
    }
  }

  private register(
    seqNo: bigint,
    acks: Map<bigint, AckStatus | undefined>,
  ): void {
    const index = this.entries.length;
    this.entries.push({ seqNo });
    if (!acks.has(seqNo)) {
      this.inFlight.set(seqNo, index);
      return;
    }
    const status = acks.get(seqNo);
    acks.delete(seqNo);
    this.entries[index].status = toStatus(status);
    this.releaseClaim(seqNo);
  }

  private onAck(seqNo: bigint, status?: AckStatus): void {
    const index = this.inFlight.get(seqNo);
    if (index !== undefined) {
      this.inFlight.delete(seqNo);
      this.entries[index].status = toStatus(status);
      this.releaseClaim(seqNo);
      return;
    }
    // An adapter may acknowledge synchronously from inside write(); keep the
    // status in the current attempt's sink until write() registers the entry.
    this.ackSink?.set(seqNo, status);
    // A late ACK still releases the claim it owns.
    this.releaseClaim(seqNo);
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
    this.inFlight.clear();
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
