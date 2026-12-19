import 'reflect-metadata';
import { describe, it, expect, afterEach } from '@jest/globals';
import { Interval } from '@ydbjs/value/primitive';
import { TestOnlyEncryptionProvider } from '@ycforge/js-dev-tools';
import {
  YdbBaseEntity,
  YdbEntity,
  YdbColumn,
  YdbPrimaryColumn,
  YdbCreateDateColumn,
  YdbUpdateDateColumn,
  AfterInsert,
  YdbSecurityAAD,
  YdbEncrypted,
  YdbQueryError,
  YdbEntityValidationError,
  configureEntities,
  InMemoryQueryCache,
  now,
  interval,
  add,
  inc,
  setNull,
  type YdbValidationProvider,
  type YdbValidationContext,
  type YdbValidationIssue,
} from '../src/index.js';
import type { Uuid, Utf8 } from '../src/index.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import { Order } from './fixtures/relation_shadow/order.entity.js';
import {
  createTransactionContext,
  runWithTransactionContext,
} from '../src/transaction/transaction-context.js';
import { YdbTransactionManager } from '../src/index.js';

const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';

@YdbEntity('we_jobs')
class JobEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbColumn('Utf8')
  declare name: Utf8;

  @YdbColumn('Int64')
  declare attempts: number;

  @YdbColumn('Timestamp')
  declare next_attempt_at: Date | null;

  @YdbColumn('Utf8')
  declare note?: Utf8;
}

@YdbEntity('we_stamped')
class StampedEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbColumn('Utf8')
  declare name: Utf8;

  @YdbCreateDateColumn()
  @YdbColumn('Timestamp')
  declare created_at: Date;

  @YdbUpdateDateColumn()
  @YdbColumn('Timestamp')
  declare updated_at: Date;
}

@YdbEntity('we_hook_jobs')
class HookJobEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbColumn('Timestamp')
  declare next_attempt_at: Date | null;

  failAfterInsert = false;

  @AfterInsert
  afterInsert(): void {
    if (this.failAfterInsert) throw new Error('after hook failed');
  }
}

@YdbEntity('we_secrets')
class SecretEntity extends YdbBaseEntity {
  @YdbSecurityAAD()
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbSecurityAAD()
  @YdbColumn('Utf8')
  declare tenant: Utf8;

  @YdbEncrypted({ blindIndex: false })
  declare secret: string;

  @YdbColumn('Timestamp')
  declare updated_at: Date;

  @YdbColumn('Int64')
  declare attempts: number;
}

class SpyEncryptionProvider extends TestOnlyEncryptionProvider {
  encryptCalls = 0;
  override async encrypt(
    ...args: Parameters<TestOnlyEncryptionProvider['encrypt']>
  ) {
    this.encryptCalls += 1;
    return super.encrypt(...args);
  }
}

function job(overrides: Partial<Record<keyof JobEntity, any>> = {}): JobEntity {
  const entity = new JobEntity();
  entity.uuid = UUID_A;
  entity.name = 'job';
  entity.attempts = 0;
  (entity as any).next_attempt_at = null;
  Object.assign(entity, overrides);
  return entity;
}

describe('write expressions (#320)', () => {
  afterEach(() => {
    for (const entity of [
      JobEntity,
      HookJobEntity,
      StampedEntity,
      SecretEntity,
      Order,
    ]) {
      entity.setExecutor(undefined);
      entity.setEncryptionProvider(undefined);
      entity.setBlindIndexProvider(undefined);
      entity.setValidationProvider(undefined);
      entity.setCacheProvider(undefined);
    }
  });

  it('binds interval as a typed parameter with no ISO text in SQL', async () => {
    const db = createScriptedExecutor();
    configureEntities([JobEntity], { executor: db.executor });
    db.expect(/UPDATE `we_jobs`/).returnsRows({
      uuid: UUID_A,
      next_attempt_at: new Date(),
    });
    await JobEntity.updateBy(
      { uuid: UUID_A },
      { next_attempt_at: add(now(), interval('PT5M')) },
    );
    const call = db.calls[0];
    expect(call.sql).toContain('CurrentUtcTimestamp()');
    expect(call.sql).toContain('+');
    expect(call.sql).not.toContain('PT5M');
    const intervalParam = Object.values(call.params).find(
      (value): value is Interval => value instanceof Interval,
    );
    expect(intervalParam).toBeInstanceOf(Interval);
    expect(intervalParam?.value).toBe(300_000_000);
    db.assertComplete();
  });

  it('rejects non-string interval operands without coercion or SQL', () => {
    const db = createScriptedExecutor();
    configureEntities([JobEntity], { executor: db.executor });
    for (const bad of [5, ['PT5M'], { toString: () => 'PT5M' }]) {
      let coerced = false;
      if (typeof bad === 'object' && bad && 'toString' in bad) {
        (bad as any).toString = () => {
          coerced = true;
          return 'PT5M';
        };
      }
      expect(() => interval(bad as any)).toThrow(YdbQueryError);
      expect(coerced).toBe(false);
    }
    expect(db.calls).toHaveLength(0);
  });

  it('rejects expression type mismatches with zero SQL', async () => {
    const db = createScriptedExecutor();
    configureEntities([JobEntity], { executor: db.executor });
    await expect(
      JobEntity.updateBy({ uuid: UUID_A }, { name: now() as any }),
    ).rejects.toMatchObject({ code: 'EXPRESSION_TYPE_MISMATCH' });
    await expect(
      JobEntity.updateBy({ uuid: UUID_A }, { name: inc(1) as any }),
    ).rejects.toMatchObject({ code: 'EXPRESSION_TYPE_MISMATCH' });
    await expect(
      JobEntity.updateBy({ uuid: UUID_A }, { attempts: now() as any }),
    ).rejects.toMatchObject({ code: 'EXPRESSION_TYPE_MISMATCH' });
    await expect(
      JobEntity.updateBy(
        { uuid: UUID_A },
        { attempts: add(now(), now()) as any },
      ),
    ).rejects.toMatchObject({ code: 'EXPRESSION_TYPE_MISMATCH' });
    expect(db.calls).toHaveLength(0);
  });

  it('renders inc() as COALESCE(col, CAST(0 AS T)) + typed parameter', async () => {
    const db = createScriptedExecutor();
    configureEntities([JobEntity], { executor: db.executor });
    db.expect(/UPDATE `we_jobs`/).returnsRows({ uuid: UUID_A });
    await JobEntity.updateBy({ uuid: UUID_A }, { attempts: inc(1) });
    const call = db.calls[0];
    expect(call.sql).toContain(
      '`attempts` = COALESCE(`attempts`, CAST(0 AS Int64)) + $e0',
    );
    expect(call.params.e0).toBeDefined();
    db.assertComplete();

    const db2 = createScriptedExecutor();
    configureEntities([JobEntity], { executor: db2.executor });
    db2.expect(/UPDATE `we_jobs`/).returnsRows({ uuid: UUID_A });
    await JobEntity.updateBy({ uuid: UUID_A }, { attempts: inc(1) });
    db2.expect(/UPDATE `we_jobs`/).returnsRows({ uuid: UUID_A });
    await JobEntity.updateBy({ uuid: UUID_A }, { attempts: inc(1) });
    expect(db2.calls).toHaveLength(2);
    db2.assertComplete();
  });

  it('supports setNull in SET and VALUES and rejects it in WHERE', async () => {
    const db = createScriptedExecutor();
    configureEntities([JobEntity], { executor: db.executor });
    db.expect(/UPSERT INTO `we_jobs`/).returnsRows({
      uuid: UUID_A,
      name: 'x',
      attempts: 0,
    });
    const entity = new JobEntity();
    entity.name = 'x';
    entity.attempts = 0;
    (entity as any).next_attempt_at = setNull();
    await JobEntity.save(entity as any);
    expect(db.calls[0].sql).toContain('`next_attempt_at`');
    expect(db.calls[0].sql).toContain('VALUES');
    expect(db.calls[0].sql).toContain('NULL');
    await expect(
      JobEntity.findAll({ name: setNull() as any }),
    ).rejects.toMatchObject({ code: 'EXPRESSION_CONTEXT' });
    db.assertComplete();
  });

  it('save insert expression writes RETURNING and uses server values', async () => {
    const db = createScriptedExecutor();
    configureEntities([JobEntity], { executor: db.executor });
    const serverTime = new Date('2026-01-02T03:04:05.000Z');
    db.expect(/UPSERT INTO `we_jobs`/).returnsRows({
      uuid: UUID_A,
      next_attempt_at: serverTime,
    });
    const entity = new JobEntity();
    entity.name = 'job';
    entity.attempts = 0;
    (entity as any).next_attempt_at = now();
    const saved = await JobEntity.save(entity as any);
    expect(saved).toBe(entity);
    expect(saved.next_attempt_at).toEqual(serverTime);
    expect((entity as any).next_attempt_at).toEqual(serverTime);
    expect(db.calls[0].sql).toContain('UPSERT INTO `we_jobs`');
    expect(db.calls[0].sql).toContain('CurrentUtcTimestamp()');
    expect(db.calls[0].sql).toContain('RETURNING *');
    for (const value of Object.values(db.calls[0].params)) {
      expect((value as any).constructor?.name).not.toBe('YdbExpressionValue');
    }
    db.assertComplete();
  });

  it('existing-row save skips auto update date when expression is explicit', async () => {
    const db = createScriptedExecutor();
    configureEntities([StampedEntity], { executor: db.executor });
    const serverTime = new Date('2026-01-02T03:04:05.000Z');
    const entity = new StampedEntity();
    entity.uuid = UUID_A;
    entity.name = 'x';
    (entity as any).updated_at = now();
    db.expect(/UPDATE `we_stamped`/).returnsRows({
      uuid: UUID_A,
      name: 'x',
      updated_at: serverTime,
      created_at: new Date('2025-01-01T00:00:00.000Z'),
    });
    const saved = await StampedEntity.save(entity as any);
    const call = db.calls[0];
    expect(call.sql).toContain('`updated_at` = CurrentUtcTimestamp()');
    expect(call.sql).not.toContain('`updated_at` = $');
    expect(saved.updated_at).toEqual(serverTime);
    db.assertComplete();
  });

  it('ordinary save keeps automatic update date and SQL path', async () => {
    const db = createScriptedExecutor();
    configureEntities([StampedEntity], { executor: db.executor });
    const entity = new StampedEntity();
    entity.uuid = UUID_A;
    entity.name = 'x';
    db.expect(/UPDATE `we_stamped`/).returnsRows({
      uuid: UUID_A,
      name: 'x',
      updated_at: new Date('2026-01-01T00:00:00.000Z'),
    });
    await StampedEntity.save(entity as any);
    expect(db.calls[0].sql).toContain(
      '`updated_at` = $`updated_at`'.replace('$`updated_at`', '$updated_at'),
    );
    expect(db.calls[0].params.updated_at).toBeDefined();
    db.assertComplete();
  });

  it('insertMany expression batch executes in input order with per-instance server values', async () => {
    const db = createScriptedExecutor();
    configureEntities([JobEntity], { executor: db.executor });
    const t1 = new Date('2026-01-01T00:00:01.000Z');
    const t2 = new Date('2026-01-01T00:00:02.000Z');
    db.expect(/UPSERT INTO `we_jobs`/).returnsRows({
      uuid: UUID_A,
      next_attempt_at: t1,
      note: 'a',
    });
    db.expect(/UPSERT INTO `we_jobs`/).returnsRows({
      uuid: UUID_A,
      next_attempt_at: t2,
    });
    const first = job({
      uuid: UUID_A,
      name: 'first',
      next_attempt_at: now() as any,
      note: 'a',
    });
    const second = job({
      uuid: UUID_A,
      name: 'second',
      next_attempt_at: now() as any,
    });
    const result = await JobEntity.insertMany([first, second]);
    expect(result[0]).toBe(first);
    expect(result[1]).toBe(second);
    expect((first as any).next_attempt_at).toEqual(t1);
    expect((second as any).next_attempt_at).toEqual(t2);
    expect(db.calls).toHaveLength(2);
    expect(db.calls[0].sql).toContain('RETURNING *');
    expect(db.calls[1].sql).toContain('RETURNING *');
    db.assertComplete();
  });

  it('rejects protected expression columns before encryption or SQL', async () => {
    const db = createScriptedExecutor();
    const provider = new SpyEncryptionProvider();
    SecretEntity.setExecutor(db.executor);
    SecretEntity.setEncryptionProvider(provider);
    const base = new SecretEntity();
    base.uuid = UUID_A;
    base.tenant = 't1';
    base.secret = 's';

    await expect(
      SecretEntity.save({ ...base, uuid: now() } as any),
    ).rejects.toMatchObject({ code: 'EXPRESSION_CONTEXT' });
    await expect(
      SecretEntity.save({ ...base, tenant: now() } as any),
    ).rejects.toMatchObject({ code: 'EXPRESSION_CONTEXT' });
    await expect(
      SecretEntity.save({ ...base, secret: now() } as any),
    ).rejects.toMatchObject({ code: 'EXPRESSION_ENCRYPTED_FIELD' });
    await expect(
      SecretEntity.insertMany([{ ...base, tenant: now() } as any]),
    ).rejects.toMatchObject({ code: 'EXPRESSION_CONTEXT' });
    await expect(
      SecretEntity.updateBy(
        { uuid: UUID_A, tenant: 't1' },
        { tenant: now() as any },
      ),
    ).rejects.toMatchObject({ code: 'EXPRESSION_CONTEXT' });
    await expect(
      SecretEntity.updateBy(
        { uuid: UUID_A, tenant: 't1' },
        { secret: now() as any },
      ),
    ).rejects.toMatchObject({ code: 'EXPRESSION_ENCRYPTED_FIELD' });
    expect(db.calls).toHaveLength(0);
    expect(provider.encryptCalls).toBe(0);
  });

  it('rejects relation-derived expressions before SQL', async () => {
    const db = createScriptedExecutor();
    Order.setExecutor(db.executor);
    const entity = new Order();
    entity.id = UUID_A;
    entity.title = 'order';
    (entity as any).organization = { id: UUID_B, region_id: now() };
    await expect(Order.save(entity)).rejects.toMatchObject({
      code: 'EXPRESSION_CONTEXT',
    });
    expect(db.calls).toHaveLength(0);
  });

  it('late invalid expression row leaves no writes', async () => {
    const db = createScriptedExecutor();
    configureEntities([JobEntity], { executor: db.executor });
    const first = job({
      uuid: UUID_A,
      name: 'ok',
      next_attempt_at: now() as any,
    });
    const second = job({ uuid: UUID_B, name: now() as any });
    await expect(
      JobEntity.insertMany([first, second] as any),
    ).rejects.toMatchObject({ code: 'EXPRESSION_TYPE_MISMATCH' });
    expect(db.calls).toHaveLength(0);
  });

  it('validation excludes expression properties selectively', async () => {
    const db = createScriptedExecutor();
    const calls: Array<{ entity: any; context?: YdbValidationContext }> = [];
    const fieldChecks: string[] = [];
    const provider: YdbValidationProvider = {
      supportsSelectiveValidation: true,
      validate(entity: any, context?: YdbValidationContext) {
        calls.push({ entity, context });
        const excluded = new Set(context?.excludeProperties ?? []);
        for (const key of ['updated_at', 'name']) {
          if (excluded.has(key)) continue;
          fieldChecks.push(key);
          if (key === 'name' && entity.name === 'bad') {
            return Promise.resolve([
              {
                property: 'name',
                constraint: 'isNotEmpty',
                message: 'bad',
              },
            ] as YdbValidationIssue[]);
          }
        }
        return Promise.resolve([]);
      },
    };
    configureEntities([StampedEntity], {
      executor: db.executor,
      validationProvider: provider,
    });
    const entity = new StampedEntity();
    entity.uuid = UUID_A;
    entity.name = 'ok';
    (entity as any).updated_at = now();
    db.expect(/UPDATE `we_stamped`/).returnsRows({
      uuid: UUID_A,
      name: 'ok',
      updated_at: new Date('2026-01-01T00:00:00.000Z'),
    });
    await StampedEntity.save(entity as any);
    expect(calls[0].context?.excludeProperties).toEqual(['updated_at']);
    expect(fieldChecks).not.toContain('updated_at');
    expect(fieldChecks).toContain('name');
    db.assertComplete();

    const db2 = createScriptedExecutor();
    configureEntities([StampedEntity], {
      executor: db2.executor,
      validationProvider: provider,
    });
    const bad = new StampedEntity();
    bad.uuid = UUID_A;
    bad.name = 'bad';
    await expect(StampedEntity.save(bad)).rejects.toBeInstanceOf(
      YdbEntityValidationError,
    );
    expect(db2.calls).toHaveLength(0);
  });

  it('rejects validated expression writes when provider lacks selective support', async () => {
    const db = createScriptedExecutor();
    const provider: YdbValidationProvider = {
      validate: () => Promise.resolve([]),
    };
    configureEntities([JobEntity], {
      executor: db.executor,
      validationProvider: provider,
    });
    await expect(
      JobEntity.save(job({ next_attempt_at: now() as any }) as any),
    ).rejects.toMatchObject({ code: 'EXPRESSION_VALIDATION_UNSUPPORTED' });
    expect(db.calls).toHaveLength(0);

    // A two-argument validate() signature does not advertise selective
    // support: only the explicit capability flag does.
    const legacyProvider: YdbValidationProvider = {
      validate: (_entity: any, _context?: YdbValidationContext) =>
        Promise.resolve([]),
    };
    expect(legacyProvider.validate.length).toBe(2);
    configureEntities([JobEntity], {
      executor: db.executor,
      validationProvider: legacyProvider,
    });
    await expect(
      JobEntity.save(job({ next_attempt_at: now() as any }) as any),
    ).rejects.toMatchObject({ code: 'EXPRESSION_VALIDATION_UNSUPPORTED' });
    expect(db.calls).toHaveLength(0);
  });

  it('save expression eviction happens before failing readback', async () => {
    const db = createScriptedExecutor();
    const cache = new InMemoryQueryCache();
    configureEntities([JobEntity], {
      executor: db.executor,
      cache: { provider: cache },
    });
    db.expect('SELECT').returnsRows({ uuid: UUID_A, name: 'old', attempts: 0 });
    await JobEntity.find({ uuid: UUID_A }, { cache: { ttlMs: 60_000 } });
    expect(cache.stats().evicts).toBe(0);
    // Empty RETURNING -> update readback throws after the successful mutation.
    db.expect(/UPDATE `we_jobs`/).returns([[]]);
    const entity = job({
      uuid: UUID_A,
      name: 'new',
      next_attempt_at: now() as any,
    });
    await expect(JobEntity.save(entity as any)).rejects.toThrow(/not found/);
    expect(cache.stats().evicts).toBeGreaterThan(0);
    db.assertComplete();
  });

  it('updateBy expression evicts immediately inside unrelated non-ambient context', async () => {
    const db = createScriptedExecutor();
    const cache = new InMemoryQueryCache();
    configureEntities([JobEntity], {
      executor: db.executor,
      cache: { provider: cache },
    });
    db.expect('SELECT').returnsRows({ uuid: UUID_A, name: 'old', attempts: 0 });
    await JobEntity.find({ uuid: UUID_A }, { cache: { ttlMs: 60_000 } });
    const ctx = createTransactionContext({
      transactionId: Symbol('outer'),
      trx: db.executor,
      db: db.executor,
      ambient: false,
    });
    await runWithTransactionContext(ctx, async () => {
      db.expect(/UPDATE `we_jobs`/).returnsRows({ uuid: UUID_A });
      await JobEntity.updateBy({ uuid: UUID_A }, { attempts: inc(1) });
      expect(cache.stats().evicts).toBeGreaterThan(0);
    });
    db.expect('SELECT').returnsRows({ uuid: UUID_A, name: 'old', attempts: 1 });
    const fresh = await JobEntity.find(
      { uuid: UUID_A },
      { cache: { ttlMs: 60_000 } },
    );
    expect(fresh?.attempts).toBe(1);
    db.assertComplete();
  });

  it('updateBy expression eviction defers to transaction commit and discards rollback', async () => {
    const db = createScriptedExecutor();
    const cache = new InMemoryQueryCache();
    configureEntities([JobEntity], {
      executor: db.executor,
      cache: { provider: cache },
    });
    const manager = new YdbTransactionManager(db.executor);
    db.expect('SELECT').returnsRows({ uuid: UUID_A, name: 'old', attempts: 0 });
    await JobEntity.find({ uuid: UUID_A }, { cache: { ttlMs: 60_000 } });
    db.expect(/UPDATE `we_jobs`/)
      .inTransaction()
      .returnsRows({ uuid: UUID_A });
    await manager.runInTransaction(async (trx) => {
      await JobEntity.updateBy({ uuid: UUID_A }, { attempts: inc(1) }, { trx });
      expect(cache.stats().evicts).toBe(0);
    });
    expect(cache.stats().evicts).toBeGreaterThan(0);
    db.assertComplete();

    const evictsAfterCommit = cache.stats().evicts;
    const db2 = createScriptedExecutor();
    const cache2 = new InMemoryQueryCache();
    configureEntities([JobEntity], {
      executor: db2.executor,
      cache: { provider: cache2 },
    });
    db2.expect('SELECT').returnsRows({ uuid: UUID_A, name: 'v', attempts: 0 });
    await JobEntity.find({ uuid: UUID_A }, { cache: { ttlMs: 60_000 } });
    const manager2 = new YdbTransactionManager(db2.executor);
    db2
      .expect(/UPDATE `we_jobs`/)
      .inTransaction()
      .returnsRows({ uuid: UUID_A });
    await expect(
      manager2.runInTransaction(async (trx) => {
        await JobEntity.updateBy(
          { uuid: UUID_A },
          { attempts: inc(1) },
          { trx },
        );
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(cache2.stats().evicts).toBe(0);
    expect(evictsAfterCommit).toBeGreaterThan(0);
    db2.assertComplete();
  });

  it('rejects expression writes on an unobservable cached transaction before SQL', async () => {
    const db = createScriptedExecutor();
    const cache = new InMemoryQueryCache();
    configureEntities([JobEntity], {
      executor: db.executor,
      cache: { provider: cache },
    });
    const trx = db.executor;
    await expect(
      JobEntity.updateBy({ uuid: UUID_A }, { attempts: inc(1) }, { trx }),
    ).rejects.toMatchObject({ code: 'UPDATE_BY_CACHE_COMMIT_UNSUPPORTED' });
    await expect(
      JobEntity.save(
        job({ uuid: UUID_A, next_attempt_at: now() as any }) as any,
        { trx },
      ),
    ).rejects.toMatchObject({ code: 'SAVE_CACHE_COMMIT_UNSUPPORTED' });
    await expect(
      JobEntity.insertMany(
        [job({ uuid: UUID_A, next_attempt_at: now() as any })] as any,
        { trx },
      ),
    ).rejects.toMatchObject({ code: 'INSERT_MANY_CACHE_COMMIT_UNSUPPORTED' });
    expect(db.calls).toHaveLength(0);
  });

  it('insertMany expression batch evicts after first mutation and on later failure', async () => {
    const db = createScriptedExecutor();
    const cache = new InMemoryQueryCache();
    configureEntities([JobEntity], {
      executor: db.executor,
      cache: { provider: cache },
    });
    db.expect('SELECT').returnsRows({ uuid: UUID_A, name: 'old', attempts: 0 });
    await JobEntity.find({ uuid: UUID_A }, { cache: { ttlMs: 60_000 } });
    db.expect(/UPSERT INTO `we_jobs`/).returns([]);
    db.expect(/UPSERT INTO `we_jobs`/).throws(new Error('second failed'));
    const plain = job({ uuid: UUID_A, name: 'plain', attempts: 1 });
    const expr = job({
      uuid: UUID_B,
      name: 'expr',
      next_attempt_at: now() as any,
    });
    await expect(JobEntity.insertMany([plain, expr] as any)).rejects.toThrow(
      'second failed',
    );
    expect(cache.stats().evicts).toBeGreaterThan(0);
    db.expect('SELECT').returnsRows({
      uuid: UUID_A,
      name: 'plain',
      attempts: 1,
    });
    const fresh = await JobEntity.find(
      { uuid: UUID_A },
      { cache: { ttlMs: 60_000 } },
    );
    expect(fresh?.name).toBe('plain');
    db.assertComplete();
  });

  it('insertMany expression batch evicts before failing afterInsert hooks', async () => {
    const db = createScriptedExecutor();
    const cache = new InMemoryQueryCache();
    configureEntities([HookJobEntity], {
      executor: db.executor,
      cache: { provider: cache },
    });
    db.expect('SELECT').returnsRows({
      uuid: UUID_A,
      next_attempt_at: new Date('2025-01-01T00:00:00Z'),
    });
    await HookJobEntity.find({ uuid: UUID_A }, { cache: { ttlMs: 60_000 } });
    db.expect(/UPSERT INTO `we_hook_jobs`/).returnsRows({
      uuid: UUID_A,
      next_attempt_at: new Date('2026-01-01T00:00:00Z'),
    });
    const entity = new HookJobEntity();
    entity.uuid = UUID_A;
    (entity as any).next_attempt_at = now();
    entity.failAfterInsert = true;
    await expect(HookJobEntity.insertMany([entity] as any)).rejects.toThrow(
      'after hook failed',
    );
    expect(cache.stats().evicts).toBeGreaterThan(0);
    db.assertComplete();
  });

  it('insertMany validation rejects later invalid row with zero SQL', async () => {
    const db = createScriptedExecutor();
    const provider: YdbValidationProvider = {
      supportsSelectiveValidation: true,
      validate(entity: any, context?: YdbValidationContext) {
        const excluded = new Set(context?.excludeProperties ?? []);
        if (!excluded.has('updated_at') && entity.updated_at === undefined) {
          return Promise.resolve([]);
        }
        if (entity.name === 'bad') {
          return Promise.resolve([
            { property: 'name', constraint: 'isNotEmpty', message: 'bad' },
          ]);
        }
        return Promise.resolve([]);
      },
    };
    configureEntities([StampedEntity], {
      executor: db.executor,
      validationProvider: provider,
    });
    const first = new StampedEntity();
    first.uuid = UUID_A;
    first.name = 'ok';
    (first as any).updated_at = now();
    const second = new StampedEntity();
    second.uuid = UUID_B;
    second.name = 'bad';
    (second as any).updated_at = now();
    await expect(
      StampedEntity.insertMany([first, second] as any),
    ).rejects.toBeInstanceOf(YdbEntityValidationError);
    expect(db.calls).toHaveLength(0);
  });

  it('legacy encrypted entity allows updateBy expression on a non-binding column', async () => {
    const db = createScriptedExecutor();
    const provider = new SpyEncryptionProvider();
    SecretEntity.setExecutor(db.executor);
    SecretEntity.setEncryptionProvider(provider);
    db.expect(/UPDATE `we_secrets`/).returnsRows({ uuid: UUID_A });
    await SecretEntity.updateBy(
      { uuid: UUID_A, tenant: 't1' },
      { attempts: inc(1) },
    );
    expect(db.calls[0].sql).toContain(
      'COALESCE(`attempts`, CAST(0 AS Int64)) + $e0',
    );
    expect(provider.encryptCalls).toBe(0);
    db.assertComplete();
  });
});
