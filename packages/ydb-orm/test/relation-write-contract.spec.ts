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
  InMemoryQueryCache,
  ManyToOne,
  configureEntities,
  mapToYdb,
  canonicalStoredValue,
} from '../src/index.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';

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
];

function reset(): void {
  for (const entity of entities) {
    entity.setExecutor(undefined);
    entity.setCacheProvider(undefined);
  }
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
