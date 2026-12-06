/**
 * Точка входа примера 05-health.
 *
 * Используется application context, а не HTTP-сервер: пример не тянет
 * platform-зависимости, но задействует настоящий HealthCheckService и
 * настоящий контроллер. В реальном приложении повесьте HealthController
 * на HTTP-роут — `@HealthCheck()` сам отдаст 503 при статусе error.
 *
 * Недоступная уже после старта YDB — валидный результат демонстрации:
 * проверка вернёт status: "error" с причиной в error.ydb, а пример
 * завершится с кодом 0. (Сам старт требует живой YDB: драйвер подключается
 * на bootstrap, как и в остальных примерах.)
 */
import { HttpException } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { HealthController } from './health.controller.js';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn'],
  });
  try {
    const result = await app.get(HealthController).check();
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    // HealthCheckService бросает ServiceUnavailableException при агрегате
    // error — это ожидаемый сценарий «БД недоступна», а не падение примера.
    if (error instanceof HttpException) {
      console.log(JSON.stringify(error.getResponse(), null, 2));
    } else {
      throw error;
    }
  } finally {
    // onApplicationShutdown -> закрытие driver'а
    await app.close();
  }
}

void bootstrap().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
