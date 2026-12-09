/**
 * Пример DI-проводки собственной реализации стратегий ротации/переноса.
 *
 * Штатные `YdbEncryptionRotationStrategies` входят в релиз и используются
 * ядром и CLI по умолчанию; Nest-менеджер без DI-провайдера стратегий
 * работает fail closed. Этот модуль нужен только если приложение хочет
 * заменить их своей реализацией (например, обёрткой над корпоративным
 * job-раннером или аудитом).
 *
 * Модуль НЕ импортируется в `AppModule` этого примера: иначе он перекрыл бы
 * штатные стратегии шаблонными обработчиками. Показана только проводка токена
 * `YDB_ENCRYPTION_STRATEGIES`; тела операций намеренно оставлены заглушками.
 */
import { Module } from '@nestjs/common';
import type { YdbEncryptionRotationStrategies } from '@ycforge/ydb-orm';
import { getEncryptionStrategiesToken } from '@ycforge/ydb-orm-nestjs';

function notImplemented(operation: string) {
  return {
    createHandler: () => {
      throw new Error(
        `${operation}: это шаблон пользовательской стратегии; ` +
          'реализуйте операцию или не перекрывайте штатные стратегии релиза',
      );
    },
  };
}

const strategies = {
  rotateTek: notImplemented('rotateTek'),
  rewrapMek: notImplemented('rewrapMek'),
  rotateEek: notImplemented('rotateEek'),
  moveTenant: notImplemented('moveTenant'),
} as unknown as YdbEncryptionRotationStrategies;

@Module({
  providers: [
    { provide: getEncryptionStrategiesToken(), useValue: strategies },
  ],
  exports: [getEncryptionStrategiesToken()],
})
export class CustomEncryptionStrategiesModule {}
