import { createAuth } from '@ycforge/auth';
import type { Driver } from '@ydbjs/core';
import {
  buildEncryptionExpectedSchemas,
  type ExpectedTableSchema,
  type YdbEncryptionOptions,
  type YdbModuleOptions,
  type YdbTableDescription,
} from '@ycforge/ydb-orm';
import { Type_PrimitiveTypeId } from '@ydbjs/api/value';
import {
  stubEncryptionStack,
  type StubBlindIndexProvider,
  type StubDataCryptoProvider,
  type StubMasterKeyProvider,
} from './envelope-providers.js';

export interface EncryptionStack {
  master: StubMasterKeyProvider;
  data: StubDataCryptoProvider;
  blindIndex: StubBlindIndexProvider;
}

/** Connection options shared by the NestJS envelope suites (no network). */
export function baseOptions(): YdbModuleOptions {
  return {
    endpoint: 'grpc://localhost:2136/local',
    auth: createAuth({ type: 'anonymous' }),
    driverFactory: () => ({ close: () => undefined }) as unknown as Driver,
  };
}

/**
 * `per-entity` envelope configuration with a deterministic provider stack.
 * `prefix` keeps provider IDs and internal table names distinct between named
 * configurations.
 */
export function encryptionOptions(
  prefix: string,
  overrides: Partial<YdbEncryptionOptions> = {},
): { encryption: YdbEncryptionOptions; stack: EncryptionStack } {
  const stack = stubEncryptionStack(prefix);
  return {
    stack,
    encryption: {
      mode: 'per-entity',
      master: {
        readProviders: [stack.master],
        writeProvider: stack.master,
      },
      data: {
        readProviders: [stack.data],
        writeProvider: stack.data,
      },
      blindIndex: {
        readProviders: [stack.blindIndex],
        writeProvider: stack.blindIndex,
      },
      jobs: { tableName: `${prefix}_jobs` },
      audit: { tableName: `${prefix}_audit` },
      ...overrides,
    },
  };
}

const PRIMITIVE_TYPES: Record<string, Type_PrimitiveTypeId> = {
  Uuid: Type_PrimitiveTypeId.UUID,
  Utf8: Type_PrimitiveTypeId.UTF8,
  Int64: Type_PrimitiveTypeId.INT64,
  Int32: Type_PrimitiveTypeId.INT32,
  Timestamp: Type_PrimitiveTypeId.TIMESTAMP,
  Bytes: Type_PrimitiveTypeId.STRING,
  Bool: Type_PrimitiveTypeId.BOOL,
  Json: Type_PrimitiveTypeId.JSON,
  JsonDocument: Type_PrimitiveTypeId.JSON_DOCUMENT,
};

/** Authoritative `DescribeTable` answer for one expected schema. */
export function describeExpected(
  schema: ExpectedTableSchema,
): YdbTableDescription {
  return {
    columns: new Map(
      Object.entries(schema.columns).map(([name, type]) => [
        name,
        PRIMITIVE_TYPES[type as string] ?? Type_PrimitiveTypeId.UTF8,
      ]),
    ),
    primaryKey: [...schema.primaryKey],
    indexes: [],
  };
}

/** Expected internal encryption tables of a `per-entity` configuration. */
export function expectedInternalTables(
  encryption: YdbEncryptionOptions,
): ExpectedTableSchema[] {
  return buildEncryptionExpectedSchemas({
    mode: encryption.mode,
    tenantDescriptors: [],
    ...(encryption.jobs?.tableName !== undefined
      ? { jobTableName: encryption.jobs.tableName }
      : {}),
    ...(encryption.audit?.tableName !== undefined
      ? { auditTableName: encryption.audit.tableName }
      : {}),
  });
}
