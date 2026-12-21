import 'reflect-metadata';
import { describe, expect, it } from '@jest/globals';
import { Injectable, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { createAuth } from '@ycforge/auth';
import {
  YdbBaseEntity,
  YdbColumn,
  YdbEntity,
  YdbPrimaryColumn,
  type YdbRepository,
} from '@ycforge/ydb-orm';
import { InjectRepository, YdbOrmModule } from '../../src/index.js';

const endpoint = process.env.YDB_ENDPOINT;
const describeE2e = endpoint ? describe : describe.skip;

@YdbEntity('nest_e2e_items')
class NestE2eItem extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;

  @YdbColumn('Utf8')
  title!: string;
}

@Injectable()
class NestE2eService {
  constructor(
    @InjectRepository(NestE2eItem)
    readonly items: YdbRepository<NestE2eItem>,
  ) {}
}

@Module({
  imports: [
    YdbOrmModule.forRoot({
      useFactory: () => ({
        endpoint: endpoint!,
        auth: createAuth({
          type: (process.env.YDB_AUTH_TYPE ?? 'anonymous') as 'anonymous',
        }),
        sync: true,
        ...(process.env.YDB_DISABLE_DISCOVERY
          ? { driverOptions: { 'ydb.sdk.enable_discovery': false } }
          : {}),
      }),
    }),
    YdbOrmModule.forFeature([NestE2eItem]),
  ],
  providers: [NestE2eService],
})
class NestE2eAppModule {}

describeE2e('NestJS package against a real YDB', () => {
  it('boots the module, syncs the schema and serves a repository through DI', async () => {
    const app = await NestFactory.createApplicationContext(NestE2eAppModule, {
      logger: false,
    });
    try {
      const service = app.get(NestE2eService);

      const item = new NestE2eItem();
      item.title = 'nestjs-e2e';
      const saved = await service.items.save(item);
      expect(saved.uuid).toBeTruthy();

      const found = await service.items.findOneBy({ uuid: saved.uuid });
      expect(found?.title).toBe('nestjs-e2e');

      await service.items.delete(saved.uuid);
      expect(await service.items.findOneBy({ uuid: saved.uuid })).toBeNull();
    } finally {
      await app.close();
    }
  });
});
