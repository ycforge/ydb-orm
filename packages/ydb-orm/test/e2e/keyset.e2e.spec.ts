import 'reflect-metadata';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from '@jest/globals';
import {
  ManyToOne,
  YdbBaseEntity,
  YdbColumn,
  YdbEncrypted,
  YdbEntity,
  YdbPrimaryColumn,
  configureEntities,
  getOrCreateRepository,
  wrapExecutorWithLogging,
} from '../../src/index.js';
import type { Utf8 } from '../../src/index.js';
import {
  closeE2eContext,
  createE2eContext,
  createTableForEntity,
  dropTableForEntity,
  hasYdbCredentials,
  type E2eContext,
} from './setup.js';

const SUFFIX = Date.now();
const TABLE_ITEMS = `e2e_ks_items_${SUFFIX}`;
const TABLE_OWNERS = `e2e_ks_owners_${SUFFIX}`;
const TABLE_LINES = `e2e_ks_lines_${SUFFIX}`;
const TABLE_SECRETS = `e2e_ks_secrets_${SUFFIX}`;

@YdbEntity(TABLE_ITEMS)
class KeysetItem extends YdbBaseEntity {
  @YdbPrimaryColumn('Utf8')
  declare id: Utf8;

  @YdbColumn('Utf8')
  declare status: Utf8 | null;

  @YdbColumn('Int32')
  declare score: number;
}

@YdbEntity(TABLE_OWNERS)
class KeysetOwner extends YdbBaseEntity {
  @YdbPrimaryColumn('Utf8')
  declare id: Utf8;

  @YdbPrimaryColumn('Utf8')
  declare region_id: Utf8;

  @YdbColumn('Utf8')
  declare name: Utf8;
}

@YdbEntity(TABLE_LINES)
class KeysetLine extends YdbBaseEntity {
  @YdbPrimaryColumn('Utf8')
  declare line_id: Utf8;

  @YdbColumn('Int32')
  declare quantity: number;

  @ManyToOne(() => KeysetOwner, { primary: true })
  declare owner?: KeysetOwner;
}

@YdbEntity(TABLE_SECRETS)
class KeysetSecret extends YdbBaseEntity {
  @YdbPrimaryColumn('Utf8')
  declare id: Utf8;

  @YdbColumn('Utf8')
  declare status: Utf8;

  @YdbEncrypted({ blindIndex: false })
  declare secret: string;
}

const ITEM_ROWS: Array<{ id: Utf8 | null; status: Utf8 | null }> = [
  { id: 'id-1', status: 'b' },
  { id: 'id-2', status: 'a' },
  { id: 'id-3', status: null },
  { id: 'id-4', status: 'a' },
  { id: 'id-5', status: null },
  { id: 'id-6', status: 'b' },
  // Seeded with raw SQL: YDB allows a NULL primary-key component.
  { id: null, status: null },
];

let ctx: E2eContext | null = null;
let logs: Array<{ sql: string; paramNames: string[] }> = [];

beforeAll(async () => {
  ctx = await createE2eContext();
  if (!ctx) return;
  for (const Entity of [KeysetItem, KeysetOwner, KeysetLine, KeysetSecret]) {
    await createTableForEntity(ctx.executor, Entity);
  }
  const logged = wrapExecutorWithLogging(ctx.executor, {
    log(entry) {
      logs.push({ sql: entry.sql, paramNames: entry.paramNames });
    },
  });
  configureEntities([KeysetItem, KeysetOwner, KeysetLine], {
    executor: logged,
  });
  configureEntities([KeysetSecret], {
    executor: logged,
    encryptionProvider: ctx.encryptionProvider,
    blindIndexProvider: ctx.blindIndexProvider,
  });

  await KeysetItem.insertMany(
    ITEM_ROWS.filter((row) => row.id !== null).map((row) =>
      Object.assign(new KeysetItem(), { ...row, score: 1 }),
    ),
  );
  await ctx.executor([
    `INSERT INTO \`${TABLE_ITEMS}\` (\`id\`, \`status\`, \`score\`) VALUES (NULL, NULL, 1)`,
  ] as unknown as TemplateStringsArray);

  const owner = (id: Utf8, region_id: Utf8): KeysetOwner =>
    Object.assign(new KeysetOwner(), {
      id,
      region_id,
      name: `${id}-${region_id}`,
    });
  const o1 = owner('o1', 'r1');
  const o2 = owner('o1', 'r2');
  const o3 = owner('o2', 'r1');
  await KeysetOwner.insertMany([o1, o2, o3]);
  const line = (line_id: Utf8, ownerRef: KeysetOwner): KeysetLine =>
    Object.assign(new KeysetLine(), {
      line_id,
      quantity: 5,
      owner: ownerRef,
    });
  await KeysetLine.insertMany([line('l2', o3), line('l1', o2), line('l1', o1)]);
});

beforeEach(() => {
  logs = [];
});

afterAll(async () => {
  if (!ctx) return;
  for (const Entity of [KeysetSecret, KeysetLine, KeysetOwner, KeysetItem]) {
    Entity.setExecutor(undefined);
    if (Entity === KeysetSecret) {
      Entity.setEncryptionProvider(undefined);
      Entity.setBlindIndexProvider(undefined);
    }
    await dropTableForEntity(ctx.executor, Entity);
  }
  closeE2eContext(ctx);
});

const describeE2e = () => (hasYdbCredentials() ? describe : describe.skip);

async function collectAllPages(
  orderBy: Array<string | readonly [string, 'ASC' | 'DESC']>,
): Promise<{
  ids: Array<string | null>;
  pages: number;
  nextAfters: unknown[][];
}> {
  const ids: Array<string | null> = [];
  const nextAfters: unknown[][] = [];
  let after: readonly unknown[] | undefined;
  let pages = 0;
  for (;;) {
    const page = await KeysetItem.keyset({
      orderBy,
      ...(after !== undefined ? { after } : {}),
      limit: 1,
    });
    pages += 1;
    expect(page.items.length).toBeLessThanOrEqual(1);
    if (page.items.length === 1) ids.push(page.items[0].id);
    if (page.items.length === 1 && page.nextAfter !== null) {
      nextAfters.push([...page.nextAfter]);
      after = page.nextAfter;
    } else {
      expect(page.nextAfter).toBeNull();
      break;
    }
    expect(pages).toBeLessThan(20);
  }
  return { ids, pages, nextAfters };
}

function compareNullable(a: string | null, b: string | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? -1 : a > b ? 1 : 0;
}

describeE2e()('keyset pagination e2e (#325)', () => {
  it('orders NULL last in ASC and DESC and pages every row exactly once with limit 1', async () => {
    const asc = await collectAllPages(['status']);
    const expectedAsc = [...ITEM_ROWS]
      .sort(
        (a, b) =>
          compareNullable(a.status, b.status) || compareNullable(a.id, b.id),
      )
      .map((row) => row.id);
    expect(asc.ids).toEqual(expectedAsc);
    expect(asc.ids[asc.ids.length - 1]).toBeNull();
    expect(asc.pages).toBe(ITEM_ROWS.length);
    expect(new Set(asc.ids).size).toBe(ITEM_ROWS.length);
    // last page emits nextAfter null; earlier pages had nextAfter.
    expect(asc.nextAfters).toHaveLength(ITEM_ROWS.length - 1);
    expect(asc.nextAfters[0]).toHaveLength(2);

    const desc = await collectAllPages([['status', 'DESC']]);
    const compareStatusDesc = (a: string | null, b: string | null): number => {
      if (a === null && b === null) return 0;
      if (a === null) return 1;
      if (b === null) return -1;
      return a > b ? -1 : a < b ? 1 : 0;
    };
    const expectedDesc = [...ITEM_ROWS]
      .sort(
        (a, b) =>
          compareStatusDesc(a.status, b.status) || compareNullable(a.id, b.id),
      )
      .map((row) => row.id);
    expect(desc.ids).toEqual(expectedDesc);
    expect(desc.ids[desc.ids.length - 1]).toBeNull();
    expect(new Set(desc.ids).size).toBe(ITEM_ROWS.length);
    expect(desc.nextAfters.every((cursor) => cursor.length === 2)).toBe(true);
  }, 60_000);

  it('returns an empty terminal page with 1 = 0 for an all-NULL cursor', async () => {
    logs = [];
    const page = await KeysetItem.keyset({
      orderBy: ['status'],
      after: [null, null],
      limit: 5,
      where: { score: 1 },
    });
    expect(page).toEqual({ items: [], nextAfter: null });
    expect(logs).toHaveLength(1);
    expect(logs[0].sql).toContain('1 = 0');
    expect(logs[0].sql).not.toMatch(/\$p\d/);
    expect(logs[0].paramNames.some((name) => name.startsWith('p'))).toBe(false);

    // A NULL user prefix with a non-null PK suffix resumes inside the NULL group.
    const resumed = await KeysetItem.keyset({
      orderBy: ['status'],
      after: [null, 'id-3'],
      limit: 5,
    });
    expect(resumed.items.map((item) => item.id)).toEqual(['id-5', null]);
  }, 30_000);

  it('rejects limits above 999 with zero SQL', async () => {
    await expect(
      KeysetItem.keyset({ orderBy: ['status'], limit: 1000 }),
    ).rejects.toMatchObject({ code: 'KEYSET_LIMIT_EXCEEDED' });
    await expect(
      getOrCreateRepository(KeysetItem).keyset({
        orderBy: ['status'],
        limit: 1500,
      }),
    ).rejects.toMatchObject({ code: 'KEYSET_LIMIT_EXCEEDED' });
    expect(logs).toHaveLength(0);

    const page = await KeysetItem.keyset({ orderBy: ['status'], limit: 999 });
    expect(page.items).toHaveLength(ITEM_ROWS.length);
    expect(page.nextAfter).toBeNull();
  }, 30_000);

  it('uses shadow PK tie-breakers for tied sort keys and rejects protected ordering columns', async () => {
    const lineIds: string[] = [];
    const cursors: unknown[][] = [];
    let after: readonly unknown[] | undefined;
    for (;;) {
      const page = await KeysetLine.keyset({
        orderBy: ['quantity'],
        ...(after !== undefined ? { after } : {}),
        limit: 1,
      });
      if (page.items.length === 0) {
        expect(page.nextAfter).toBeNull();
        break;
      }
      lineIds.push(page.items[0].line_id);
      if (page.nextAfter !== null) {
        cursors.push([...page.nextAfter]);
        after = page.nextAfter;
      } else {
        break;
      }
    }
    expect(lineIds).toEqual(['l1', 'l1', 'l2']);
    expect(cursors).toEqual([
      [5, 'l1', 'o1', 'r1'],
      [5, 'l1', 'o1', 'r2'],
    ]);

    const keysetSql = logs.map((entry) => entry.sql).join('\n');
    expect(keysetSql).toContain(
      'ORDER BY CASE WHEN `quantity` IS NULL THEN 1 ELSE 0 END ASC, `quantity` ASC,',
    );
    expect(keysetSql).toContain('`ownerId` ASC');
    expect(keysetSql).toContain('`ownerRegionId` ASC');

    logs = [];
    await expect(
      KeysetLine.keyset({ orderBy: ['ownerId'] as any }),
    ).rejects.toMatchObject({ code: 'KEYSET_PROTECTED_ORDER_COLUMN' });
    await expect(
      KeysetSecret.keyset({ orderBy: ['status'] }),
    ).rejects.toMatchObject({ code: 'KEYSET_PROTECTED_ORDER_COLUMN' });
    expect(logs).toHaveLength(0);
  }, 60_000);
});
