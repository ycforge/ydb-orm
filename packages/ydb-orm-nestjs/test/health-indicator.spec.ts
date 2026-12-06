import 'reflect-metadata';
import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  jest,
} from '@jest/globals';
import { Inject, Injectable, Module } from '@nestjs/common';
import { createAuth } from '@ycforge/auth';
import type { ModuleRef } from '@nestjs/core';
import type { YdbExecutor } from '@ycforge/ydb-orm';
import { Test, TestingModule } from '@nestjs/testing';
import { HealthCheckService, TerminusModule } from '@nestjs/terminus';
import type { HealthIndicatorResult } from '@nestjs/terminus';
import {
  DEFAULT_YDB_HEALTH_TIMEOUT_MS,
  YdbCoreModule,
  YdbHealthIndicator,
  YDB_QUERY,
  getHealthIndicatorToken,
  getScopedToken,
} from '../src/index.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import type { ScriptedMockExecutor } from './helpers/ydb-mock.js';
import { unavailableError } from './helpers/ydb-responses.js';

/** Minimal driver stub: queries go through the overridden YDB_QUERY. */
function fakeDriver() {
  return { close: () => undefined } as any;
}

function coreOptions() {
  return {
    endpoint: 'grpc://localhost:2136/local',
    auth: createAuth({ type: 'anonymous' }),
    driverFactory: () => fakeDriver(),
    sync: false,
  };
}

function fakeModuleRef(
  resolve: (token: unknown, options: unknown) => unknown,
): ModuleRef {
  return { get: resolve } as unknown as ModuleRef;
}

interface QueryChain {
  parameter(): QueryChain;
  timeout(ms: number): QueryChain;
  signal(signal: AbortSignal): QueryChain;
  idempotent(): QueryChain;
  cancel(): QueryChain;
  then(resolve?: unknown, reject?: unknown): unknown;
}

function chainableQuery(overrides: Partial<QueryChain>): QueryChain {
  const query = {} as QueryChain;
  Object.assign(
    query,
    {
      parameter: () => query,
      timeout: () => query,
      signal: () => query,
      idempotent: () => query,
      cancel: () => query,
      then: () => new Promise(() => undefined),
    },
    overrides,
  );
  return query;
}

/**
 * Executor whose query never settles and ignores abort: only the race timer
 * can end the probe (the mocked `.timeout()` is a no-op).
 */
function neverSettlingExecutor(): {
  executor: YdbExecutor;
  state: { signal?: AbortSignal };
} {
  const state: { signal?: AbortSignal } = {};
  const query = chainableQuery({
    signal: (signal: AbortSignal) => {
      state.signal = signal;
      return query;
    },
  });
  const executor = (() => query) as unknown as YdbExecutor;
  return { executor, state };
}

/**
 * Executor whose execution promise can be rejected on demand, after the
 * deadline already settled the race.
 */
function deferredRejectExecutor(): {
  executor: YdbExecutor;
  reject: (reason: unknown) => void;
} {
  let rejectExecution: ((reason: unknown) => void) | undefined;
  const query = chainableQuery({
    then: (_resolve?: unknown, reject?: unknown) => {
      rejectExecution = reject as (reason: unknown) => void;
    },
  });
  const executor = (() => query) as unknown as YdbExecutor;
  return {
    executor,
    reject: (reason) => rejectExecution?.(reason),
  };
}

describe('#288: YdbHealthIndicator', () => {
  let openModules: TestingModule[];

  beforeEach(() => {
    openModules = [];
  });

  afterEach(async () => {
    for (const module of openModules) {
      await module.close().catch(() => undefined);
    }
    openModules = [];
  });

  function track(module: TestingModule): TestingModule {
    openModules.push(module);
    return module;
  }

  describe('unit: pingCheck', () => {
    it('выполняет SELECT 1 и возвращает status up с responseTime', async () => {
      const db = createScriptedExecutor();
      db.expect('SELECT 1').returnsRows();
      const indicator = new YdbHealthIndicator(db.executor);

      const result = await indicator.pingCheck('ydb');

      expect(result).toEqual({
        ydb: { status: 'up', responseTime: expect.any(Number) },
      });
      expect(db.calls[0].sql).toBe('SELECT 1;');
      expect(db.calls[0].awaited).toBe(true);
      expect(db.calls[0].timeoutMs).toBe(DEFAULT_YDB_HEALTH_TIMEOUT_MS);
      db.assertComplete();
    });

    it('передаёт timeout и AbortSignal в запрос', async () => {
      const db = createScriptedExecutor();
      db.expect('SELECT 1').returnsRows();
      const indicator = new YdbHealthIndicator(db.executor);

      await indicator.pingCheck('ydb', { timeout: 25 });

      expect(db.calls[0].timeoutMs).toBe(25);
      expect(db.calls[0].signal).toBeInstanceOf(AbortSignal);
      db.assertComplete();
    });

    it('резолвит plain down с message и code при ошибке запроса', async () => {
      const db = createScriptedExecutor();
      db.expect('SELECT 1').throws(unavailableError());
      const indicator = new YdbHealthIndicator(db.executor);

      const result = await indicator.pingCheck('ydb');

      expect(result.ydb.status).toBe('down');
      expect(result.ydb.message).toMatch(/session unavailable/);
      expect(typeof result.ydb.code).toBe('number');
      expect(typeof result.ydb.responseTime).toBe('number');
      db.assertComplete();
    });

    it('дробный timeout: целая задержка для запроса, исходное значение в сообщении', async () => {
      let receivedDelay: number | undefined;
      let executed = false;
      const query: any = {};
      query.parameter = () => query;
      query.timeout = (ms: number) => {
        // Mirrors the SDK/AbortSignal contract: the delay must be an integer.
        if (!Number.isInteger(ms)) {
          throw new RangeError('The value of "delay" must be an integer');
        }
        receivedDelay = ms;
        return query;
      };
      query.signal = () => query;
      query.idempotent = () => query;
      query.cancel = () => query;
      query.then = (resolve?: unknown, reject?: unknown) => {
        executed = true;
        return Promise.resolve([[]]).then(
          resolve as (value: unknown) => unknown,
          reject as (reason: unknown) => unknown,
        );
      };
      const executor = (() => query) as unknown as YdbExecutor;

      const result = await new YdbHealthIndicator(executor).pingCheck('ydb', {
        timeout: 100.5,
      });

      expect(executed).toBe(true);
      expect(receivedDelay).toBe(101);
      expect(result.ydb.status).toBe('up');
    });

    it('дробный timeout: дедлайн по ceil, сообщение с исходным значением', async () => {
      jest.useFakeTimers();
      try {
        const { executor } = neverSettlingExecutor();
        const indicator = new YdbHealthIndicator(executor);

        const resultPromise = indicator.pingCheck('ydb', { timeout: 100.5 });
        await jest.advanceTimersByTimeAsync(101);
        const result = await resultPromise;

        expect(result.ydb.status).toBe('down');
        expect(result.ydb.message).toBe('timeout of 100.5ms exceeded');
      } finally {
        jest.useRealTimers();
      }
    });

    it('жёсткий дедлайн на fake timers: down, signal aborted, таймеров не остаётся', async () => {
      jest.useFakeTimers();
      try {
        const { executor, state } = neverSettlingExecutor();
        const indicator = new YdbHealthIndicator(executor);

        const resultPromise = indicator.pingCheck('ydb', { timeout: 30 });
        expect(jest.getTimerCount()).toBe(1);

        await jest.advanceTimersByTimeAsync(30);
        const result = await resultPromise;

        expect(result).toEqual({
          ydb: {
            status: 'down',
            message: 'timeout of 30ms exceeded',
            responseTime: expect.any(Number),
          },
        });
        expect(state.signal?.aborted).toBe(true);
        expect(jest.getTimerCount()).toBe(0);
      } finally {
        jest.useRealTimers();
      }
    });

    it('поздний reject после дедлайна остаётся down и не даёт unhandledRejection', async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        const { executor, reject } = deferredRejectExecutor();
        const indicator = new YdbHealthIndicator(executor);

        jest.useFakeTimers();
        try {
          const resultPromise = indicator.pingCheck('ydb', { timeout: 10 });
          await jest.advanceTimersByTimeAsync(10);
          const result = await resultPromise;
          expect(result.ydb.status).toBe('down');
          expect(result.ydb.message).toBe('timeout of 10ms exceeded');
        } finally {
          jest.useRealTimers();
        }

        // The execution rejects only after the probe has already resolved.
        reject(unavailableError());
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    it('синхронная настройка дольше timeout не даёт status up', async () => {
      const busyExecutor = (() => {
        const until = performance.now() + 15;
        while (performance.now() < until) {
          // Busy-wait: the synchronous setup overruns the 5 ms deadline.
        }
        return chainableQuery({
          then: (resolve?: unknown, reject?: unknown) =>
            Promise.resolve([[]]).then(
              resolve as (value: unknown) => unknown,
              reject as (reason: unknown) => unknown,
            ),
        });
      }) as unknown as YdbExecutor;
      const indicator = new YdbHealthIndicator(busyExecutor);

      const result = await indicator.pingCheck('ydb', { timeout: 5 });

      expect(result).toEqual({
        ydb: {
          status: 'down',
          message: 'timeout of 5ms exceeded',
          responseTime: expect.any(Number),
        },
      });
    });

    it('getter code бросает — plain down без code', async () => {
      const db = createScriptedExecutor();
      const error = new Error('query failed');
      Object.defineProperty(error, 'code', {
        configurable: true,
        get() {
          throw new Error('code getter exploded');
        },
      });
      db.expect('SELECT 1').throws(error);
      const indicator = new YdbHealthIndicator(db.executor);

      const result = await indicator.pingCheck('ydb');

      expect(result.ydb.status).toBe('down');
      expect(result.ydb.message).toBe('query failed');
      expect('code' in result.ydb).toBe(false);
      db.assertComplete();
    });

    it('getter message бросает — plain down с unknown error', async () => {
      const db = createScriptedExecutor();
      const error = new Error('placeholder');
      Object.defineProperty(error, 'message', {
        configurable: true,
        get() {
          throw new Error('message getter exploded');
        },
      });
      db.expect('SELECT 1').throws(error);
      const indicator = new YdbHealthIndicator(db.executor);

      const result = await indicator.pingCheck('ydb');

      expect(result.ydb.status).toBe('down');
      expect(result.ydb.message).toBe('unknown error');
      expect('code' in result.ydb).toBe(false);
      db.assertComplete();
    });

    it('валидирует key, timeout и connection до запроса', async () => {
      const db = createScriptedExecutor();
      const indicator = new YdbHealthIndicator(db.executor);

      await expect(indicator.pingCheck('')).rejects.toThrow(Error);
      await expect(indicator.pingCheck('   ')).rejects.toThrow(Error);
      await expect(indicator.pingCheck('ydb', { timeout: 0 })).rejects.toThrow(
        Error,
      );
      await expect(indicator.pingCheck('ydb', { timeout: -1 })).rejects.toThrow(
        Error,
      );
      await expect(
        indicator.pingCheck('ydb', { timeout: Number.NaN }),
      ).rejects.toThrow(Error);
      await expect(
        indicator.pingCheck('ydb', { timeout: Number.POSITIVE_INFINITY }),
      ).rejects.toThrow(Error);
      await expect(
        indicator.pingCheck('ydb', {
          timeout: null as unknown as number,
        }),
      ).rejects.toThrow(Error);
      await expect(
        indicator.pingCheck('ydb', { timeout: 2_147_483_648 }),
      ).rejects.toThrow(/<= 2147483647/);
      await expect(
        indicator.pingCheck('ydb', { connection: '' }),
      ).rejects.toThrow(Error);

      expect(db.calls).toHaveLength(0);
      db.assertComplete();
    });

    it('не трогает ModuleRef для своей конфигурации', async () => {
      const db = createScriptedExecutor();
      db.expect('SELECT 1').returnsRows();
      const get = jest.fn((_token: unknown, _options: unknown) => undefined);
      const indicator = new YdbHealthIndicator(db.executor, {
        moduleRef: fakeModuleRef(get),
      });

      const result = await indicator.pingCheck('ydb');

      expect(result.ydb.status).toBe('up');
      expect(get).not.toHaveBeenCalled();
      db.assertComplete();
    });

    it('резолвит другую конфигурацию через ModuleRef (strict: false)', async () => {
      const own = createScriptedExecutor({ label: 'own' });
      const foreign = createScriptedExecutor({ label: 'foreign' });
      foreign.expect('SELECT 1').returnsRows();
      const get = jest.fn(
        (_token: unknown, _options: unknown) => foreign.executor,
      );
      const indicator = new YdbHealthIndicator(own.executor, {
        moduleRef: fakeModuleRef(get),
      });

      const result = await indicator.pingCheck('reporting', {
        connection: 'reporting',
      });

      expect(result.reporting.status).toBe('up');
      expect(get).toHaveBeenCalledWith(getScopedToken(YDB_QUERY, 'reporting'), {
        strict: false,
      });
      expect(own.calls).toHaveLength(0);
      expect(foreign.calls[0].sql).toBe('SELECT 1;');
      own.assertComplete();
      foreign.assertComplete();
    });

    it('возвращает down для незарегистрированной конфигурации', async () => {
      const own = createScriptedExecutor();
      const indicator = new YdbHealthIndicator(own.executor, {
        moduleRef: fakeModuleRef(() => {
          throw new Error('not found');
        }),
      });

      const result = await indicator.pingCheck('missing', {
        connection: 'missing',
      });

      expect(result).toEqual({
        missing: {
          status: 'down',
          message: 'YDB configuration "missing" is not registered',
          responseTime: expect.any(Number),
        },
      });
      own.assertComplete();
    });

    it('создание без executor — понятная ошибка', () => {
      expect(() => new YdbHealthIndicator(undefined as never)).toThrow(
        TypeError,
      );
    });
  });

  describe('DI', () => {
    async function createDefaultModule(db: ScriptedMockExecutor) {
      return track(
        await Test.createTestingModule({
          imports: [
            YdbCoreModule.forRootAsync({ useFactory: () => coreOptions() }),
          ],
        })
          .overrideProvider(YDB_QUERY)
          .useValue(db.executor)
          .compile(),
      );
    }

    it('доступен как YdbHealthIndicator в default-конфигурации', async () => {
      const db = createScriptedExecutor();
      db.expect('SELECT 1').returnsRows();
      const module = await createDefaultModule(db);
      await module.init();

      const indicator = module.get(YdbHealthIndicator);
      const result = await indicator.pingCheck('ydb');

      expect(result.ydb.status).toBe('up');
      expect(db.calls[0].awaited).toBe(true);
      db.assertComplete();
    });

    it('инжектится по классу через конструктор', async () => {
      const db = createScriptedExecutor();
      @Injectable()
      class Consumer {
        constructor(readonly health: YdbHealthIndicator) {}
      }

      const module = track(
        await Test.createTestingModule({
          imports: [
            YdbCoreModule.forRootAsync({ useFactory: () => coreOptions() }),
          ],
          providers: [Consumer],
        })
          .overrideProvider(YDB_QUERY)
          .useValue(db.executor)
          .compile(),
      );
      await module.init();

      expect(module.get(Consumer).health).toBe(module.get(YdbHealthIndicator));
    });

    it('именованные конфигурации изолированы', async () => {
      const dbDefault = createScriptedExecutor({ label: 'default' });
      const dbReporting = createScriptedExecutor({ label: 'reporting' });
      dbDefault.expect('SELECT 1').returnsRows();
      dbReporting.expect('SELECT 1').returnsRows();
      dbReporting.expect('SELECT 1').returnsRows();

      const module = track(
        await Test.createTestingModule({
          imports: [
            YdbCoreModule.forRootAsync({ useFactory: () => coreOptions() }),
            YdbCoreModule.forRootAsync({
              name: 'health-reporting',
              useFactory: () => coreOptions(),
            }),
          ],
        })
          .overrideProvider(YDB_QUERY)
          .useValue(dbDefault.executor)
          .overrideProvider(getScopedToken(YDB_QUERY, 'health-reporting'))
          .useValue(dbReporting.executor)
          .compile(),
      );
      await module.init();

      const defaultIndicator = module.get(YdbHealthIndicator);
      const reportingIndicator = module.get<YdbHealthIndicator>(
        getHealthIndicatorToken('health-reporting'),
      );

      expect(reportingIndicator).not.toBe(defaultIndicator);

      await reportingIndicator.pingCheck('reporting-db');
      expect(dbReporting.calls).toHaveLength(1);
      expect(dbDefault.calls).toHaveLength(0);

      await defaultIndicator.pingCheck('ydb');
      expect(dbDefault.calls).toHaveLength(1);

      // Cross-configuration ping through ModuleRef.
      await defaultIndicator.pingCheck('reporting-db', {
        connection: 'health-reporting',
      });
      expect(dbReporting.calls).toHaveLength(2);
      expect(dbDefault.calls).toHaveLength(1);

      dbDefault.assertComplete();
      dbReporting.assertComplete();
    });

    it('инжектится по scoped-токену', async () => {
      const db = createScriptedExecutor();
      @Injectable()
      class ReportingConsumer {
        constructor(
          @Inject(getHealthIndicatorToken('health-reporting'))
          readonly health: YdbHealthIndicator,
        ) {}
      }

      const module = track(
        await Test.createTestingModule({
          imports: [
            YdbCoreModule.forRootAsync({ useFactory: () => coreOptions() }),
            YdbCoreModule.forRootAsync({
              name: 'health-reporting',
              useFactory: () => coreOptions(),
            }),
          ],
          providers: [ReportingConsumer],
        })
          .overrideProvider(YDB_QUERY)
          .useValue(db.executor)
          .overrideProvider(getScopedToken(YDB_QUERY, 'health-reporting'))
          .useValue(db.executor)
          .compile(),
      );
      await module.init();

      expect(module.get(ReportingConsumer).health).toBe(
        module.get(getHealthIndicatorToken('health-reporting')),
      );
    });

    it('getHealthIndicatorToken: default → класс, named → стабильный symbol', () => {
      expect(getHealthIndicatorToken()).toBe(YdbHealthIndicator);
      expect(getHealthIndicatorToken('default')).toBe(YdbHealthIndicator);

      const reporting = getHealthIndicatorToken('reporting');
      expect(typeof reporting).toBe('symbol');
      expect(reporting).not.toBe(YdbHealthIndicator);
      expect(getHealthIndicatorToken('reporting')).toBe(reporting);
      expect(getHealthIndicatorToken('other')).not.toBe(reporting);
    });
  });

  describe('Terminus 12 compatibility', () => {
    it('Terminus 12: up агрегируется как ok, down — как error', async () => {
      @Module({
        imports: [
          YdbCoreModule.forRootAsync({ useFactory: () => coreOptions() }),
          TerminusModule.forRoot({ logger: false }),
        ],
      })
      class HealthAppModule {}

      const db = createScriptedExecutor();
      const module = track(
        await Test.createTestingModule({ imports: [HealthAppModule] })
          .overrideProvider(YDB_QUERY)
          .useValue(db.executor)
          .compile(),
      );
      await module.init();

      const health = module.get(HealthCheckService);
      const indicator = module.get(YdbHealthIndicator);

      db.expect('SELECT 1').returnsRows();
      const up = await health.check([() => indicator.pingCheck('ydb')]);
      expect(up.status).toBe('ok');
      expect(up.details.ydb.status).toBe('up');

      db.expect('SELECT 1').throws(unavailableError());
      await expect(
        health.check([() => indicator.pingCheck('ydb')]),
      ).rejects.toMatchObject({
        response: {
          status: 'error',
          error: { ydb: { status: 'down' } },
        },
      });

      db.assertComplete();
    });

    it('результат совместим с HealthIndicatorResult Terminus 12 (type-level)', async () => {
      const db = createScriptedExecutor();
      db.expect('SELECT 1').returnsRows();
      const indicator = new YdbHealthIndicator(db.executor);

      const v12: HealthIndicatorResult<'ydb'> =
        await indicator.pingCheck('ydb');

      expect(v12.ydb.status).toBe('up');
      db.assertComplete();
    });
  });
});
