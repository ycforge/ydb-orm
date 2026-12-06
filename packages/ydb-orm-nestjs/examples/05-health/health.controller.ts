/**
 * Контроллер health-check.
 *
 * `@Inject(...)` указан явно, потому что в examples/tsconfig.json
 * `emitDecoratorMetadata: false`: без явного токена Nest не сможет
 * вывести типы конструктора.
 *
 * Обратите внимание на лямбду в `health.check([...])`: Terminus ожидает
 * функцию, которая запускает проверку, а не готовый Promise.
 */
import { Controller, Get, Inject } from '@nestjs/common';
import { HealthCheck, HealthCheckService } from '@nestjs/terminus';
import { YdbHealthIndicator } from '@ycforge/ydb-orm-nestjs';

@Controller('health')
export class HealthController {
  constructor(
    @Inject(HealthCheckService)
    private readonly health: HealthCheckService,
    @Inject(YdbHealthIndicator)
    private readonly ydb: YdbHealthIndicator,
  ) {}

  @Get()
  @HealthCheck()
  check() {
    return this.health.check([() => this.ydb.pingCheck('ydb')]);
  }
}
