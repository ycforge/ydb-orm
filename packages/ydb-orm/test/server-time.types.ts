import 'reflect-metadata';
import {
  createExecutor,
  wrapExecutorWithLogging,
  withRetryPolicy,
  YdbTransactionManager,
  type ConsoleQueryLogger,
  type YdbExecutor,
  type YdbServerTimeExecutor,
} from '../src/index.js';

declare const driver: import('@ydbjs/core').Driver;
declare const logger: ConsoleQueryLogger;
declare const legacy: YdbExecutor;
declare const thirdParty: YdbExecutor & { serverTime(): Promise<Date> };
declare const custom: YdbServerTimeExecutor & { extraMember(): string };

async function compileChecks(): Promise<void> {
  const executor = createExecutor(driver, {
    endpoint: 'grpc://localhost:2136/local',
  });
  const capable: YdbServerTimeExecutor = executor;
  void capable;

  const time: Date = await executor.serverTime();
  void time;

  await executor.transaction().execute(async (trx) => {
    const txTime: Date = await trx.serverTime();
    void txTime;
  });

  await new YdbTransactionManager(executor).runInTransaction(async (trx) => {
    const txTime: Date = await trx.serverTime();
    void txTime;
  });

  const logged = wrapExecutorWithLogging(executor, logger);
  const loggedTime: Date = await logged.serverTime();
  void loggedTime;
  await logged.transaction().execute(async (trx) => {
    const txTime: Date = await trx.serverTime();
    void txTime;
  });
  await new YdbTransactionManager(logged).runInTransaction(async (trx) => {
    const txTime: Date = await trx.serverTime();
    void txTime;
  });

  const retried = withRetryPolicy(executor, { sleep: async () => {} });
  const retriedTime: Date = await retried.serverTime();
  void retriedTime;
  await retried.transaction().execute(async (trx) => {
    const txTime: Date = await trx.serverTime();
    void txTime;
  });

  // Legacy executors keep the optional contract.
  await new YdbTransactionManager(legacy).runInTransaction(async (trx) => {
    const maybe: Date | undefined = await trx.serverTime?.();
    void maybe;
    // @ts-expect-error serverTime stays optional on legacy executors
    const required: Promise<Date> = trx.serverTime();
    void required;
  });

  // Unmarked third-party executors keep the optional contract even when
  // they expose a serverTime method structurally.
  await new YdbTransactionManager(thirdParty).runInTransaction(async (trx) => {
    const maybe: Date | undefined = await trx.serverTime?.();
    void maybe;
    // @ts-expect-error unmarked third-party executor is not branded capable
    const required: Promise<Date> = trx.serverTime();
    void required;
  });

  // A broad DI annotation loses the required capability.
  const broad: YdbExecutor = executor;
  await new YdbTransactionManager(broad).runInTransaction(async (trx) => {
    const maybe: Date | undefined = await trx.serverTime?.();
    void maybe;
    // @ts-expect-error broad annotation retains the optional contract
    const required: Promise<Date> = trx.serverTime();
    void required;
  });

  // Wrapper-specific members never survive callback inference.
  await new YdbTransactionManager(custom).runInTransaction(async (trx) => {
    const txTime: Date = await trx.serverTime();
    void txTime;
    // @ts-expect-error only YdbServerTimeExecutor members survive inference
    trx.extraMember();
  });
}

void compileChecks;
