/**
 * NestJS-пример 05: health-check через Terminus.
 *
 * YdbCoreModule (внутри YdbOrmModule.forRoot) регистрирует YdbHealthIndicator
 * для своей конфигурации; TerminusModule добавляет HealthCheckService.
 * Сущности и forFeature не нужны: проверка идёт запросом `SELECT 1;`
 * через тот же YdbExecutor, что и остальная работа с БД.
 */
import { Module } from '@nestjs/common';
import { TerminusModule } from '@nestjs/terminus';
import { YdbOrmModule } from '@ycforge/ydb-orm-nestjs';
import { buildYdbOptions } from '../shared/options.js';
import { HealthController } from './health.controller.js';

@Module({
  imports: [
    YdbOrmModule.forRoot({
      useFactory: () => ({
        ...buildYdbOptions(),
        sync: false, // схема для health-check не нужна
      }),
    }),
    TerminusModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
