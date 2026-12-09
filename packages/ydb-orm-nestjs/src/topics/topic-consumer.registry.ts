import { Scope, type Type } from '@nestjs/common';
import type { DiscoveryService, ModuleRef } from '@nestjs/core';
import {
  MAX_TRANSACTIONAL_BATCH_SIZE,
  bytesCodec,
  defineTopic,
  type YdbTopicDefinition,
  type YdbTopics,
  type YdbTransactionManager,
} from '@ycforge/ydb-orm';
import type { YdbTopicConsumerOptions } from './topic-consumer.options.js';
import { YdbTopicConsumerHost } from './topic-consumer-host.js';
import type { ResolvedRestartPolicy } from './consumer-restart.js';
import {
  resolveRestartPolicy,
  validateCriticalOption,
} from './consumer-restart.js';
import {
  getConsumerMeta,
  getEventMetas,
  getHandlerMetas,
  isTopicEventsListener,
  type YdbTopicConsumerMeta,
  type YdbTopicEventMeta,
  type YdbTopicHandlerMeta,
} from './topics.metadata.js';
import {
  CONSUMER_EVENT_NAMES,
  LISTENER_EVENT_NAMES,
  classNotProviderError,
  decoratorOutsideClassError,
  duplicateConsumerNameError,
  duplicateTopicHandlerError,
  eventScopeError,
  handlerCountError,
  handlerForeignTopicError,
  handlerTopicMismatchError,
  listenerHandlerError,
  missingEventHandlerError,
  missingTopicHandlerError,
  mixedClassError,
  multiTopicHandlerNeedsTopicError,
  partialFailureRequiresBatchError,
  requestScopedError,
  transactionalBatchSizeError,
  transactionalIsolationError,
  transactionalPartialFailureError,
  transactionalWaitMsError,
  undecoratedClassError,
  unknownConfigurationError,
  unknownTopicEventError,
  unlistedConsumerError,
  validateInvalidMessagePolicy,
} from './topics.validation.js';

export interface ConsumerTopicPlan {
  readonly topicPath: string;
  readonly raw: boolean;
  readonly topic: YdbTopicDefinition<unknown>;
  readonly handler: YdbTopicHandlerMeta & { readonly fromHost: boolean };
}

export interface ConsumerPlan {
  readonly kind: 'consumer';
  readonly cls: Type<unknown>;
  readonly instance: Record<string, any>;
  readonly connectionName: string;
  readonly consumerName: string;
  /** First topic path (compat for events/logs). */
  readonly topicPath: string;
  readonly raw: boolean;
  readonly topics: readonly ConsumerTopicPlan[];
  readonly options: YdbTopicConsumerOptions;
  readonly restart: ResolvedRestartPolicy;
  readonly events: readonly YdbTopicEventMeta[];
  /** Resolved once on bootstrap; a missing configuration is a config error. */
  topicsFacade?: YdbTopics;
  transactions?: YdbTransactionManager;
}

export interface ListenerPlan {
  readonly kind: 'listener';
  readonly cls: Type<unknown>;
  readonly instance: Record<string, any>;
  readonly connectionName: string;
  readonly events: readonly YdbTopicEventMeta[];
}

export type TopicPlan = ConsumerPlan | ListenerPlan;

interface DiscoveredProvider {
  metatype?: Type<unknown>;
  scope?: Scope;
}

interface LiveRegistration {
  readonly connectionName: string;
  readonly classes: ReadonlySet<Type<unknown>>;
}

const liveRegistrations = new Set<LiveRegistration>();

/**
 * Registers the forFeature class list of a live manager. The registry makes the
 * "decorated provider is listed somewhere" check possible without a global
 * hard-coded list. Returns the release callback.
 */
export function registerLiveConsumerList(
  connectionName: string,
  classes: readonly Type<unknown>[],
): () => void {
  const registration: LiveRegistration = {
    connectionName,
    classes: new Set(classes),
  };
  liveRegistrations.add(registration);
  return () => {
    liveRegistrations.delete(registration);
  };
}

export function isClassListed(cls: Type<unknown>): boolean {
  for (const registration of liveRegistrations)
    if (registration.classes.has(cls)) return true;
  return false;
}

/** Test seam: forget live registrations between independent containers. */
export function resetLiveConsumerLists(): void {
  liveRegistrations.clear();
}

export interface ResolveTopicPlansDeps {
  readonly moduleRef: ModuleRef;
  readonly discoveryService: DiscoveryService;
  readonly specs: readonly Type<unknown>[];
  readonly connectionName: string;
}

function providerScopeByClass(
  providers: readonly DiscoveredProvider[],
): Map<Type<unknown>, Scope | undefined> {
  const scopes = new Map<Type<unknown>, Scope | undefined>();
  for (const wrapper of providers) {
    if (!wrapper.metatype) continue;
    const existing = scopes.get(wrapper.metatype);
    // A single request-scoped wrapper makes the class request-scoped.
    if (existing === Scope.REQUEST) continue;
    scopes.set(wrapper.metatype, wrapper.scope);
  }
  return scopes;
}

function ensureNonEmptyString(value: string, field: string): void {
  if (value.trim().length === 0)
    throw new Error(`YdbTopicConsumer: "${field}" must be a non-empty string.`);
}

function validateEvents(
  events: readonly YdbTopicEventMeta[],
  instance: Record<string, any>,
  className: string,
  kind: 'consumer' | 'listener',
): void {
  const allowed =
    kind === 'consumer' ? CONSUMER_EVENT_NAMES : LISTENER_EVENT_NAMES;
  const foreign =
    kind === 'consumer' ? LISTENER_EVENT_NAMES : CONSUMER_EVENT_NAMES;
  for (const entry of events) {
    if (foreign.has(entry.event))
      throw eventScopeError(entry.event, className, kind);
    if (!allowed.has(entry.event))
      throw unknownTopicEventError(entry.event, className);
    if (typeof instance[entry.methodName] !== 'function')
      throw missingEventHandlerError(entry.methodName, className);
  }
}

function buildConsumerPlan(
  deps: ResolveTopicPlansDeps,
  cls: Type<unknown>,
  instance: Record<string, any>,
  meta: YdbTopicConsumerMeta,
  scopes: Map<Type<unknown>, Scope | undefined>,
): ConsumerPlan {
  const className = cls.name;
  if (scopes.get(cls) === Scope.REQUEST) throw requestScopedError(className);

  const options = meta.options;
  const connectionName = options.connection ?? deps.connectionName;
  if (connectionName.trim().length === 0)
    throw unknownConfigurationError(connectionName);
  const consumerName = options.consumer ?? className;
  ensureNonEmptyString(consumerName, 'consumer');
  validateInvalidMessagePolicy(consumerName, options);
  validateCriticalOption(consumerName, options.critical);
  const restart = resolveRestartPolicy(consumerName, options.restart);

  const topicPaths = meta.topicPaths;
  const singleTopic = topicPaths.length === 1;
  const handlerMetas = getHandlerMetas(cls.prototype);
  const host = instance instanceof YdbTopicConsumerHost;
  if (host && typeof instance.process !== 'function')
    throw handlerCountError(className);
  // A host owns the single process() handler for every topic; mixing it with
  // method handlers would leave the dispatch ambiguous.
  if (host && handlerMetas.length > 0) throw handlerCountError(className);

  const makeTopicPlan = (
    topicPath: string,
    handler: YdbTopicHandlerMeta,
    fromHost: boolean,
  ): ConsumerTopicPlan => {
    const topic = meta.raw
      ? (defineTopic<Uint8Array>({
          path: topicPath,
          codec: bytesCodec(),
        }) as unknown as YdbTopicDefinition<unknown>)
      : meta.definitions?.get(topicPath);
    if (topic === undefined)
      throw new Error(
        `YdbTopicConsumer "${className}": no definition for topic "${topicPath}".`,
      );
    return {
      topicPath,
      raw: meta.raw,
      topic,
      handler: { ...handler, fromHost },
    };
  };

  let topics: ConsumerTopicPlan[];
  if (host) {
    const handler: YdbTopicHandlerMeta = {
      kind: 'message',
      methodName: 'process',
    };
    topics = topicPaths.map((topicPath) =>
      makeTopicPlan(topicPath, handler, true),
    );
  } else if (singleTopic) {
    if (handlerMetas.length > 1) throw handlerCountError(className);
    if (handlerMetas.length === 0) throw handlerCountError(className);
    const handler = handlerMetas[0];
    if (typeof instance[handler.methodName] !== 'function')
      throw handlerCountError(className);
    if (meta.raw) {
      if (handler.topicPath !== undefined)
        throw handlerTopicMismatchError(
          handler.methodName,
          className,
          topicPaths[0],
          handler.topicPath,
        );
    } else if (handler.topicPath !== topicPaths[0]) {
      throw handlerTopicMismatchError(
        handler.methodName,
        className,
        topicPaths[0],
        handler.topicPath,
      );
    }
    topics = [makeTopicPlan(topicPaths[0], handler, false)];
  } else {
    if (handlerMetas.length === 0)
      throw missingTopicHandlerError(className, topicPaths[0]);
    const byTopic = new Map<string, YdbTopicHandlerMeta>();
    for (const handler of handlerMetas) {
      if (typeof instance[handler.methodName] !== 'function')
        throw handlerCountError(className);
      if (handler.topicPath === undefined)
        throw multiTopicHandlerNeedsTopicError(
          handler.methodName,
          className,
          topicPaths,
        );
      if (!topicPaths.includes(handler.topicPath))
        throw handlerForeignTopicError(
          handler.methodName,
          className,
          handler.topicPath,
        );
      if (byTopic.has(handler.topicPath))
        throw duplicateTopicHandlerError(className, handler.topicPath);
      byTopic.set(handler.topicPath, handler);
    }
    topics = topicPaths.map((topicPath) => {
      const handler = byTopic.get(topicPath);
      if (handler === undefined)
        throw missingTopicHandlerError(className, topicPath);
      return makeTopicPlan(topicPath, handler, false);
    });
  }

  for (const topic of topics) {
    const handler = topic.handler;
    const batchSize =
      handler.kind === 'message'
        ? 1
        : (handler.batchOptions?.batchSize ?? options.batchSize ?? 1);
    const waitMs = handler.batchOptions?.waitMs ?? options.waitMs;
    if (options.transactional) {
      if (batchSize > MAX_TRANSACTIONAL_BATCH_SIZE)
        throw transactionalBatchSizeError(
          consumerName,
          MAX_TRANSACTIONAL_BATCH_SIZE,
        );
      if (waitMs !== undefined && waitMs > 0)
        throw transactionalWaitMsError(consumerName);
      if (
        options.isolation !== undefined &&
        options.isolation !== 'serializableReadWrite'
      )
        throw transactionalIsolationError(consumerName);
      if (options.partialFailure !== undefined)
        throw transactionalPartialFailureError(consumerName);
    } else if (
      options.partialFailure !== undefined &&
      handler.kind !== 'batch'
    ) {
      throw partialFailureRequiresBatchError(className);
    }
  }

  const events = getEventMetas(cls.prototype);
  validateEvents(events, instance, className, 'consumer');

  return {
    kind: 'consumer',
    cls,
    instance,
    connectionName,
    consumerName,
    topicPath: topicPaths[0],
    raw: meta.raw,
    topics,
    options,
    restart,
    events,
  };
}

function buildListenerPlan(
  deps: ResolveTopicPlansDeps,
  cls: Type<unknown>,
  instance: Record<string, any>,
  scopes: Map<Type<unknown>, Scope | undefined>,
): ListenerPlan {
  const className = cls.name;
  if (scopes.get(cls) === Scope.REQUEST) throw requestScopedError(className);
  if (getHandlerMetas(cls.prototype).length > 0)
    throw listenerHandlerError(className);
  const events = getEventMetas(cls.prototype);
  validateEvents(events, instance, className, 'listener');
  return {
    kind: 'listener',
    cls,
    instance,
    connectionName: deps.connectionName,
    events,
  };
}

/**
 * Resolves the authoritative forFeature list into launch plans: instances come
 * from the container, decorators are validated before any SDK resource is
 * created. The list order is the launch order.
 */
export function resolveTopicPlans(deps: ResolveTopicPlansDeps): TopicPlan[] {
  const providers = deps.discoveryService.getProviders() as unknown as
    DiscoveredProvider[] | undefined;
  const providerList = providers ?? [];
  const scopes = providerScopeByClass(providerList);

  // A decorated provider that no live forFeature list declares would be
  // silently ignored; fail deterministically instead.
  const seen = new Set<Type<unknown>>();
  for (const wrapper of providerList) {
    const metatype = wrapper.metatype;
    if (!metatype || seen.has(metatype)) continue;
    seen.add(metatype);
    const consumer = getConsumerMeta(metatype) !== undefined;
    const listener = isTopicEventsListener(metatype);
    const decorated = consumer || listener;
    if (decorated && !isClassListed(metatype))
      throw unlistedConsumerError(
        metatype.name,
        consumer ? 'YdbTopicConsumer' : 'YdbTopicEventsListener',
      );
    if (
      !decorated &&
      (getHandlerMetas(metatype.prototype).length > 0 ||
        getEventMetas(metatype.prototype).length > 0)
    ) {
      throw decoratorOutsideClassError(metatype.name);
    }
  }

  const plans: TopicPlan[] = [];
  const consumerNames = new Map<string, string>();
  for (const cls of deps.specs) {
    const meta = getConsumerMeta(cls);
    const listener = isTopicEventsListener(cls);
    if (meta && listener) throw mixedClassError(cls.name);
    if (!meta && !listener) throw undecoratedClassError(cls.name);
    // Check the scope before resolving the instance: a request-scoped provider
    // cannot be resolved outside a request.
    if (scopes.get(cls) === Scope.REQUEST) throw requestScopedError(cls.name);

    let instance: Record<string, any>;
    try {
      instance = deps.moduleRef.get<Record<string, any>>(cls, {
        strict: false,
      });
    } catch {
      throw classNotProviderError(cls.name);
    }

    if (listener) {
      plans.push(buildListenerPlan(deps, cls, instance, scopes));
      continue;
    }

    const plan = buildConsumerPlan(deps, cls, instance, meta!, scopes);
    // Consumer names are unique per connection, not globally: two
    // configurations may legitimately use the same name.
    const key = `${plan.connectionName}\u0000${plan.consumerName}`;
    const duplicate = consumerNames.get(key);
    if (duplicate !== undefined)
      throw duplicateConsumerNameError(
        plan.consumerName,
        plan.connectionName,
        duplicate,
        cls.name,
      );
    consumerNames.set(key, cls.name);
    plans.push(plan);
  }
  return plans;
}
