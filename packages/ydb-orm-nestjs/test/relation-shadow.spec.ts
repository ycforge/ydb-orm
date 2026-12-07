import 'reflect-metadata';
import { jest } from '@jest/globals';
import { Test } from '@nestjs/testing';
import { Module } from '@nestjs/common';
import { createAuth } from '@ycforge/auth';
import { create } from '@bufbuild/protobuf';
import { anyPack } from '@bufbuild/protobuf/wkt';
import { CreateSessionResultSchema } from '@ydbjs/api/table';
import { StatusIds_StatusCode, IssueMessageSchema } from '@ydbjs/api/operation';
import {
  YdbCoreModule,
  YdbOrmModule,
  YDB_DRIVER,
  YDB_QUERY,
} from '../src/index.js';
import { NestOrder } from './fixtures/relation_shadow/order.entity.js';
import { NestOrganization } from './fixtures/relation_shadow/organization.entity.js';
import { createMockExecutor } from './helpers/mock-executor.js';

@Module({
  imports: [YdbOrmModule.forFeature([NestOrder, NestOrganization])],
})
class ShadowFeatureModule {}

function createFakeDriver() {
  const sessionResult = anyPack(
    CreateSessionResultSchema,
    create(CreateSessionResultSchema, { sessionId: 'session-1' }),
  );
  const tableClient = {
    createSession: jest.fn(() =>
      Promise.resolve({ operation: { result: sessionResult } }),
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

const ORG = '22222222-2222-4222-8222-222222222222';
const ORDER = '11111111-1111-4111-8111-111111111111';

describe('NestJS: relation-owned shadow foreign keys', () => {
  it('schema sync creates the generated shadow columns at bootstrap', async () => {
    const mock = createMockExecutor();
    const { driver } = createFakeDriver();
    const module = await Test.createTestingModule({
      imports: [
        YdbCoreModule.forRootAsync({
          useFactory: () => ({
            endpoint: 'grpc://localhost:2136/local',
            auth: createAuth({ type: 'anonymous' }),
            sync: true,
          }),
        }),
        ShadowFeatureModule,
      ],
    })
      .overrideProvider(YDB_DRIVER)
      .useValue(driver)
      .overrideProvider(YDB_QUERY)
      .useValue(mock.executor)
      .compile();

    await module.init();

    const ddl = mock.queries.find((query) =>
      query.sql.startsWith('CREATE TABLE `nest_shadow_orders`'),
    );
    expect(ddl).toBeDefined();
    expect(ddl!.sql).toContain('`organizationId` Uuid');
    expect(ddl!.sql).toContain('`organizationRegionId` Utf8');
    expect(ddl!.sql).toContain('PRIMARY KEY (`id`)');
    await module.close();
  });

  it('Active Record writes and reads shadow values through DI', async () => {
    const row = {
      id: ORDER,
      organizationId: ORG,
      organizationRegionId: 'eu',
    };
    const mock = createMockExecutor([[], [[row]]], { sequential: true });
    const { driver } = createFakeDriver();
    const module = await Test.createTestingModule({
      imports: [
        YdbCoreModule.forRootAsync({
          useFactory: () => ({
            endpoint: 'grpc://localhost:2136/local',
            auth: createAuth({ type: 'anonymous' }),
            sync: false,
          }),
        }),
        ShadowFeatureModule,
      ],
    })
      .overrideProvider(YDB_DRIVER)
      .useValue(driver)
      .overrideProvider(YDB_QUERY)
      .useValue(mock.executor)
      .compile();
    await module.init();

    const order = new NestOrder();
    order.id = ORDER;
    order.organization = {
      id: ORG,
      region_id: 'eu',
    } as NestOrganization;
    await NestOrder.insertMany([order]);

    expect(mock.queries[0].sql).toContain('`organizationId`');
    expect(mock.queries[0].sql).toContain('`organizationRegionId`');

    const [loaded] = await NestOrder.findAll({});
    expect(mock.queries[1].sql).toContain('`organizationId`');
    expect(Object.keys(loaded)).not.toContain('organizationId');
    await module.close();
  });
});
