import 'reflect-metadata';
import { jest } from '@jest/globals';
import { Test } from '@nestjs/testing';
import { Module } from '@nestjs/common';
import { createAuth } from '@ycforge/auth';
import { create } from '@bufbuild/protobuf';
import { anyPack } from '@bufbuild/protobuf/wkt';
import {
  CreateSessionResultSchema,
  TableServiceDefinition,
} from '@ydbjs/api/table';
import { StatusIds_StatusCode, IssueMessageSchema } from '@ydbjs/api/operation';
import {
  YdbCoreModule,
  YdbOrmModule,
  YDB_DRIVER,
  YDB_QUERY,
} from '../src/index.js';
import { UserEntity } from './fixtures/user/user.entity.js';
import { UserRoleEntity } from './fixtures/user_role/user_role.entity.js';
import { PhotoEntity } from './fixtures/photo/photo.entity.js';
import { TestOnlyEncryptionProvider } from '@ycforge/js-dev-tools';
import { createMockExecutor } from './helpers/mock-executor.js';

@Module({
  imports: [YdbOrmModule.forFeature([UserEntity, UserRoleEntity, PhotoEntity])],
})
class TestFeatureModule {}

/**
 * Fake driver: DescribeTable answers "table does not exist" —
 * SCHEME_ERROR with explicit text in issues (#91: only such SCHEME_ERROR
 * is treated as not-found) → sync must create all tables.
 */
function createFakeDriver() {
  const sessionResult = anyPack(
    CreateSessionResultSchema,
    create(CreateSessionResultSchema, { sessionId: 'session-1' }),
  );

  const tableClient = {
    createSession: jest.fn(() =>
      Promise.resolve({
        operation: { result: sessionResult },
      }),
    ),
    describeTable: jest.fn(() =>
      Promise.resolve({
        operation: {
          status: StatusIds_StatusCode.SCHEME_ERROR,
          issues: [
            create(IssueMessageSchema, {
              message: "path '/local/<table>' does not exist",
              severity: 1,
            }),
          ],
        },
      }),
    ),
    deleteSession: jest.fn(() => Promise.resolve({})),
  };

  const driver = {
    database: '/local',
    createClient: jest.fn(() => tableClient),
  };

  return { driver, tableClient };
}

describe('NestJS integration: schema sync on bootstrap', () => {
  it('creates tables for all registered entities when sync: true', async () => {
    const mock = createMockExecutor();
    const { driver, tableClient } = createFakeDriver();

    const module = await Test.createTestingModule({
      imports: [
        YdbCoreModule.forRootAsync({
          useFactory: () => ({
            endpoint: 'grpc://localhost:2136/local',
            auth: createAuth({ type: 'anonymous' }),
            encryptionProvider: new TestOnlyEncryptionProvider(),
            blindIndexProvider: new TestOnlyEncryptionProvider(),
            sync: true,
          }),
        }),
        TestFeatureModule,
      ],
    })
      .overrideProvider(YDB_DRIVER)
      .useValue(driver)
      .overrideProvider(YDB_QUERY)
      .useValue(mock.executor)
      .compile();

    // #93: schema sync no longer runs in the DI factory —
    // no DDL runs before bootstrap
    expect(mock.queries).toEqual([]);
    expect(driver.createClient).not.toHaveBeenCalled();

    await module.init();

    const ddl = mock.queries.map((q) => q.sql);

    // All three tables are created in onApplicationBootstrap, after registration
    // of entities from all modules
    expect(ddl.some((sql) => sql.startsWith('CREATE TABLE `users`'))).toBe(
      true,
    );
    expect(ddl.some((sql) => sql.startsWith('CREATE TABLE `user_roles`'))).toBe(
      true,
    );
    expect(ddl.some((sql) => sql.startsWith('CREATE TABLE `photos`'))).toBe(
      true,
    );

    // PK and synthetic blind index column are present; ciphertext is stored as Bytes
    const usersDdl = ddl.find((sql) => sql.startsWith('CREATE TABLE `users`'))!;
    expect(usersDdl).toContain('PRIMARY KEY (`uuid`)');
    expect(usersDdl).toContain('`email_encrypted` Bytes');
    expect(usersDdl).toContain('`email_encrypted_bi` Utf8');

    const rolesDdl = ddl.find((sql) =>
      sql.startsWith('CREATE TABLE `user_roles`'),
    )!;
    expect(rolesDdl).toContain(
      'PRIMARY KEY (`user_uuid`, `role_uuid`, `organization_uuid`)',
    );

    const photosDdl = ddl.find((sql) =>
      sql.startsWith('CREATE TABLE `photos`'),
    )!;
    expect(photosDdl).toContain('`author_email` Bytes');
    expect(photosDdl).toContain('`author_email_bi` Utf8');
    expect(photosDdl).toContain('`file_size` Int64');
    expect(photosDdl).toContain('`rating` Double');

    // DescribeTable went through the Table service, sessions are closed
    expect(driver.createClient).toHaveBeenCalledWith(TableServiceDefinition);
    expect(tableClient.deleteSession).toHaveBeenCalledTimes(3);

    await module.close();
  });

  it('does not run DDL when sync is not set', async () => {
    const mock = createMockExecutor();
    const { driver } = createFakeDriver();

    const module = await Test.createTestingModule({
      imports: [
        YdbCoreModule.forRootAsync({
          useFactory: () => ({
            endpoint: 'grpc://localhost:2136/local',
            auth: createAuth({ type: 'anonymous' }),
            encryptionProvider: new TestOnlyEncryptionProvider(),
            blindIndexProvider: new TestOnlyEncryptionProvider(),
          }),
        }),
        TestFeatureModule,
      ],
    })
      .overrideProvider(YDB_DRIVER)
      .useValue(driver)
      .overrideProvider(YDB_QUERY)
      .useValue(mock.executor)
      .compile();

    // Full bootstrap: no DDL runs even after init
    await module.init();

    expect(mock.queries).toEqual([]);
    expect(driver.createClient).not.toHaveBeenCalled();

    await module.close();
  });
});
