/**
 * DI-слот для стратегий ротации/переноса tenant-а.
 *
 * Ядро 2.0.0 выполняет построчное переписывание только через реализацию
 * `YdbEncryptionRotationStrategies`, полученную по токену
 * `YDB_ENCRYPTION_STRATEGIES`. Релиз поставляет её в составе пакета; этот
 * модуль показывает, как подставить свою реализацию (например, обёртку над
 * корпоративным job-раннером).
 *
 * Заглушка ниже намеренно не реализует операции: пример демонстрирует только
 * проводку DI и не запускает ротацию. Без внедрённой реализации менеджер
 * отвечает `ENCRYPTION_MODE_INVALID` (fail closed), а не частичной ротацией.
 */
import { Module } from '@nestjs/common';
import type { YdbEncryptionRotationStrategies } from '@ycforge/ydb-orm';
import { getEncryptionStrategiesToken } from '@ycforge/ydb-orm-nestjs';

function notIncluded(operation: string) {
  return {
    createHandler: () => {
      throw new Error(
        `${operation}: подключите реализацию YdbEncryptionRotationStrategies ` +
          '(в релизе 2.0.0 она поставляется готовой)',
      );
    },
  };
}

const strategies = {
  rotateTek: notIncluded('rotateTek'),
  rewrapMek: notIncluded('rewrapMek'),
  rotateEek: notIncluded('rotateEek'),
  moveTenant: notIncluded('moveTenant'),
} as unknown as YdbEncryptionRotationStrategies;

@Module({
  providers: [
    { provide: getEncryptionStrategiesToken(), useValue: strategies },
  ],
  exports: [getEncryptionStrategiesToken()],
})
export class EncryptionStrategiesModule {}
