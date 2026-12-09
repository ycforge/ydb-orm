import type {
  YdbTopicConsumerEventName,
  YdbTopicListenerEventName,
} from './topic-consumer.options.js';

export const CONSUMER_EVENT_NAMES: ReadonlySet<string> =
  new Set<YdbTopicConsumerEventName>(['started', 'idle', 'error', 'stop']);

export const LISTENER_EVENT_NAMES: ReadonlySet<string> =
  new Set<YdbTopicListenerEventName>([
    'consumer-started',
    'consumer-stopped',
    'consumer-failed',
  ]);

export function requestScopedError(className: string): Error {
  return new Error(
    `YdbTopicConsumer "${className}" is request-scoped; topic consumers are ` +
      'long-lived offset readers and cannot use Scope.REQUEST.',
  );
}

export function unlistedConsumerError(
  className: string,
  kind: 'YdbTopicConsumer' | 'YdbTopicEventsListener',
): Error {
  return new Error(
    `${kind} "${className}" is registered as a provider but not listed in any ` +
      'YdbTopicsModule.forFeature([...]); declare it in the list of the ' +
      'connection it should consume on.',
  );
}

export function duplicateConsumerNameError(
  name: string,
  first: { className: string; connectionName: string },
  second: { className: string; connectionName: string },
): Error {
  return new Error(
    `Duplicate topic consumer name "${name}" for connection ` +
      `"${first.connectionName}": "${first.className}" (connection ` +
      `"${first.connectionName}") and "${second.className}" (connection ` +
      `"${second.connectionName}"). Rename one of them via { consumer }.`,
  );
}

export function transactionalBatchSizeError(name: string, max: number): Error {
  return new Error(
    `Transactional topic consumer "${name}": batchSize ${max} is the maximum; ` +
      'YDB transactions are bounded in time and size — use larger batches only ' +
      'with a plain consumer.',
  );
}

export function transactionalPartialFailureError(name: string): Error {
  return new Error(
    `Transactional topic consumer "${name}": partialFailure is not supported — ` +
      'a transaction has a single commit unit.',
  );
}

export function partialFailureRequiresBatchError(className: string): Error {
  return new Error(
    `Topic consumer "${className}": partialFailure requires a batch handler ` +
      '(@OnTopicBatch).',
  );
}

export function transactionalWaitMsError(name: string): Error {
  return new Error(
    `Transactional topic consumer "${name}": waitMs must be 0 — reading inside ` +
      'a transaction holds the session; use the idle backoff instead.',
  );
}

export function transactionalIsolationError(name: string): Error {
  return new Error(
    `Transactional topic consumer "${name}": isolation must be ` +
      '"serializableReadWrite".',
  );
}

export function unknownConfigurationError(connectionName: string): Error {
  return new Error(
    `No YDB configuration named "${connectionName}" is registered; import ` +
      'YdbOrmModule.forRoot/YdbCoreModule.forRootAsync with { name: ' +
      `"${connectionName}" }.`,
  );
}

export function rawRequiresStringError(): Error {
  return new Error(
    'raw: true requires a topic path string; got a YdbTopicDefinition.',
  );
}

export function stringRequiresRawError(): Error {
  return new Error(
    'A string topic path requires { raw: true }; pass a YdbTopicDefinition for ' +
      'typed payloads.',
  );
}

export function handlerTopicMismatchError(
  methodName: string,
  className: string,
  expected: string,
  got: string | undefined,
): Error {
  return new Error(
    `Handler "${methodName}" of "${className}" must reference the consumer's ` +
      `topic "${expected}", got "${got ?? '<none>'}".`,
  );
}

export function classNotProviderError(className: string): Error {
  return new Error(
    `YdbTopicsModule.forFeature: "${className}" is not a provider of any ` +
      "module; add it to the module's providers.",
  );
}

export function handlerCountError(className: string): Error {
  return new Error(
    `Topic consumer "${className}" must declare exactly one handler: ` +
      '@OnTopicMessage or @OnTopicBatch (or inherit ' +
      'YdbTopicConsumerHost.process).',
  );
}

export function unknownTopicEventError(
  event: string,
  className: string,
): Error {
  return new Error(`Unknown topic event "${event}" on "${className}".`);
}

export function eventScopeError(
  event: string,
  className: string,
  expected: 'consumer' | 'listener',
): Error {
  return new Error(
    expected === 'consumer'
      ? `Event "${event}" cannot be used on consumer class "${className}": ` +
          'connection-level events belong to @YdbTopicEventsListener.'
      : `Event "${event}" cannot be used on listener class "${className}": ` +
          'consumer events belong to @YdbTopicConsumer.',
  );
}

export function listenerHandlerError(className: string): Error {
  return new Error(
    `Topic events listener "${className}" must not declare message handlers.`,
  );
}

export function decoratorOutsideClassError(className: string): Error {
  return new Error(
    `@OnTopicMessage()/@OnTopicBatch()/@OnTopicEvent() on "${className}" ` +
      'requires @YdbTopicConsumer() or @YdbTopicEventsListener() on the class.',
  );
}

export function undecoratedClassError(className: string): Error {
  return new Error(
    `YdbTopicsModule.forFeature: "${className}" is neither ` +
      '@YdbTopicConsumer nor @YdbTopicEventsListener decorated.',
  );
}

export function mixedClassError(className: string): Error {
  return new Error(
    `Class "${className}" cannot be both @YdbTopicConsumer and ` +
      '@YdbTopicEventsListener.',
  );
}

export function cannotStartListenerError(className: string): Error {
  return new Error(
    `@YdbTopicEventsListener "${className}" is not a consumer and cannot be ` +
      'started.',
  );
}

export function missingEventHandlerError(
  methodName: string,
  className: string,
): Error {
  return new Error(
    `Topic event handler "${methodName}" of "${className}" is not a method.`,
  );
}
