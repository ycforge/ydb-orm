/**
 * NestJS-пример 06: envelope-шифрование (`per-tenant`).
 *
 * `YdbCoreModule.forRootAsync` принимает `encryption`; `forFeature` привязывает
 * сущности к конфигурации и валидирует tenant-binding до старта приложения.
 * Стратегии ротации/переноса входят в релиз и используются по умолчанию;
 * пример собственной DI-реализации — в `strategies.module.ts` (не подключён).
 */
import { Module } from '@nestjs/common';
import { YdbCoreModule, YdbOrmModule } from '@ycforge/ydb-orm-nestjs';
import { buildYdbOptions } from '../shared/options.js';
import { EncryptionAdminService } from './encryption-admin.service.js';
import { Order, Organization } from './entities.js';
import { buildEncryptionOptions } from './encryption.config.js';
import { OrderService } from './order.service.js';

@Module({
  imports: [
    YdbCoreModule.forRootAsync({
      useFactory: () => ({
        ...buildYdbOptions(),
        sync: true, // dev only; в продакшене — миграции/encryption:init
        encryption: buildEncryptionOptions(),
      }),
    }),
    YdbOrmModule.forFeature([Organization, Order]),
  ],
  providers: [EncryptionAdminService, OrderService],
})
export class AppModule {}
