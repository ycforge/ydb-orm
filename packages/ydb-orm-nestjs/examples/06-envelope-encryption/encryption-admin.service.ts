/**
 * Административный сервис: scoped `YdbEncryptionManager`.
 *
 * Тип менеджера импортируется из ЯДРА (`@ycforge/ydb-orm`), декоратор — из
 * Nest-пакета. Для Legacy-конфигурации токен резолвится в `undefined`.
 */
import { Injectable } from '@nestjs/common';
import type {
  YdbEncryptionManager,
  YdbEncryptionStatus,
  YdbEncryptionVerification,
} from '@ycforge/ydb-orm';
import { InjectEncryptionManager } from '@ycforge/ydb-orm-nestjs';

@Injectable()
export class EncryptionAdminService {
  constructor(
    @InjectEncryptionManager()
    private readonly manager: YdbEncryptionManager | undefined,
  ) {}

  /** Read-only проверка схемы/ключа без DDL (`dryRun: true`). */
  async checkSchema(): Promise<{ tables: string[] }> {
    if (!this.manager) return { tables: [] };
    const result = await this.manager.init({ dryRun: true });
    return { tables: result.verifiedTables };
  }

  async status(): Promise<YdbEncryptionStatus | undefined> {
    return await this.manager?.status();
  }

  async verify(): Promise<YdbEncryptionVerification | undefined> {
    return await this.manager?.verify();
  }
}
