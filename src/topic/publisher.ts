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
  flush(): Promise<bigint | undefined>;
  close(): Promise<void>;
}
export type SdkWriterFactory = (options: {
  topic: string;
  producer?: string;
  maxBufferBytes?: bigint;
  flushIntervalMs?: number;
  onAck?: (seqNo: bigint, status?: AckStatus) => void;
}) => SdkWriterLike;

const outstandingSeqNos = new Map<string, Set<bigint>>();

function seqKey(
  connectionName: string,
  producer: string | undefined,
): string | undefined {
  return producer ? `${connectionName}\u0000${producer}` : undefined;
}

function toBytes(value: Uint8Array | string): Uint8Array {
  return typeof value === 'string' ? new TextEncoder().encode(value) : value;
}

export class PlainTopicWriter<T> implements AsyncDisposable {
  private readonly sdk: SdkWriterLike;
  private readonly mode: YdbSequencing;
  private readonly releaseOwnership?: () => void;
  private readonly seqKey?: string;
  private readonly pending = new Map<bigint, YdbPublishStatus | undefined>();
  private readonly claims = new Set<bigint>();
  private order: bigint[] = [];
  private closed = false;

  constructor(
    private readonly topic: YdbTopicDefinition<T>,
    connectionName: string,
    factory: SdkWriterFactory,
    options: YdbWriterOptionsPlain & { sequencing?: YdbSequencing },
  ) {
    this.mode = options.sequencing ?? 'auto';
    if (options.producer)
      this.releaseOwnership = acquireProducer(connectionName, options.producer);
    this.seqKey = seqKey(connectionName, options.producer);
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
  }

  write(value: T, extra?: YdbWriteExtra): YdbWriteTicket {
    if (this.closed) throw new Error('Writer is closed');
    if (this.mode === 'manual' && extra?.seqNo === undefined)
      throw new MissingSequenceNumberError();
    if (this.mode === 'auto' && extra?.seqNo !== undefined) {
      throw new MixedSequencingError(
        'seqNo is not allowed in auto sequencing mode.',
      );
    }
    if (extra?.seqNo !== undefined) {
      if (this.seqKey) {
        const claimed = outstandingSeqNos.get(this.seqKey) ?? new Set<bigint>();
        if (claimed.has(extra.seqNo))
          throw new DuplicateSequenceNumberError(extra.seqNo);
        claimed.add(extra.seqNo);
        outstandingSeqNos.set(this.seqKey, claimed);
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
      const seqNo = this.sdk.write(this.topic.codec.encode(validated), {
        ...(extra?.seqNo !== undefined ? { seqNo: extra.seqNo } : {}),
        ...(extra?.createdAt ? { createdAt: extra.createdAt } : {}),
        ...(Object.keys(metadata).length ? { metadataItems: metadata } : {}),
      });
      this.pending.set(seqNo, undefined);
      this.order.push(seqNo);
      return { seqNo };
    } catch (error) {
      if (extra?.seqNo !== undefined) this.releaseSeqNo(extra.seqNo);
      throw error;
    }
  }

  async flush(
    signal?: AbortSignal,
  ): Promise<readonly YdbPublishResult[] | YdbPublishAggregate> {
    signal?.throwIfAborted();
    await this.sdk.flush();
    signal?.throwIfAborted();
    return this.collect();
  }

  async close(signal?: AbortSignal): Promise<void> {
    if (this.closed) return;
    try {
      await this.flush(signal);
    } finally {
      this.closed = true;
      try {
        await this.sdk.close();
      } finally {
        for (const seqNo of this.claims) this.releaseSeqNo(seqNo);
        this.claims.clear();
        this.order = [];
        this.pending.clear();
        this.releaseOwnership?.();
      }
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  private onAck(seqNo: bigint, status?: AckStatus): void {
    this.releaseSeqNo(seqNo);
    if (!this.pending.has(seqNo)) return;
    this.pending.set(
      seqNo,
      status === 'written'
        ? 'written'
        : status === 'writtenInTx'
          ? 'staged'
          : status === 'skipped'
            ? 'skipped'
            : 'indeterminate',
    );
  }

  private releaseSeqNo(seqNo: bigint): void {
    this.claims.delete(seqNo);
    if (!this.seqKey) return;
    outstandingSeqNos.get(this.seqKey)?.delete(seqNo);
  }

  private collect(): readonly YdbPublishResult[] | YdbPublishAggregate {
    const results: YdbPublishResult[] = this.order.map((seqNo) => ({
      seqNo,
      status: this.pending.get(seqNo) ?? 'indeterminate',
    }));
    const aggregate: YdbPublishAggregate = {
      acknowledged: results.filter(
        (r) => r.status === 'written' || r.status === 'staged',
      ).length,
      skipped: results.filter((r) => r.status === 'skipped').length,
      indeterminate: results.filter((r) => r.status === 'indeterminate').length,
    };
    this.order = [];
    this.pending.clear();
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
