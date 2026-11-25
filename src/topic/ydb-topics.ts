import type { Driver } from '@ydbjs/core';
import type { YdbTransactionManager } from '../transaction/transaction.manager.js';
import { startPlainConsumer } from './consumer.js';
import type {
  YdbConsumeContext,
  YdbConsumeOptions,
  YdbConsumedMessage,
  YdbConsumerHandle,
  SdkReaderLike,
} from './consumer.js';
import {
  createPlainWriter,
  publishManyTopic,
  publishTopic,
} from './publisher.js';
import type {
  PlainTopicWriter,
  SdkWriterFactory,
  SdkWriterLike,
  YdbAutoEntry,
  YdbManualEntry,
  YdbPublishAggregate,
  YdbPublishOptionsBase,
  YdbPublishResult,
  YdbSequencing,
  YdbWriterOptionsPlain,
} from './publisher.js';
import { adaptPlainReader } from './reader-adapter.js';
import { YdbTopicSdkFacade } from './sdk-facade.js';
import type { YdbTopicDefinition } from './topic-definition.js';

/**
 * High-level topic facade. Publishing is typed and validated, plain consumption
 * owns the reader; `raw` keeps the SDK-level reader/writer surface.
 */
export class YdbTopics implements AsyncDisposable {
  readonly raw: YdbTopicSdkFacade;
  readonly connectionName: string;
  private readonly producer?: string;

  constructor(
    driver: Driver,
    options: {
      producer?: string;
      transactions?: YdbTransactionManager;
      connectionName?: string;
    } = {},
  ) {
    this.connectionName = options.connectionName ?? 'default';
    this.producer = options.producer;
    this.raw = new YdbTopicSdkFacade(driver, options.transactions);
  }

  /**
   * Plain publishing owns and closes its writer. A transactional writer means
   * the call runs inside an ambient transaction: it has no close() and its
   * messages would be committed with that transaction, so fail closed instead
   * of escaping it.
   */
  private readonly createPublishWriter: SdkWriterFactory = (
    options,
  ): SdkWriterLike => {
    const writer = this.raw.createWriter(options);
    if (!('close' in writer))
      throw new Error(
        'Plain topic publishing cannot run inside a transaction: ' +
          'publish outside the transaction or use topics.raw.',
      );
    return writer;
  };

  publish<T>(
    topic: YdbTopicDefinition<T>,
    value: T,
    options: YdbPublishOptionsBase & { seqNo: bigint },
  ): Promise<YdbPublishResult>;
  publish<T>(
    topic: YdbTopicDefinition<T>,
    value: T,
    options?: YdbPublishOptionsBase & { seqNo?: never },
  ): Promise<YdbPublishAggregate>;
  publish<T>(
    topic: YdbTopicDefinition<T>,
    value: T,
    options: YdbPublishOptionsBase & { seqNo?: bigint } = {},
  ): Promise<YdbPublishResult | YdbPublishAggregate> {
    return publishTopic(
      topic,
      this.connectionName,
      this.createPublishWriter,
      value,
      {
        ...options,
        producer: options.producer ?? this.producer,
      },
    );
  }

  publishMany<T>(
    topic: YdbTopicDefinition<T>,
    entries: readonly YdbManualEntry<T>[],
    options: YdbPublishOptionsBase & { sequencing: 'manual' },
  ): Promise<readonly YdbPublishResult[]>;
  publishMany<T>(
    topic: YdbTopicDefinition<T>,
    entries: readonly YdbAutoEntry<T>[],
    options?: YdbPublishOptionsBase & { sequencing?: 'auto' },
  ): Promise<YdbPublishAggregate>;
  publishMany<T>(
    topic: YdbTopicDefinition<T>,
    entries: readonly (YdbAutoEntry<T> | YdbManualEntry<T>)[],
    options: YdbPublishOptionsBase & { sequencing?: YdbSequencing } = {},
  ): Promise<readonly YdbPublishResult[] | YdbPublishAggregate> {
    return publishManyTopic(
      topic,
      this.connectionName,
      this.createPublishWriter,
      entries,
      {
        ...options,
        producer: options.producer ?? this.producer,
      },
    );
  }

  writer<T>(
    topic: YdbTopicDefinition<T>,
    options?: YdbWriterOptionsPlain & { sequencing?: 'auto' },
  ): PlainTopicWriter<T>;
  writer<T>(
    topic: YdbTopicDefinition<T>,
    options: YdbWriterOptionsPlain & { sequencing: 'manual' },
  ): PlainTopicWriter<T>;
  writer<T>(
    topic: YdbTopicDefinition<T>,
    options: YdbWriterOptionsPlain & { sequencing?: YdbSequencing } = {},
  ): PlainTopicWriter<T> {
    return createPlainWriter(
      topic,
      this.connectionName,
      this.createPublishWriter,
      {
        ...options,
        producer: options.producer ?? this.producer,
      },
    );
  }

  consume<T>(
    topic: YdbTopicDefinition<T>,
    options: YdbConsumeOptions,
    handler: (
      batch: readonly YdbConsumedMessage<T>[],
      ctx: YdbConsumeContext,
    ) => void | Promise<void>,
  ): YdbConsumerHandle {
    const { from, ...readerOptions } = options.readerOptions ?? {};
    const reader = this.raw.createReader({
      topic: {
        path: topic.path,
        ...(from !== undefined ? { readFrom: from } : {}),
        ...readerOptions,
      },
      consumer: options.consumer,
    });
    let adapted: SdkReaderLike;
    try {
      adapted = adaptPlainReader(reader);
    } catch (error) {
      // The plain reader is owned by the facade; release it right away instead
      // of keeping it open until the facade is closed.
      if ('close' in reader) void reader.close().catch(() => undefined);
      throw error;
    }
    return startPlainConsumer(
      { reader: adapted, connectionName: this.connectionName },
      topic,
      options,
      handler,
    );
  }

  close(): Promise<void> {
    return this.raw.close();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}
