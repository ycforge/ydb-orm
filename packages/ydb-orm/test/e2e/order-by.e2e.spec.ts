import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import {
  ManyToOne,
  YdbBaseEntity,
  YdbColumn,
  YdbEntity,
  YdbPrimaryColumn,
  configureEntities,
  getOrCreateRepository,
  wrapExecutorWithLogging,
} from '../../src/index.js';
import type { Uuid, Utf8 } from '../../src/index.js';
import {
  closeE2eContext,
  createE2eContext,
  createTableForEntity,
  dropTableForEntity,
  hasYdbCredentials,
  type E2eContext,
} from './setup.js';

const SUFFIX = Date.now();
const TABLE_ITEMS = `e2e_order_items_${SUFFIX}`;
const TABLE_OWNERS = `e2e_order_owners_${SUFFIX}`;
const TABLE_ATTACHMENTS = `e2e_order_attachments_${SUFFIX}`;

@YdbEntity(TABLE_ITEMS)
class OrderItem extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbColumn('Utf8')
  declare status: Utf8;

  @YdbColumn('Utf8')
  declare label: Utf8;
}

@YdbEntity(TABLE_OWNERS)
class OrderOwner extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;
}

@YdbEntity(TABLE_ATTACHMENTS)
class OrderAttachment extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbColumn('Utf8')
  declare title: Utf8;

  @ManyToOne(() => OrderOwner, { primary: true })
  declare owner?: OrderOwner;
}

let ctx: E2eContext | null = null;
const sqlLog: string[] = [];

beforeAll(async () => {
  ctx = await createE2eContext();
  if (!ctx) return;
  for (const Entity of [OrderItem, OrderOwner, OrderAttachment]) {
    await createTableForEntity(ctx.executor, Entity);
  }
  const logged = wrapExecutorWithLogging(ctx.executor, {
    log(entry) {
      sqlLog.push(entry.sql);
    },
  });
  configureEntities([OrderItem, OrderOwner, OrderAttachment], {
    executor: logged,
  });
});

afterAll(async () => {
  if (!ctx) return;
  for (const Entity of [OrderAttachment, OrderOwner, OrderItem]) {
    Entity.setExecutor(undefined);
    await dropTableForEntity(ctx.executor, Entity);
  }
  closeE2eContext(ctx);
});

const describeE2e = () => (hasYdbCredentials() ? describe : describe.skip);

function item(status: Utf8, label: Utf8): OrderItem {
  const entity = new OrderItem();
  entity.id = randomUUID();
  entity.status = status;
  entity.label = label;
  return entity;
}

describeE2e()('findAll/findBy ordering e2e (#328)', () => {
  it('pages tied non-unique values across adjacent LIMIT/OFFSET pages without duplicates or gaps', async () => {
    // 7 tied "a" rows and 3 tied "b" rows so page boundaries split ties.
    const rows = [
      ...Array.from({ length: 7 }, (_, i) => item('a', `a-${i}`)),
      ...Array.from({ length: 3 }, (_, i) => item('b', `b-${i}`)),
    ];
    await OrderItem.insertMany(rows);

    // Single unpaged query with the same explicit order is the DB collation
    // oracle: YDB Uuid ordering is not JS string ordering.
    const oracleAsc = await OrderItem.findAll(
      {},
      { orderBy: ['status', 'id'] },
    );
    const expectedAsc = oracleAsc.map((row) => row.id);
    expect(expectedAsc).toHaveLength(rows.length);
    expect(new Set(expectedAsc).size).toBe(rows.length);

    const paged: string[] = [];
    for (let offset = 0; offset < rows.length; offset += 1) {
      const page = await OrderItem.findAll(
        {},
        { orderBy: ['status'], limit: 1, offset },
      );
      expect(page).toHaveLength(1);
      paged.push(page[0].id);
    }
    expect(paged).toEqual(expectedAsc);
    expect(new Set(paged).size).toBe(rows.length);

    // findBy delegates to findAll: two 5-row adjacent pages cover every row.
    const firstPage = await OrderItem.findBy(
      {},
      { orderBy: ['status'], limit: 5, offset: 0 },
    );
    const secondPage = await OrderItem.findBy(
      {},
      { orderBy: ['status'], limit: 5, offset: 5 },
    );
    expect([...firstPage, ...secondPage].map((row) => row.id)).toEqual(
      expectedAsc,
    );

    // DESC ordering with the same tie values; missing PK is appended ASC.
    const oracleDesc = await OrderItem.findAll(
      {},
      {
        orderBy: [
          ['status', 'DESC'],
          ['id', 'ASC'],
        ],
      },
    );
    const expectedDesc = oracleDesc.map((row) => row.id);
    const pagedDesc: string[] = [];
    for (let offset = 0; offset < rows.length; offset += 3) {
      const page = await getOrCreateRepository(OrderItem).findAll(
        {},
        { orderBy: [['status', 'DESC']], limit: 3, offset },
      );
      pagedDesc.push(...page.map((row) => row.id));
    }
    expect(pagedDesc).toEqual(expectedDesc);
    expect(new Set(pagedDesc).size).toBe(rows.length);
  }, 60_000);

  it('appends shadow PK components as tie-breakers for equal non-unique sort values', async () => {
    const ownerA = new OrderOwner();
    ownerA.id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const ownerB = new OrderOwner();
    ownerB.id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    await OrderOwner.insertMany([ownerA, ownerB]);

    const ID_X = '11111111-1111-4111-8111-111111111111';
    const ID_Y = '22222222-2222-4222-8222-222222222222';
    const attachment = (
      id: Uuid,
      owner: OrderOwner,
      title: Utf8,
    ): OrderAttachment => {
      const entity = new OrderAttachment();
      entity.id = id;
      entity.title = title;
      entity.owner = owner;
      return entity;
    };
    // Physical PK order is [id ASC, ownerId ASC]; two rows share the same
    // declared `id` and title and differ only by the shadow PK `ownerId`.
    const a1 = attachment(ID_X, ownerA, 'same');
    const a2 = attachment(ID_X, ownerB, 'same');
    const b1 = attachment(ID_Y, ownerA, 'same');
    await OrderAttachment.insertMany([a2, b1, a1]);

    const expected = [a1, a2, b1];
    const expectedIds = expected.map((row) => row.id);

    sqlLog.length = 0;
    const paged: OrderAttachment[] = [];
    for (let offset = 0; offset < 3; offset += 1) {
      const page = await OrderAttachment.findAll(
        {},
        { orderBy: ['title'], limit: 1, offset },
      );
      expect(page).toHaveLength(1);
      paged.push(page[0]);
    }
    expect(paged.map((row) => row.id)).toEqual(expectedIds);
    const selectSql = sqlLog.find((sql) =>
      sql.includes(`FROM \`${TABLE_ATTACHMENTS}\``),
    );
    expect(selectSql).toBeDefined();
    expect(selectSql).toContain(
      'ORDER BY `title` ASC, `id` ASC, `ownerId` ASC',
    );
  }, 60_000);
});
