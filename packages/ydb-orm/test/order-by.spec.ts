import 'reflect-metadata';
import { afterEach, describe, expect, it } from '@jest/globals';
import {
  getOrCreateRepository,
  YdbBaseEntity,
  YdbColumn,
  YdbEntity,
  YdbPrimaryColumn,
  YdbQueryError,
  type FindOptions,
  type QueryOptions,
} from '../src/index.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import {
  CompositePkEntity,
  ExplicitCompositePkEntity,
  ExplicitPkoAttachmentEntity,
  PlainPkEntity,
  PkoAttachmentEntity,
} from './fixtures/primary-key-order.js';

@YdbEntity('order_write_rows')
class OrderWriteEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;

  @YdbColumn('Utf8')
  label!: string;
}

const entities = [
  CompositePkEntity,
  ExplicitCompositePkEntity,
  ExplicitPkoAttachmentEntity,
  PlainPkEntity,
  PkoAttachmentEntity,
  OrderWriteEntity,
];

afterEach(() => {
  for (const entity of entities) entity.setExecutor(undefined);
});

describe('findAll/findBy ordering (#328)', () => {
  it('orders paged defaults by the full physical PK in ASC order', async () => {
    const db = createScriptedExecutor();
    db.expect(/^SELECT .* FROM `pko_composite`/).returns([[]]);
    CompositePkEntity.setExecutor(db.executor);

    await CompositePkEntity.findAll({}, { limit: 10 });

    expect(db.calls[0].sql).toBe(
      'SELECT `order_id`, `tenant_id`, `status` FROM `pko_composite` ' +
        'ORDER BY `order_id` ASC, `tenant_id` ASC LIMIT 10 OFFSET 0',
    );
    db.assertComplete();
  });

  it('uses the effective physical PK order from metadata for defaults', async () => {
    const db = createScriptedExecutor();
    db.expect(/^SELECT .* FROM `pko_composite_explicit`/).returns([[]]);
    ExplicitCompositePkEntity.setExecutor(db.executor);

    await ExplicitCompositePkEntity.findBy({}, { limit: 2 });

    expect(db.calls[0].sql).toBe(
      'SELECT `order_id`, `tenant_id` FROM `pko_composite_explicit` ' +
        'ORDER BY `tenant_id` ASC, `order_id` ASC LIMIT 2 OFFSET 0',
    );
    db.assertComplete();
  });

  it('orders offset-only paged defaults by the physical PK with the unbounded tail', async () => {
    const db = createScriptedExecutor();
    db.expect(/^SELECT .* FROM `pko_plain`/).returns([[]]);
    PlainPkEntity.setExecutor(db.executor);

    await PlainPkEntity.findAll({}, { limit: undefined, offset: 5 });

    expect(db.calls[0].sql).toBe(
      'SELECT `id`, `name` FROM `pko_plain` ' +
        'ORDER BY `id` ASC LIMIT 9007199254740991 OFFSET 5',
    );
    db.assertComplete();
  });

  it('preserves explicit order and appends only missing PK components ASC', async () => {
    const db = createScriptedExecutor();
    db.expect(/^SELECT .* FROM `pko_composite`/).returns([[]]);
    CompositePkEntity.setExecutor(db.executor);

    await CompositePkEntity.findBy(
      {},
      {
        limit: 5,
        orderBy: ['status', ['tenant_id', 'DESC']],
      },
    );

    expect(db.calls[0].sql).toBe(
      'SELECT `order_id`, `tenant_id`, `status` FROM `pko_composite` ' +
        'ORDER BY `status` ASC, `tenant_id` DESC, `order_id` ASC LIMIT 5 OFFSET 0',
    );
    db.assertComplete();
  });

  it('does not append PK components when the explicit order already covers them', async () => {
    const db = createScriptedExecutor();
    db.expect(/^SELECT .* FROM `pko_composite`/).returns([[]]);
    CompositePkEntity.setExecutor(db.executor);

    await CompositePkEntity.findAll(
      {},
      {
        limit: 2,
        orderBy: [['tenant_id', 'DESC'], 'order_id'],
      },
    );

    expect(db.calls[0].sql).toBe(
      'SELECT `order_id`, `tenant_id`, `status` FROM `pko_composite` ' +
        'ORDER BY `tenant_id` DESC, `order_id` ASC LIMIT 2 OFFSET 0',
    );
    db.assertComplete();
  });

  it('appends shadow PK components in physical PK order', async () => {
    const plainDb = createScriptedExecutor();
    plainDb.expect(/^SELECT .* FROM `pko_attachments`/).returns([[]]);
    PkoAttachmentEntity.setExecutor(plainDb.executor);
    await PkoAttachmentEntity.findAll({}, { limit: 3, orderBy: ['name'] });
    expect(plainDb.calls[0].sql).toBe(
      'SELECT `id`, `name`, `ownerId` FROM `pko_attachments` ' +
        'ORDER BY `name` ASC, `id` ASC, `ownerId` ASC LIMIT 3 OFFSET 0',
    );
    plainDb.assertComplete();

    const explicitDb = createScriptedExecutor();
    explicitDb
      .expect(/^SELECT .* FROM `pko_attachments_explicit`/)
      .returns([[]]);
    ExplicitPkoAttachmentEntity.setExecutor(explicitDb.executor);
    await ExplicitPkoAttachmentEntity.findAll(
      {},
      { limit: 3, orderBy: [['id', 'DESC']] },
    );
    expect(explicitDb.calls[0].sql).toBe(
      'SELECT `id`, `ownerId` FROM `pko_attachments_explicit` ' +
        'ORDER BY `id` DESC, `ownerId` ASC LIMIT 3 OFFSET 0',
    );
    explicitDb.assertComplete();
  });

  it('leaves unpaged explicit orders as supplied and emits no order when omitted', async () => {
    const db = createScriptedExecutor();
    db.expect(/^SELECT .* FROM `pko_composite`/).returns([[]]);
    CompositePkEntity.setExecutor(db.executor);
    await CompositePkEntity.findAll({}, { orderBy: [['status', 'DESC']] });
    expect(db.calls[0].sql).toBe(
      'SELECT `order_id`, `tenant_id`, `status` FROM `pko_composite` ' +
        'ORDER BY `status` DESC',
    );
    db.assertComplete();

    const plainDb = createScriptedExecutor();
    plainDb.expect(/^SELECT .* FROM `pko_plain`/).returns([[]]);
    PlainPkEntity.setExecutor(plainDb.executor);
    await PlainPkEntity.findBy({});
    expect(plainDb.calls[0].sql).toContain('FROM `pko_plain`');
    expect(plainDb.calls[0].sql).not.toContain('ORDER BY');
    expect(plainDb.calls[0].sql).not.toContain('LIMIT');
    plainDb.assertComplete();
  });

  it('rejects unknown order fields with zero SQL', async () => {
    const db = createScriptedExecutor();
    PlainPkEntity.setExecutor(db.executor);
    await expect(
      PlainPkEntity.findAll({}, { limit: 1, orderBy: ['nope'] }),
    ).rejects.toMatchObject({
      name: 'YdbQueryError',
      code: 'EXPRESSION_UNKNOWN_COLUMN',
    });
    await expect(
      getOrCreateRepository(PlainPkEntity).findBy(
        {},
        {
          orderBy: [
            ['id', 'ASC'],
            ['missing', 'DESC'],
          ],
        },
      ),
    ).rejects.toBeInstanceOf(YdbQueryError);
    expect(db.calls).toHaveLength(0);
    db.assertComplete();
  });

  it('rejects invalid order directions and shapes with zero SQL', async () => {
    const db = createScriptedExecutor();
    PlainPkEntity.setExecutor(db.executor);
    await expect(
      PlainPkEntity.findAll(
        {},
        {
          limit: 1,
          orderBy: [['id', 'SIDEWAYS']] as unknown as NonNullable<
            FindOptions['orderBy']
          >,
        },
      ),
    ).rejects.toMatchObject({
      name: 'YdbQueryError',
      code: 'EXPRESSION_CONTEXT',
    });
    await expect(
      PlainPkEntity.findAll(
        {},
        { orderBy: [['id', 'ASC', 'extra'] as unknown as [string, 'ASC']] },
      ),
    ).rejects.toMatchObject({ code: 'EXPRESSION_CONTEXT' });
    expect(db.calls).toHaveLength(0);
    db.assertComplete();
  });
});

describe('writes ignore widened FindOptions.orderBy (#328)', () => {
  it('save/updateBy/insertMany on Active Record and repository emit no ORDER BY', async () => {
    const db = createScriptedExecutor();
    OrderWriteEntity.setExecutor(db.executor);
    const findOptions: FindOptions = {
      orderBy: ['label', ['uuid', 'DESC']],
      limit: 3,
    };
    const writeOptions: QueryOptions = findOptions;

    // Active Record: save (insert), updateBy, insertMany.
    db.expect(/^UPSERT INTO `order_write_rows`/).returns([]);
    db.expect(/^UPDATE `order_write_rows`/).returnsRows({
      uuid: '5ad91505-d4f6-4a81-ab65-9dbc68cf4ed5',
    });
    db.expect(/^UPSERT INTO `order_write_rows`/).returns([]);
    db.expect(/^UPSERT INTO `order_write_rows`/).returns([]);
    db.expect(/^UPDATE `order_write_rows`/).returnsRows({
      uuid: '5ad91505-d4f6-4a81-ab65-9dbc68cf4ed5',
    });
    db.expect(/^UPSERT INTO `order_write_rows`/).returns([]);

    const saved = new OrderWriteEntity();
    saved.label = 'one';
    const savedResult = await OrderWriteEntity.save(saved, writeOptions);
    expect(savedResult).toBeInstanceOf(OrderWriteEntity);
    await OrderWriteEntity.updateBy(
      { uuid: '5ad91505-d4f6-4a81-ab65-9dbc68cf4ed5' },
      { label: 'two' },
      writeOptions,
    );
    const batch = new OrderWriteEntity();
    batch.label = 'three';
    const batchResult = await OrderWriteEntity.insertMany(
      [batch],
      writeOptions,
    );
    expect(batchResult).toEqual([batch]);

    // Repository facade.
    const repo = getOrCreateRepository(OrderWriteEntity);
    const repoEntity = new OrderWriteEntity();
    repoEntity.label = 'four';
    const repoSaved = await repo.save(repoEntity, writeOptions);
    expect(repoSaved).toBeInstanceOf(OrderWriteEntity);
    await repo.updateBy(
      { uuid: '5ad91505-d4f6-4a81-ab65-9dbc68cf4ed5' },
      { label: 'five' },
      writeOptions,
    );
    const repoBatchEntity = new OrderWriteEntity();
    repoBatchEntity.label = 'six';
    expect(await repo.insertMany([repoBatchEntity], writeOptions)).toEqual([
      repoBatchEntity,
    ]);

    expect(db.calls).toHaveLength(6);
    for (const call of db.calls) {
      expect(call.sql).not.toContain('ORDER BY');
    }
    db.assertComplete();
  });
});
