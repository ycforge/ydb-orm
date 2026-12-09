import 'reflect-metadata';
import { describe, it, expect, afterEach } from '@jest/globals';
import {
  YdbEntity,
  YdbColumn,
  YdbPrimaryColumn,
  YdbBaseEntity,
  YdbEnum,
  YdbEncrypted,
  YdbSecurityAAD,
  YdbCache,
  YdbIndex,
  InMemoryQueryCache,
  ManyToOne,
  configureEntities,
  mapToYdb,
  canonicalStoredValue,
  buildExpectedTableSchema,
  buildMetadataDump,
  getShadowJoinColumns,
  getYdbEntityMetadata,
} from '../src/index.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import { readOwnedTuple } from '../src/relations/relation-identity.js';
import { setShadowValues } from '../src/persistence/relation-shadow-store.js';
import { resolveRelationJoin } from '../src/relations/relation-join-columns.js';
import { getYdbRelationsMetadata } from '../src/decorators/relation.decorators.js';

@YdbEntity('ctr_targets')
class CtrTarget extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbColumn('Utf8')
  name?: string;
}

@YdbEntity('ctr_enc_owners')
class CtrEnc extends YdbBaseEntity {
  @YdbSecurityAAD()
  @YdbPrimaryColumn('Uuid')
  targetId!: string;

  @YdbEncrypted({ blindIndex: false })
  secret?: string;

  @ManyToOne(() => CtrTarget)
  target?: CtrTarget;

  @YdbColumn('Utf8')
  note?: string;
}

@YdbEntity('ctr_enc_pk_owners')
class CtrEncPk extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbEncrypted({ blindIndex: false })
  secret?: string;

  @YdbColumn('Utf8')
  note?: string;
}

@YdbEntity('ctr_aad_nav_owners')
class CtrAadNav extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbSecurityAAD()
  @YdbColumn('Uuid')
  targetId?: string;

  @YdbEncrypted({ blindIndex: false })
  secret?: string;

  @ManyToOne(() => CtrTarget)
  target?: CtrTarget;
}

@YdbEntity('ctr_plain_owners')
class CtrPlain extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbColumn('Uuid')
  targetId?: string;

  @ManyToOne(() => CtrTarget)
  target?: CtrTarget;

  @YdbColumn('Utf8')
  note?: string;
}

@YdbEntity('ctr_enum_pks')
@YdbCache(60_000)
class CtrEnum extends YdbBaseEntity {
  @YdbPrimaryColumn('Int32')
  @YdbEnum({ values: ['10', '20'], storage: 'Int32' })
  id!: string;

  @YdbColumn('Utf8')
  name!: string;
}

@YdbEntity('ctr_adopted_pk_owners')
class CtrAdoptedPk extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  accountId!: string;

  @YdbColumn('Utf8')
  name?: string;

  @ManyToOne(() => CtrTarget)
  account?: CtrTarget;
}

@YdbEntity('ctr_line_owners')
class CtrLine extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  lineId!: string;

  @ManyToOne(() => CtrTarget, { primary: true })
  target?: CtrTarget;
}

@YdbEntity('ctr_bytes_targets')
class CtrBytesTarget extends YdbBaseEntity {
  @YdbPrimaryColumn('Bytes')
  id!: Uint8Array;
}

@YdbEntity('ctr_bytes_owners')
class CtrBytesOwner extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @ManyToOne(() => CtrBytesTarget)
  target?: CtrBytesTarget;
}

@YdbEntity('ctr_bytes_adopted')
class CtrBytesAdopted extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbColumn('Bytes')
  targetId?: Uint8Array;

  @YdbColumn('Utf8')
  note?: string;

  @ManyToOne(() => CtrBytesTarget)
  target?: CtrBytesTarget;
}

@YdbEntity('ctr_aad_pk_owners')
class CtrAadPk extends YdbBaseEntity {
  @YdbSecurityAAD()
  @YdbPrimaryColumn('Uuid')
  accountId!: string;

  @YdbEncrypted({ blindIndex: false })
  secret?: string;

  @ManyToOne(() => CtrTarget)
  account?: CtrTarget;
}

@YdbEntity('ctr_date_pks')
class CtrDatePk extends YdbBaseEntity {
  @YdbPrimaryColumn('Timestamp')
  id!: Date;

  @YdbColumn('Utf8')
  name?: string;
}

@YdbEntity('ctr_aad_dates')
class CtrAadDate extends YdbBaseEntity {
  @YdbSecurityAAD()
  @YdbPrimaryColumn('Timestamp')
  id!: Date;

  @YdbEncrypted({ blindIndex: false })
  secret?: string;
}

@YdbEntity('ctr_lazy_rows')
class CtrLazy extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbEncrypted({ lazy: true, blindIndex: false })
  secret?: Uint8Array;

  @YdbColumn('Utf8')
  note?: string;
}

@YdbEntity('ctr_interleaved')
class CtrInterleaved extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbColumn('Utf8')
  a?: string;

  @YdbColumn('Uuid')
  targetId?: string;

  @YdbColumn('Utf8')
  b?: string;

  @ManyToOne(() => CtrTarget)
  target?: CtrTarget;
}

@YdbEntity('ctr_lazy_dates')
class CtrLazyDate extends YdbBaseEntity {
  @YdbPrimaryColumn('Timestamp')
  id!: Date;

  @YdbEncrypted({ lazy: true, blindIndex: false })
  secret?: Uint8Array;

  @YdbColumn('Utf8')
  note?: string;
}

@YdbEntity('ctr_enc_dates')
class CtrEncDate extends YdbBaseEntity {
  @YdbPrimaryColumn('Timestamp')
  id!: Date;

  @YdbEncrypted({ blindIndex: false })
  secret?: string;

  @YdbColumn('Utf8')
  note?: string;
}

@YdbEntity('ctr_comp_targets')
class CtrCompTarget extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbPrimaryColumn('Utf8')
  regionId!: string;
}

@YdbEntity('ctr_comp_owners')
class CtrCompOwner extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @ManyToOne(() => CtrCompTarget)
  target?: CtrCompTarget;
}

@YdbEntity('ctr_comp_declared')
class CtrCompDeclared extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;

  @YdbColumn('Uuid')
  targetId?: string;

  @YdbColumn('Utf8')
  targetRegionId?: string;

  @ManyToOne(() => CtrCompTarget)
  target?: CtrCompTarget;
}

@YdbEntity('ctr_comp_primary_declared')
class CtrCompPkDeclared extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  targetId!: string;

  @YdbPrimaryColumn('Utf8')
  targetRegionId!: string;

  @ManyToOne(() => CtrCompTarget)
  target?: CtrCompTarget;
}

@YdbEntity('ctr_batch_rows')
class CtrBatchRow extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbColumn('Timestamp')
  at?: Date;

  @YdbColumn('Utf8')
  note?: string;
}

@YdbEntity('ctr_explicit_orders')
@YdbIndex({ columns: ['orgId'] })
class CtrExplicit extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbColumn('Uuid')
  orgId!: string;

  @YdbColumn('Utf8')
  note?: string;

  @ManyToOne(() => CtrTarget, 'orgId')
  target?: CtrTarget;
}

const ID = '11111111-1111-4111-8111-111111111111';
const T = '33333333-3333-4333-8333-333333333333';
const T2 = '44444444-4444-4444-8444-444444444444';

const entities = [
  CtrTarget,
  CtrEnc,
  CtrEncPk,
  CtrAadNav,
  CtrPlain,
  CtrEnum,
  CtrAdoptedPk,
  CtrLine,
  CtrBytesTarget,
  CtrBytesOwner,
  CtrBytesAdopted,
  CtrAadPk,
  CtrDatePk,
  CtrAadDate,
  CtrLazy,
  CtrInterleaved,
  CtrLazyDate,
  CtrEncDate,
  CtrCompTarget,
  CtrCompOwner,
  CtrCompDeclared,
  CtrCompPkDeclared,
  CtrBatchRow,
  CtrExplicit,
];

function reset(): void {
  for (const entity of entities) {
    entity.setExecutor(undefined);
    entity.setCacheProvider(undefined);
    entity.setEncryptionProvider(undefined);
  }
}

/** Records tag binding on reads and every tag eviction (cache-symmetry tests). */
function recordingCache(): {
  provider: any;
  readTags: string[][];
  evictions: string[][];
  evicted: () => string[];
} {
  const readTags: string[][] = [];
  const evictions: string[][] = [];
  const provider = {
    get: () => Promise.resolve(undefined),
    set: (_key: string, _value: unknown, _ttl: number, tags?: string[]) => {
      readTags.push(tags ?? []);
      return Promise.resolve();
    },
    delByKeys: () => Promise.resolve(),
    delByTags: (tags: string[]) => {
      evictions.push(tags);
      return Promise.resolve();
    },
    clear: () => Promise.resolve(),
  };
  return {
    provider,
    readTags,
    evictions,
    evicted: () => evictions.flat(),
  };
}

/** pk tag of a recorded read tag set (the tagged, non-table entry). */
function pkTagOf(tags: string[], entityName: string): string | undefined {
  const tableTag = tags.find((tag) => tag.endsWith(entityName));
  return tags.find((tag) => tag !== tableTag && tag.includes(`${entityName}:`));
}

afterEach(reset);

describe('relation write contract: single prepared state', () => {
  it('I1: insertMany validator-mutated id drives SQL, encryption and stored state', async () => {
    const db = createScriptedExecutor();
    const NEW = '55555555-5555-4555-8555-555555555555';
    db.expect(/UPSERT INTO `ctr_enc_pk_owners`/).returns([[]]);
    db.expect(/DELETE FROM `ctr_enc_pk_owners`/).returnsRows({
      id: NEW,
      note: 'n',
    });
    const contexts: any[] = [];
    const provider = {
      encrypt: (_plain: string, _aad: string, ctx: any) => {
        contexts.push(ctx);
        return Promise.resolve(new Uint8Array([1]));
      },
      decrypt: () => Promise.resolve('s'),
    };
    configureEntities([CtrEncPk], {
      executor: db.executor as any,
      encryptionProvider: provider,
      validationProvider: {
        validate: (entity: any) => {
          if (entity.id === ID) entity.id = NEW;
          return Promise.resolve([]);
        },
      },
    });

    const entity = new CtrEncPk();
    entity.id = ID;
    entity.secret = 's';
    entity.note = 'n';
    await CtrEncPk.insertMany([entity]);

    const upsert = db.calls[0];
    const bound = upsert.params.id_0 as any;
    const expected = mapToYdb('Uuid', NEW) as any;
    expect(bound.low128).toBe(expected.low128);
    expect(bound.high128).toBe(expected.high128);
    expect(contexts[0].primaryKeyValue).toBe(
      JSON.stringify([
        'pk:v1',
        [['id', 'Uuid', canonicalStoredValue('Uuid', NEW)]],
      ]),
    );

    await CtrEncPk.delete(entity);
    const del = db.calls[1].params.pk as any;
    expect(del.low128).toBe(expected.low128);
    expect(del.high128).toBe(expected.high128);
    db.assertComplete();
  });

  it('I1/I4: adopted FK supplied by navigation enters encryption AAD', async () => {
    const db = createScriptedExecutor();
    const row: Record<string, any> = {
      targetId: T,
      secret: new Uint8Array([7]),
      note: 'n',
    };
    db.expect(/UPSERT INTO `ctr_enc_owners`/).returns([[]]);
    db.expect(/SELECT .* FROM `ctr_enc_owners`/).returnsRows(row);
    let ciphertext = new Uint8Array();
    CtrEnc.setEncryptionProvider({
      encrypt: (plain: string, aad: string) => {
        const text = `ct:${plain}:${aad}`;
        ciphertext = new TextEncoder().encode(text);
        return Promise.resolve(ciphertext);
      },
      decrypt: (ct: Uint8Array, aad: string) => {
        const text = new TextDecoder().decode(ct);
        if (!text.endsWith(aad)) {
          return Promise.reject(new Error('AAD mismatch'));
        }
        return Promise.resolve(text.split(':')[1]);
      },
    });
    CtrEnc.setExecutor(db.executor);

    await CtrEnc.insertMany([
      {
        secret: 's',
        target: { id: T },
        note: 'n',
      } as any,
    ]);

    const written = new TextDecoder().decode(ciphertext);
    expect(written).toContain(`targetId136:${T}`);
    row.secret = ciphertext;

    const [found] = await CtrEnc.findAll({});
    expect(found.secret).toBe('s');
    db.assertComplete();
  });

  it('I4: updateBy rejects an AAD column supplied through navigation', async () => {
    const db = createScriptedExecutor();
    CtrAadNav.setExecutor(db.executor);

    await expect(
      CtrAadNav.updateBy({ id: ID }, { target: { id: T } } as any),
    ).rejects.toThrow(/cannot change @YdbSecurityAAD field\(s\) "targetId"/);
    expect(db.calls).toHaveLength(0);
  });

  it('I3: detached null navigation suppresses the adopted FK column', async () => {
    const db = createScriptedExecutor();
    db.expect(/UPDATE `ctr_plain_owners`/).returnsRows({
      id: ID,
      targetId: null,
      note: 'n2',
    });
    CtrPlain.setExecutor(db.executor);

    const fresh = new CtrPlain();
    fresh.id = ID;
    fresh.targetId = T;
    fresh.target = null as any;
    fresh.note = 'n2';
    await CtrPlain.save(fresh);

    const sql = db.calls[0].sql;
    expect(sql).not.toContain('`targetId`');
    expect(sql).toContain('SET `note` = $note');
    expect(Object.keys(db.calls[0].params)).toEqual(['note', 'id']);
    expect((db.calls[0].params.note as any).value).toBe('n2');
    db.assertComplete();
  });

  it('I5: shadow Bytes subarray is captured, not aliased', async () => {
    const buffer = new Uint8Array([1, 9]);
    const view = buffer.subarray(0, 1);
    const db = createScriptedExecutor();
    db.expect(/UPSERT INTO `ctr_bytes_owners`/).returns([[]]);
    db.expect(/SELECT .* FROM `ctr_bytes_targets`/).returnsRows({
      id: new Uint8Array([1]),
    });
    CtrBytesOwner.setExecutor(db.executor);

    const owner = new CtrBytesOwner();
    owner.id = ID;
    owner.target = { id: view } as CtrBytesTarget;
    await CtrBytesOwner.insertMany([owner]);

    const inserted = (db.calls[0].params.targetId_0 as any).value as Uint8Array;
    expect(Array.from(inserted)).toEqual([1]);

    buffer[0] = 9;
    delete owner.target;
    await owner.loadRelations(['target']);

    const bound = Object.values(db.calls[1].params)[0] as any;
    expect(Array.from(bound.value as Uint8Array)).toEqual([1]);
    db.assertComplete();
  });

  it('I6/I7: enum numeric input tags reads and writes the ordinal', async () => {
    const db = createScriptedExecutor();
    const cache = new InMemoryQueryCache();
    db.expect(/SELECT .* FROM `ctr_enum_pks`/).returnsRows({
      id: 0,
      name: 'a',
    });
    db.expect(/UPDATE `ctr_enum_pks`/).returnsRows({ id: 0, name: 'b' });
    db.expect(/SELECT .* FROM `ctr_enum_pks`/).returnsRows({
      id: 0,
      name: 'b',
    });
    CtrEnum.setExecutor(db.executor);
    configureEntities([CtrEnum], {
      executor: db.executor as any,
      cache: { provider: cache },
    });

    const first = await CtrEnum.find({ id: 10 as any });
    expect((db.calls[0].params.w0 as any).value).toBe(0);

    first!.name = 'b';
    await CtrEnum.save(first!);
    expect(cache.stats().evicts).toBe(1);

    const second = await CtrEnum.find({ id: 10 as any });
    expect(second!.name).toBe('b');
    expect(db.calls).toHaveLength(3);
    db.assertComplete();
  });

  it('I2: a direct shadow-PK column in updateBy is rejected before SQL', async () => {
    const db = createScriptedExecutor();
    CtrLine.setExecutor(db.executor);

    await expect(
      CtrLine.updateBy({ lineId: ID }, { targetId: T } as any),
    ).rejects.toThrow(/primary key columns cannot be changed by updateBy/);
    expect(db.calls).toHaveLength(0);
  });

  it('M1: matching scalar and navigation in updateBy is one SET', async () => {
    const db = createScriptedExecutor();
    db.expect(/UPDATE `ctr_plain_owners`/).returns([[]]);
    CtrPlain.setExecutor(db.executor);

    await CtrPlain.updateBy({ id: ID }, {
      targetId: T,
      target: { id: T },
    } as any);

    const sql = db.calls[0].sql;
    expect(sql).toContain('SET `targetId` = $s0');
    const expected = mapToYdb('Uuid', T) as any;
    expect((db.calls[0].params.s0 as any).low128).toBe(expected.low128);
    expect((db.calls[0].params.s0 as any).high128).toBe(expected.high128);
    db.assertComplete();
  });

  it('M2: attached primary clear/change rejects before SQL', async () => {
    const clearDb = createScriptedExecutor();
    clearDb.expect(/SELECT .* FROM `ctr_adopted_pk_owners`/).returnsRows({
      accountId: T,
      name: 'a',
    });
    CtrAdoptedPk.setExecutor(clearDb.executor);

    const [cleared] = await CtrAdoptedPk.findAll({});
    cleared.account = null as any;
    await expect(CtrAdoptedPk.save(cleared)).rejects.toThrow(
      /RELATION_VALUE_REQUIRED/,
    );
    expect(clearDb.calls).toHaveLength(1);
    clearDb.assertComplete();

    const rekeyDb = createScriptedExecutor();
    rekeyDb.expect(/SELECT .* FROM `ctr_adopted_pk_owners`/).returnsRows({
      accountId: T,
      name: 'a',
    });
    CtrAdoptedPk.setExecutor(rekeyDb.executor);

    const [changed] = await CtrAdoptedPk.findAll({});
    changed.accountId = T2;
    await expect(CtrAdoptedPk.save(changed)).rejects.toThrow(
      /primary key columns cannot be changed/,
    );
    expect(rekeyDb.calls).toHaveLength(1);
    rekeyDb.assertComplete();
  });
});

describe('relation write contract: snapshot, rekey and cache symmetry', () => {
  it('I1: single save() insert binds a validator-mutated id consistently', async () => {
    const NEW = '55555555-5555-4555-8555-555555555555';
    const db = createScriptedExecutor();
    db.expect(/UPSERT INTO `ctr_enc_pk_owners`/).returns([[]]);
    db.expect(/DELETE FROM `ctr_enc_pk_owners`/).returnsRows({
      id: NEW,
      note: 'n',
    });
    const contexts: any[] = [];
    configureEntities([CtrEncPk], {
      executor: db.executor as any,
      encryptionProvider: {
        encrypt: (_plain: string, _aad: string, ctx: any) => {
          contexts.push(ctx);
          return Promise.resolve(new Uint8Array([1]));
        },
        decrypt: () => Promise.resolve('s'),
      },
      validationProvider: {
        validate: (entity: any) => {
          if (!entity.id) entity.id = NEW;
          return Promise.resolve([]);
        },
      },
    });

    const entity = new CtrEncPk();
    entity.secret = 's';
    entity.note = 'n';
    await CtrEncPk.save(entity);

    const expected = mapToYdb('Uuid', NEW) as any;
    const bound = (db.calls[0].params.id as any) ?? null;
    // save() insert binds the prepared id parameter.
    expect((db.calls[0].params.id_0 as any)?.low128 ?? bound?.low128).toBe(
      expected.low128,
    );
    expect(contexts[0].primaryKeyValue).toBe(
      JSON.stringify([
        'pk:v1',
        [['id', 'Uuid', canonicalStoredValue('Uuid', NEW)]],
      ]),
    );

    await CtrEncPk.delete(entity);
    const del = db.calls[1].params.pk as any;
    expect(del.low128).toBe(expected.low128);
    db.assertComplete();
  });

  it('I1: 101-row batch uses the pre-statement snapshot for later batches', async () => {
    const rows: CtrBatchRow[] = [];
    for (let index = 0; index < 101; index += 1) {
      const row = new CtrBatchRow();
      row.id = `${String(index).padStart(8, '0')}-1111-4111-8111-111111111111`;
      row.note = 'original';
      rows.push(row);
    }
    const db = createScriptedExecutor();
    db.expect(/UPSERT INTO `ctr_batch_rows`/).returns([[]]);
    db.expect(/UPSERT INTO `ctr_batch_rows`/).returns([[]]);
    const base = db.executor;
    let executed = 0;
    const wrapper: any = (strings: TemplateStringsArray) => {
      const query: any = base(strings);
      const then = query.then.bind(query);
      query.then = (onFulfilled: any, onRejected: any) => {
        if (strings[0].startsWith('UPSERT')) {
          executed += 1;
          if (executed === 1) rows[100].note = 'mutated';
        }
        return then(onFulfilled, onRejected);
      };
      return query;
    };
    configureEntities([CtrBatchRow], { executor: wrapper });

    await CtrBatchRow.insertMany(rows);

    const second = db.calls[1];
    expect((second.params.note_0 as any).value).toBe('original');
    db.assertComplete();
  });

  it('I2/§5: adopted primary rekey with unchanged navigation is rejected', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `ctr_adopted_pk_owners`/).returnsRows({
      accountId: T,
      name: 'a',
    });
    CtrAdoptedPk.setExecutor(db.executor);

    const [row] = await CtrAdoptedPk.findAll({});
    row.account = { id: T } as any;
    row.accountId = T2;
    row.name = 'b';
    await expect(CtrAdoptedPk.save(row)).rejects.toThrow(
      /primary key columns cannot be changed/,
    );
    expect(db.calls).toHaveLength(1);
    db.assertComplete();
  });

  it('I2/§5: attached primary relation clear rejects with RELATION_VALUE_REQUIRED', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `ctr_line_owners`/).returnsRows({
      lineId: ID,
      targetId: T,
    });
    CtrLine.setExecutor(db.executor);

    const [row] = await CtrLine.findAll({});
    row.target = null as any;
    await expect(CtrLine.save(row)).rejects.toThrow(/RELATION_VALUE_REQUIRED/);
    expect(db.calls).toHaveLength(1);
    db.assertComplete();
  });

  it('I4: updateBy rejects a navigation-supplied AAD column while encrypting', async () => {
    const db = createScriptedExecutor();
    CtrAadNav.setExecutor(db.executor);
    CtrAadNav.setEncryptionProvider({
      encrypt: () => Promise.resolve(new Uint8Array([1])),
      decrypt: () => Promise.resolve('s'),
    });

    await expect(
      CtrAadNav.updateBy({ id: ID, targetId: T }, {
        secret: 's',
        target: { id: T },
      } as any),
    ).rejects.toThrow(/cannot change @YdbSecurityAAD field\(s\) "targetId"/);
    expect(db.calls).toHaveLength(0);
  });

  it('I4/§9.6: a plain-PK rekey is rejected when encrypted fields exist', async () => {
    const db = createScriptedExecutor();
    CtrEncPk.setExecutor(db.executor);

    await expect(
      CtrEncPk.updateBy({ id: ID }, { id: T2, note: 'n' }),
    ).rejects.toThrow(/cannot change primary key component\(s\) "id"/);
    expect(db.calls).toHaveLength(0);
  });

  it('I7/§9.6: an allowed plain-PK rekey evicts both old and new identities', async () => {
    const NEW = '55555555-5555-4555-8555-555555555555';
    const db = createScriptedExecutor();
    const cache = recordingCache();
    db.expect(/SELECT .* FROM `ctr_plain_owners`/).returnsRows({
      id: ID,
      targetId: T,
      note: 'a',
    });
    db.expect(/SELECT .* FROM `ctr_plain_owners`/).returnsRows({
      id: NEW,
      targetId: T,
      note: 'n',
    });
    db.expect(/UPDATE `ctr_plain_owners`/).returns([[]]);
    configureEntities([CtrPlain], {
      executor: db.executor as any,
      cache: { provider: cache.provider },
    });

    await CtrPlain.find({ id: ID }, { cache: { ttlMs: 60_000 } });
    await CtrPlain.find({ id: NEW }, { cache: { ttlMs: 60_000 } });
    const oldTag = pkTagOf(cache.readTags[0], 'CtrPlain');
    const newTag = pkTagOf(cache.readTags[1], 'CtrPlain');
    expect(oldTag).toBeDefined();
    expect(newTag).toBeDefined();

    await CtrPlain.updateBy({ id: ID }, { id: NEW, note: 'n' });

    const evicted = cache.evicted();
    expect(evicted).toContain(oldTag);
    expect(evicted).toContain(newTag);
    db.assertComplete();
  });

  it('I7: Bytes-PK read and eviction tags are symmetric', async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const db = createScriptedExecutor();
    const cache = recordingCache();
    db.expect(/SELECT .* FROM `ctr_bytes_targets`/).returnsRows({ id: bytes });
    db.expect(/DELETE FROM `ctr_bytes_targets`/).returnsRows({ id: bytes });
    configureEntities([CtrBytesTarget], {
      executor: db.executor as any,
      cache: { provider: cache.provider },
    });

    await CtrBytesTarget.find({ id: bytes }, { cache: { ttlMs: 60_000 } });
    const readTag = pkTagOf(cache.readTags[0], 'CtrBytesTarget');
    expect(readTag).toBeDefined();
    expect(readTag).not.toBe('CtrBytesTarget');

    await CtrBytesTarget.delete({ id: new Uint8Array([1, 2, 3]) });

    expect(cache.evicted()).toContain(readTag);
    expect(cache.evicted()).not.toContain('CtrBytesTarget');
    db.assertComplete();
  });

  it('I7: Date-PK read and eviction tags are symmetric', async () => {
    const date = new Date('2026-12-07T00:00:00.000Z');
    const db = createScriptedExecutor();
    const cache = recordingCache();
    db.expect(/SELECT .* FROM `ctr_date_pks`/).returnsRows({
      id: date,
      name: 'a',
    });
    db.expect(/DELETE FROM `ctr_date_pks`/).returnsRows({ id: date });
    configureEntities([CtrDatePk], {
      executor: db.executor as any,
      cache: { provider: cache.provider },
    });

    await CtrDatePk.find({ id: date }, { cache: { ttlMs: 60_000 } });
    const readTag = pkTagOf(cache.readTags[0], 'CtrDatePk');
    expect(readTag).toBeDefined();

    await CtrDatePk.delete({ id: new Date(date.getTime()) });

    expect(cache.evicted()).toContain(readTag);
    db.assertComplete();
  });

  it('I6/I7: enum-label read tag equals the ordinal eviction tag', async () => {
    const db = createScriptedExecutor();
    const cache = recordingCache();
    db.expect(/SELECT .* FROM `ctr_enum_pks`/).returnsRows({
      id: 0,
      name: 'a',
    });
    db.expect(/UPDATE `ctr_enum_pks`/).returnsRows({ id: 0, name: 'b' });
    configureEntities([CtrEnum], {
      executor: db.executor as any,
      cache: { provider: cache.provider },
    });

    const found = await CtrEnum.find(
      { id: 10 as any },
      {
        cache: { ttlMs: 60_000 },
      },
    );
    const readTag = pkTagOf(cache.readTags[0], 'CtrEnum');
    expect(readTag).toBeDefined();

    found!.name = 'b';
    await CtrEnum.save(found!);

    expect(cache.evicted()).toContain(readTag);
    db.assertComplete();
  });

  it('I3/§4: a detached all-null navigation object suppresses the FK', async () => {
    const db = createScriptedExecutor();
    db.expect(/UPDATE `ctr_plain_owners`/).returnsRows({ id: ID, note: 'n2' });
    CtrPlain.setExecutor(db.executor);

    const fresh = new CtrPlain();
    fresh.id = ID;
    fresh.targetId = T;
    fresh.target = { id: null } as any;
    fresh.note = 'n2';
    await CtrPlain.save(fresh);

    expect(db.calls[0].sql).not.toContain('targetId');
    db.assertComplete();
  });

  it('I3/§4: an attached clear writes NULL even when the FK was not projected', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `ctr_plain_owners`/).returnsRows({
      id: ID,
      note: 'a',
    });
    db.expect(/UPDATE `ctr_plain_owners`/).returnsRows({ id: ID, note: 'b' });
    CtrPlain.setExecutor(db.executor);

    const [row] = await CtrPlain.findAll({}, { select: ['id', 'note'] });
    row.target = null as any;
    row.note = 'b';
    await CtrPlain.save(row);

    expect(db.calls[1].sql).toContain('`targetId` = $targetId');
    db.assertComplete();
  });

  it('§4: a non-object navigation value is rejected before SQL', async () => {
    const db = createScriptedExecutor();
    CtrPlain.setExecutor(db.executor);

    await expect(
      CtrPlain.updateBy({ id: ID }, { target: 'nope' } as any),
    ).rejects.toThrow(/navigation value must be a target object/);
    expect(db.calls).toHaveLength(0);
  });

  it('§6: NULL plus absent component leaves the navigation untouched', () => {
    const relation = getYdbRelationsMetadata(CtrCompOwner).find(
      (entry) => entry.propertyKey === 'target',
    )!;
    const join = resolveRelationJoin(CtrCompOwner, relation);

    const partial = new CtrCompOwner();
    setShadowValues(partial, new Map<string, unknown>([['targetId', null]]));
    expect(
      readOwnedTuple(CtrCompOwner, join, partial as Record<string, any>).state,
    ).toBe('absent');

    const allNull = new CtrCompOwner();
    setShadowValues(
      allNull,
      new Map<string, unknown>([
        ['targetId', null],
        ['targetRegionId', null],
      ]),
    );
    expect(
      readOwnedTuple(CtrCompOwner, join, allNull as Record<string, any>).state,
    ).toBe('null');
  });

  it('I9: explicit schema/dump stay byte-identical and dev-equivalent', () => {
    expect(getShadowJoinColumns(CtrExplicit)).toEqual([]);
    const expected = buildExpectedTableSchema(
      getYdbEntityMetadata(CtrExplicit)!,
    );
    expect(Object.keys(expected.columns)).toEqual(['id', 'orgId', 'note']);
    expect(expected).toEqual({
      tableName: 'ctr_explicit_orders',
      columns: { id: 'Uuid', orgId: 'Uuid', note: 'Utf8' },
      primaryKey: ['id'],
      indexes: [
        {
          name: 'ctr_explicit_orders__orgId',
          columns: ['orgId'],
          unique: false,
        },
      ],
      ttl: undefined,
    });

    const first = JSON.stringify(buildMetadataDump([CtrExplicit, CtrTarget]));
    const second = JSON.stringify(buildMetadataDump([CtrExplicit, CtrTarget]));
    expect(second).toBe(first);
  });
});

describe('relation write contract: prepared snapshots and single-bind order', () => {
  it('I1: a 101-row batch binds the pre-statement Date snapshot', async () => {
    const rows: CtrBatchRow[] = [];
    for (let index = 0; index < 101; index += 1) {
      const row = new CtrBatchRow();
      row.id = `${String(index).padStart(8, '0')}-1111-4111-8111-111111111111`;
      row.at = new Date(100);
      row.note = 'original';
      rows.push(row);
    }
    const db = createScriptedExecutor();
    db.expect(/UPSERT INTO `ctr_batch_rows`/).returns([[]]);
    db.expect(/UPSERT INTO `ctr_batch_rows`/).returns([[]]);
    const base = db.executor;
    let executed = 0;
    const wrapper: any = (strings: TemplateStringsArray) => {
      const query: any = base(strings);
      const then = query.then.bind(query);
      query.then = (onFulfilled: any, onRejected: any) => {
        if (strings[0].startsWith('UPSERT')) {
          executed += 1;
          if (executed === 1) rows[100].at!.setTime(3000);
        }
        return then(onFulfilled, onRejected);
      };
      return query;
    };
    configureEntities([CtrBatchRow], { executor: wrapper });

    await CtrBatchRow.insertMany(rows);

    const bound = db.calls[1].params.at_0 as any;
    expect(bound.value).toBe(100000n);
    db.assertComplete();
  });

  it('I5: stored capture uses the cloned FK map, not the live plan value', async () => {
    const bytes = new Uint8Array([1]);
    const db = createScriptedExecutor();
    db.expect(/UPSERT INTO `ctr_bytes_adopted`/).returns([[]]);
    db.expect(/UPDATE `ctr_bytes_adopted`/).returnsRows({
      id: ID,
      note: 'b',
    });
    const base = db.executor;
    const wrapper: any = (strings: TemplateStringsArray) => {
      const query: any = base(strings);
      const then = query.then.bind(query);
      query.then = (onFulfilled: any, onRejected: any) => {
        if (strings[0].startsWith('UPSERT')) bytes[0] = 9;
        return then(onFulfilled, onRejected);
      };
      return query;
    };
    configureEntities([CtrBytesAdopted], { executor: wrapper });

    const owner = new CtrBytesAdopted();
    owner.id = ID;
    owner.target = { id: bytes } as CtrBytesTarget;
    owner.note = 'a';
    await CtrBytesAdopted.insertMany([owner]);

    owner.target = { id: new Uint8Array([1]) } as CtrBytesTarget;
    owner.note = 'b';
    await CtrBytesAdopted.save(owner);

    const sql = db.calls[1].sql;
    expect(sql).toContain('`note`');
    expect(sql).not.toContain('`targetId`');
    db.assertComplete();
  });

  it('I2: a plain declared-PK change on an attached save is rejected', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `ctr_plain_owners`/).returnsRows({
      id: ID,
      targetId: T,
      note: 'a',
    });
    CtrPlain.setExecutor(db.executor);

    const [row] = await CtrPlain.findAll({});
    row.id = T2;
    row.note = 'b';
    await expect(CtrPlain.save(row)).rejects.toThrow(
      /primary key columns cannot be changed/,
    );
    expect(db.calls).toHaveLength(1);
    db.assertComplete();
  });

  it('I3: undefined adopted FK components are omitted from updateBy SET', async () => {
    const db = createScriptedExecutor();
    db.expect(/UPDATE `ctr_plain_owners`/).returns([[]]);
    CtrPlain.setExecutor(db.executor);

    await CtrPlain.updateBy({ id: ID }, {
      target: undefined,
      targetId: undefined,
      note: 'changed',
    } as any);

    const sql = db.calls[0].sql;
    expect(sql).toContain('`note`');
    expect(sql).not.toContain('`targetId`');
    db.assertComplete();
  });

  it('I4: update keeps captured AAD inputs supplied only by navigation', async () => {
    const db = createScriptedExecutor();
    db.expect(/UPSERT INTO `ctr_aad_pk_owners`/).returns([[]]);
    db.expect(/UPDATE `ctr_aad_pk_owners`/).returnsRows({
      accountId: T,
      secret: new Uint8Array([2]),
    });
    const aads: string[] = [];
    configureEntities([CtrAadPk], {
      executor: db.executor as any,
      encryptionProvider: {
        encrypt: (_plain: string, aad: string) => {
          aads.push(aad);
          return Promise.resolve(new Uint8Array([aads.length]));
        },
        decrypt: () => Promise.resolve('s'),
      },
    });

    const entity = new CtrAadPk();
    entity.account = { id: T } as CtrTarget;
    entity.secret = 's';
    await CtrAadPk.insertMany([entity]);
    entity.secret = 's2';
    await CtrAadPk.save(entity);

    expect(aads).toHaveLength(2);
    expect(aads[0]).toContain(T);
    expect(aads[1]).toContain(T);
    db.assertComplete();
  });

  it('I1/I4: updateBy derives SQL and eviction from the WHERE snapshot', async () => {
    const db = createScriptedExecutor();
    const cache = recordingCache();
    db.expect(/SELECT .* FROM `ctr_aad_pk_owners`/).returnsRows({
      accountId: T,
      secret: new Uint8Array([1]),
    });
    db.expect(/UPDATE `ctr_aad_pk_owners`/).returns([[]]);
    const where: any = { accountId: T };
    configureEntities([CtrAadPk], {
      executor: db.executor as any,
      cache: { provider: cache.provider },
      encryptionProvider: {
        encrypt: () => {
          where.accountId = T2;
          return Promise.resolve(new Uint8Array([1]));
        },
        decrypt: () => Promise.resolve('s'),
      },
    });

    await CtrAadPk.find({ accountId: T }, { cache: { ttlMs: 60_000 } });
    const readTag = pkTagOf(cache.readTags[0], 'CtrAadPk');
    expect(readTag).toBeDefined();

    await CtrAadPk.updateBy(where, { secret: 's' });

    const expected = mapToYdb('Uuid', T) as any;
    const bound = db.calls[1].params.w0 as any;
    expect(bound.low128).toBe(expected.low128);
    expect(cache.evicted()).toContain(readTag);
    db.assertComplete();
  });

  it('I1/I7: deleteBy evicts the prepared predicate, not a mutated caller object', async () => {
    const db = createScriptedExecutor();
    const cache = recordingCache();
    db.expect(/SELECT .* FROM `ctr_plain_owners`/).returnsRows({
      id: ID,
      targetId: T,
      note: 'a',
    });
    db.expect(/DELETE FROM `ctr_plain_owners`/).returnsRows({ id: ID });
    configureEntities([CtrPlain], {
      executor: db.executor as any,
      cache: { provider: cache.provider },
    });

    await CtrPlain.find({ id: ID }, { cache: { ttlMs: 60_000 } });
    const readTag = pkTagOf(cache.readTags[0], 'CtrPlain');
    expect(readTag).toBeDefined();

    const where: any = { id: ID };
    const base = db.executor;
    const wrapper: any = (strings: TemplateStringsArray) => {
      const query: any = base(strings);
      const then = query.then.bind(query);
      query.then = (onFulfilled: any, onRejected: any) => {
        if (strings[0].startsWith('DELETE')) where.id = T2;
        return then(onFulfilled, onRejected);
      };
      return query;
    };
    CtrPlain.setExecutor(wrapper);

    await CtrPlain.deleteBy(where);

    expect(cache.evicted()).toContain(readTag);
    db.assertComplete();
  });

  it('I5: a Date mutated after hydration still binds the captured key', async () => {
    const originalMs = Date.parse('2026-12-07T00:00:00.000Z');
    const original = new Date(originalMs);
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `ctr_date_pks`/).returnsRows({
      id: original,
      name: 'a',
    });
    db.expect(/UPDATE `ctr_date_pks`/).returnsRows({
      id: original,
      name: 'b',
    });
    CtrDatePk.setExecutor(db.executor);

    const [row] = await CtrDatePk.findAll({});
    row.id.setTime(originalMs + 5_000);
    row.name = 'b';
    await CtrDatePk.save(row);

    const expected = mapToYdb('Timestamp', new Date(originalMs)) as any;
    const bound = db.calls[1].params.id as any;
    expect(bound.value).toBe(expected.value);
    db.assertComplete();
  });

  it('I1/I5: lazy ciphertext is snapshotted for later batches', async () => {
    const rows = Array.from({ length: 101 }, (_, index) => ({
      id: `${String(index).padStart(8, '0')}-1111-4111-8111-111111111111`,
      secret: new Uint8Array([1]),
      note: 'n',
    }));
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `ctr_lazy_rows`/).returns([rows]);
    db.expect(/UPSERT INTO `ctr_lazy_rows`/).returns([[]]);
    db.expect(/UPSERT INTO `ctr_lazy_rows`/).returns([[]]);
    const base = db.executor;
    let executed = 0;
    const wrapper: any = (strings: TemplateStringsArray) => {
      const query: any = base(strings);
      const then = query.then.bind(query);
      query.then = (onFulfilled: any, onRejected: any) => {
        if (strings[0].startsWith('UPSERT')) {
          executed += 1;
          if (executed === 1) rows[100].secret[0] = 99;
        }
        return then(onFulfilled, onRejected);
      };
      return query;
    };
    let encryptCalls = 0;
    configureEntities([CtrLazy], {
      executor: wrapper,
      encryptionProvider: {
        encrypt: () => {
          encryptCalls += 1;
          return Promise.resolve(new Uint8Array([7]));
        },
        decrypt: () => Promise.resolve('s'),
      },
    });

    const hydrated = await CtrLazy.findAll({});
    expect(hydrated).toHaveLength(101);
    await CtrLazy.insertMany(hydrated);

    const second = db.calls[2].params.secret_0 as any;
    const value = second?.value ?? second;
    expect(Array.from(value as Uint8Array)).toEqual([1]);
    expect(encryptCalls).toBe(0);
    db.assertComplete();
  });

  it('I2: replacing a mutable Date PK is a rekey', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `ctr_date_pks`/).returnsRows({
      id: new Date(100),
      name: 'a',
    });
    CtrDatePk.setExecutor(db.executor);

    const [row] = await CtrDatePk.findAll({});
    row.id = new Date(200);
    row.name = 'b';
    await expect(CtrDatePk.save(row)).rejects.toThrow(
      /primary key columns cannot be changed/,
    );
    expect(db.calls).toHaveLength(1);
    db.assertComplete();
  });

  it('I2: attached null PK with no SET fields reports RELATION_VALUE_REQUIRED', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `ctr_date_pks`/).returnsRows({
      id: new Date(100),
    });
    CtrDatePk.setExecutor(db.executor);

    const [row] = await CtrDatePk.findAll({});
    row.id = null as any;
    await expect(CtrDatePk.save(row)).rejects.toThrow(
      /RELATION_VALUE_REQUIRED/,
    );
    expect(db.calls).toHaveLength(1);
    db.assertComplete();
  });

  it('I1/I2: the rekey guard runs during preparation, before async encryption', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `ctr_enc_pk_owners`/).returnsRows({
      id: ID,
      secret: new Uint8Array([1]),
      note: 'a',
    });
    db.expect(/UPDATE `ctr_enc_pk_owners`/).returnsRows({
      id: ID,
      secret: new Uint8Array([2]),
      note: 'b',
    });
    CtrEncPk.setExecutor(db.executor);
    CtrEncPk.setEncryptionProvider({
      encrypt: () => {
        entity.id = T2;
        return Promise.resolve(new Uint8Array([2]));
      },
      decrypt: () => Promise.resolve('s'),
    });

    const [entity] = await CtrEncPk.findAll({});
    entity.note = 'b';
    await CtrEncPk.save(entity);

    const expected = mapToYdb('Uuid', ID) as any;
    const bound = db.calls[1].params.id as any;
    expect(bound.low128).toBe(expected.low128);
    expect(bound.high128).toBe(expected.high128);
    db.assertComplete();
  });

  it('I4: a PK-backed AAD uses the prepared key, not the mutated Date', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `ctr_aad_dates`/).returnsRows({
      id: new Date(1000),
      secret: new Uint8Array([1]),
    });
    db.expect(/UPDATE `ctr_aad_dates`/).returnsRows({
      id: new Date(1000),
      secret: new Uint8Array([2]),
    });
    const aads: string[] = [];
    CtrAadDate.setExecutor(db.executor);
    CtrAadDate.setEncryptionProvider({
      encrypt: (_plain: string, aad: string) => {
        aads.push(aad);
        return Promise.resolve(new Uint8Array([2]));
      },
      decrypt: () => Promise.resolve('s'),
    });

    const [row] = await CtrAadDate.findAll({});
    row.secret = 'new';
    row.id.setTime(2000);
    await CtrAadDate.save(row);

    expect(aads[0]).toContain('1970-01-01T00:00:01.000Z');
    expect(aads[0]).not.toContain('1970-01-01T00:00:02.000Z');
    const expected = mapToYdb('Timestamp', new Date(1000)) as any;
    const bound = db.calls[1].params.id as any;
    expect(bound.value).toBe(expected.value);
    db.assertComplete();
  });

  it('I9: relation and scalar parameters bind in emitted column order', async () => {
    const insertDb = createScriptedExecutor();
    insertDb.expect(/UPSERT INTO `ctr_interleaved`/).returns([[]]);
    CtrInterleaved.setExecutor(insertDb.executor);

    const inserted = new CtrInterleaved();
    inserted.id = ID;
    inserted.a = 'A';
    inserted.b = 'B';
    inserted.target = { id: T } as CtrTarget;
    await CtrInterleaved.insertMany([inserted]);

    expect(Object.keys(insertDb.calls[0].params)).toEqual([
      'id_0',
      'a_0',
      'targetId_0',
      'b_0',
    ]);
    expect(insertDb.calls[0].sql).toContain('(`id`, `a`, `targetId`, `b`)');
    const insertParams = insertDb.calls[0].params as any;
    expect(insertParams.a_0.value).toBe('A');
    expect(insertParams.b_0.value).toBe('B');
    const targetId = mapToYdb('Uuid', T) as any;
    expect(insertParams.targetId_0.low128).toBe(targetId.low128);
    insertDb.assertComplete();

    const updateDb = createScriptedExecutor();
    updateDb.expect(/UPDATE `ctr_interleaved`/).returnsRows({ id: ID });
    CtrInterleaved.setExecutor(updateDb.executor);

    const update = new CtrInterleaved();
    update.id = ID;
    update.a = 'A2';
    update.b = 'B2';
    update.target = { id: T } as CtrTarget;
    await CtrInterleaved.save(update);

    expect(Object.keys(updateDb.calls[0].params)).toEqual([
      'a',
      'targetId',
      'b',
      'id',
    ]);
    expect(updateDb.calls[0].sql).toContain(
      'SET `a` = $a, `targetId` = $targetId, `b` = $b',
    );
    updateDb.assertComplete();
  });

  it('I4/I5: lazy ciphertext with an in-place Timestamp PK mutation keeps the binding', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `ctr_lazy_dates`/).returnsRows({
      id: new Date(1000),
      secret: new Uint8Array([1]),
      note: 'a',
    });
    db.expect(/UPDATE `ctr_lazy_dates`/).returnsRows({
      id: new Date(1000),
      secret: new Uint8Array([1]),
      note: 'b',
    });
    let encryptCalls = 0;
    configureEntities([CtrLazyDate], {
      executor: db.executor as any,
      encryptionProvider: {
        encrypt: () => {
          encryptCalls += 1;
          return Promise.resolve(new Uint8Array([9]));
        },
        decrypt: () => Promise.resolve('s'),
      },
    });

    const [row] = await CtrLazyDate.findAll({});
    row.id.setTime(2000);
    row.note = 'b';
    await CtrLazyDate.save(row);

    expect(encryptCalls).toBe(0);
    const expected = mapToYdb('Timestamp', new Date(1000)) as any;
    const bound = db.calls[1].params.id as any;
    expect(bound.value).toBe(expected.value);
    const secret = db.calls[1].params.secret as any;
    expect(Array.from((secret?.value ?? secret) as Uint8Array)).toEqual([1]);
    db.assertComplete();
  });

  it('I2/I5: a PK replacement after preparation is rejected on the next save', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `ctr_enc_dates`/).returnsRows({
      id: new Date(1000),
      secret: new Uint8Array([1]),
      note: 'a',
    });
    db.expect(/UPDATE `ctr_enc_dates`/).returnsRows({
      id: new Date(1000),
      secret: new Uint8Array([2]),
      note: 'b',
    });
    configureEntities([CtrEncDate], {
      executor: db.executor as any,
      encryptionProvider: {
        encrypt: () => {
          entity.id = new Date(2000);
          return Promise.resolve(new Uint8Array([2]));
        },
        decrypt: () => Promise.resolve('s'),
      },
    });

    const [entity] = await CtrEncDate.findAll({});
    entity.note = 'b';
    await CtrEncDate.save(entity);
    expect(db.calls).toHaveLength(2);
    expect(entity.id.getTime()).toBe(2000);

    entity.note = 'c';
    await expect(CtrEncDate.save(entity)).rejects.toThrow(
      /primary key columns cannot be changed/,
    );
    expect(db.calls).toHaveLength(2);
    db.assertComplete();
  });
});

describe('relation write contract: declared composite FK null semantics', () => {
  function declared(overrides: Partial<CtrCompDeclared> = {}): CtrCompDeclared {
    const entity = new CtrCompDeclared();
    entity.uuid = ID;
    entity.targetId = T;
    entity.targetRegionId = 'eu';
    Object.assign(entity, overrides);
    return entity;
  }

  function primary(
    overrides: Partial<CtrCompPkDeclared> = {},
  ): CtrCompPkDeclared {
    const entity = new CtrCompPkDeclared();
    entity.targetId = T;
    entity.targetRegionId = 'eu';
    Object.assign(entity, overrides);
    return entity;
  }

  it('rejects a mixed-null declared tuple on save() insert and update before SQL', async () => {
    const insertDb = createScriptedExecutor();
    CtrCompDeclared.setExecutor(insertDb.executor);
    const inserting = new CtrCompDeclared();
    inserting.targetId = T;
    inserting.targetRegionId = null as any;

    await expect(CtrCompDeclared.save(inserting)).rejects.toThrow(
      /RELATION_VALUE_INCOMPLETE/,
    );
    expect(insertDb.calls).toHaveLength(0);
    insertDb.assertComplete();

    const updateDb = createScriptedExecutor();
    CtrCompDeclared.setExecutor(updateDb.executor);

    await expect(
      CtrCompDeclared.save(declared({ targetRegionId: null as any })),
    ).rejects.toThrow(/RELATION_VALUE_INCOMPLETE/);
    expect(updateDb.calls).toHaveLength(0);
    updateDb.assertComplete();
  });

  it('rejects a mixed-null declared tuple on insertMany() and updateBy() before SQL', async () => {
    const batchDb = createScriptedExecutor();
    CtrCompDeclared.setExecutor(batchDb.executor);

    await expect(
      CtrCompDeclared.insertMany([declared({ targetRegionId: null as any })]),
    ).rejects.toThrow(/RELATION_VALUE_INCOMPLETE/);
    expect(batchDb.calls).toHaveLength(0);
    batchDb.assertComplete();

    const patchDb = createScriptedExecutor();
    CtrCompDeclared.setExecutor(patchDb.executor);

    await expect(
      CtrCompDeclared.updateBy({ uuid: ID }, {
        targetId: T,
        targetRegionId: null,
      } as any),
    ).rejects.toThrow(/RELATION_VALUE_INCOMPLETE/);
    expect(patchDb.calls).toHaveLength(0);
    patchDb.assertComplete();
  });

  it('clears an all-null non-primary declared tuple by writing typed NULLs', async () => {
    const insertDb = createScriptedExecutor();
    insertDb.expect(/UPSERT INTO `ctr_comp_declared`/).returns([[]]);
    CtrCompDeclared.setExecutor(insertDb.executor);

    await CtrCompDeclared.insertMany([
      declared({ targetId: null as any, targetRegionId: null as any }),
    ]);

    const insert = insertDb.calls[0];
    expect(insert.sql).toContain('`targetId`');
    expect(insert.sql).toContain('`targetRegionId`');
    expect(insert.params.targetId_0).toBeDefined();
    expect(insert.params.targetRegionId_0).toBeDefined();
    insertDb.assertComplete();

    const updateDb = createScriptedExecutor();
    updateDb
      .expect(/UPDATE `ctr_comp_declared` SET/)
      .returnsRows({ uuid: ID, targetId: null, targetRegionId: null });
    CtrCompDeclared.setExecutor(updateDb.executor);

    await CtrCompDeclared.updateBy({ uuid: ID }, {
      targetId: null,
      targetRegionId: null,
    } as any);

    const update = updateDb.calls[0].sql;
    expect(update).toContain('`targetId` = $');
    expect(update).toContain('`targetRegionId` = $');
    updateDb.assertComplete();

    const saveDb = createScriptedExecutor();
    saveDb.expect(/SELECT .* FROM `ctr_comp_declared`/).returnsRows({
      uuid: ID,
      targetId: T,
      targetRegionId: 'eu',
    });
    saveDb
      .expect(/UPDATE `ctr_comp_declared`/)
      .returnsRows({ uuid: ID, targetId: null, targetRegionId: null });
    CtrCompDeclared.setExecutor(saveDb.executor);

    const [attached] = await CtrCompDeclared.findAll({});
    attached.targetId = null as any;
    attached.targetRegionId = null as any;
    await CtrCompDeclared.save(attached);

    const saveSql = saveDb.calls[1].sql;
    expect(saveSql).toContain('`targetId` = $targetId');
    expect(saveSql).toContain('`targetRegionId` = $targetRegionId');
    saveDb.assertComplete();
  });

  it('rejects all-null and mixed-null primary declared tuples with RELATION_VALUE_REQUIRED', async () => {
    const insertDb = createScriptedExecutor();
    CtrCompPkDeclared.setExecutor(insertDb.executor);

    await expect(
      CtrCompPkDeclared.save(
        primary({ targetId: null as any, targetRegionId: null as any }),
      ),
    ).rejects.toThrow(/RELATION_VALUE_REQUIRED/);
    expect(insertDb.calls).toHaveLength(0);
    insertDb.assertComplete();

    const mixedDb = createScriptedExecutor();
    CtrCompPkDeclared.setExecutor(mixedDb.executor);

    await expect(
      CtrCompPkDeclared.save(primary({ targetId: null as any })),
    ).rejects.toThrow(/RELATION_VALUE_REQUIRED/);
    expect(mixedDb.calls).toHaveLength(0);
    mixedDb.assertComplete();

    const updateDb = createScriptedExecutor();
    updateDb.expect(/SELECT .* FROM `ctr_comp_primary_declared`/).returnsRows({
      targetId: T,
      targetRegionId: 'eu',
    });
    CtrCompPkDeclared.setExecutor(updateDb.executor);

    const [row] = await CtrCompPkDeclared.findAll({});
    row.targetId = null as any;
    row.targetRegionId = null as any;
    await expect(CtrCompPkDeclared.save(row)).rejects.toThrow(
      /RELATION_VALUE_REQUIRED/,
    );
    expect(updateDb.calls).toHaveLength(1);
    updateDb.assertComplete();

    const batchDb = createScriptedExecutor();
    CtrCompPkDeclared.setExecutor(batchDb.executor);

    await expect(
      CtrCompPkDeclared.insertMany([
        primary({ targetId: null as any, targetRegionId: null as any }),
      ]),
    ).rejects.toThrow(/RELATION_VALUE_REQUIRED/);
    expect(batchDb.calls).toHaveLength(0);
    batchDb.assertComplete();

    const patchDb = createScriptedExecutor();
    CtrCompPkDeclared.setExecutor(patchDb.executor);

    await expect(
      CtrCompPkDeclared.updateBy({ targetId: T, targetRegionId: 'eu' }, {
        targetId: null,
        targetRegionId: null,
      } as any),
    ).rejects.toThrow(/RELATION_VALUE_REQUIRED/);
    expect(patchDb.calls).toHaveLength(0);
    patchDb.assertComplete();
  });
});
