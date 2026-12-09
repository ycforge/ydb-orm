import type {
  YdbConsumedMessage,
  YdbConsumeContext,
  YdbConsumerFailure,
  YdbConsumerHandle,
  YdbConsumerStats,
  YdbExecutor,
} from '@ycforge/ydb-orm';

/**
 * WorkerHost-style base class for a service with one topic: instead of
 * `@OnTopicMessage` the class extends this host and implements process().
 * The @YdbTopicConsumer decorator on the subclass is required. Additional
 * @OnTopicEvent methods are allowed. The payload type is declared explicitly in
 * the process() signature.
 */
export abstract class YdbTopicConsumerHost<T = unknown> {
  abstract process(
    msg: YdbConsumedMessage<T>,
    ctx: YdbConsumeContext & { trx?: YdbExecutor },
  ): void | Promise<void>;

  // Optional hooks, equivalent to @OnTopicEvent:
  onStarted?(handle: YdbConsumerHandle): void;
  onIdle?(): void;
  onError?(failure: YdbConsumerFailure): void;
  onStop?(stats: Readonly<YdbConsumerStats>): void;
}
