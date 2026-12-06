import 'reflect-metadata';
import { describe, expect, it } from '@jest/globals';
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
