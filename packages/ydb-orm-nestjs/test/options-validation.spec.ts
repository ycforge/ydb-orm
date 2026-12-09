import 'reflect-metadata';
import { describe, expect, it } from '@jest/globals';
import {
  YdbBaseEntity,
  YdbEntity,
  YdbPrimaryColumn,
  configureEntities,
} from '@ycforge/ydb-orm';
import { YdbCoreModule, YDB_OPTIONS } from '../src/index.js';

describe('YdbCoreModule option validation', () => {
  it('validates useFactory output through the async options provider', async () => {
    const dynamicModule = YdbCoreModule.forRootAsync({
      useFactory: () => ({}) as any,
    });
    const optionsProvider = (dynamicModule.providers as any[]).find(
      (p) => p.provide === YDB_OPTIONS,
    );
    await expect(optionsProvider.useFactory()).rejects.toThrow(
      /"endpoint" is required/,
    );
  });
});

// The Nest module resolves YdbModuleOptions through the same core bootstrap
// validation as standalone configureEntities; the encryption option shape is
// covered here from the Nest package (full module wiring lands later).
@YdbEntity('nest_options_encryption')
class NestOptionsEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: string;
}

const executor = (() => ({
  transaction: () => ({ execute: () => Promise.resolve(undefined) }),
})) as never;

const master = { providerId: 'nest.mek:v1' };
const data = { providerId: 'nest.data:v1', keyFormatId: 'nest.format:v1' };

describe('encryption option validation (shared core bootstrap)', () => {
  it('requires mode whenever the encryption object is present', () => {
    expect(() =>
      configureEntities([NestOptionsEntity], {
        executor,
        encryption: { mode: undefined } as never,
      }),
    ).toThrow(/"encryption\.mode" is required/);
  });

  it('rejects conflicting legacy provider sources', () => {
    const topLevel = {
      encrypt: () => Promise.resolve(new Uint8Array()),
      decrypt: () => Promise.resolve(''),
    };
    const other = {
      encrypt: () => Promise.resolve(new Uint8Array()),
      decrypt: () => Promise.resolve('other'),
    };
    expect(() =>
      configureEntities([NestOptionsEntity], {
        executor,
        encryptionProvider: topLevel,
        encryption: {
          mode: 'per-entity',
          master: { readProviders: [master], writeProvider: master },
          data: { readProviders: [data], writeProvider: data },
          legacy: { encryptionProvider: other },
        } as never,
      }),
    ).toThrow(/conflicting legacy encryption providers/);
  });
});
