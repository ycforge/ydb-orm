/**
 * Точка входа NestJS-примера 06 (envelope-шифрование).
 */
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { EncryptionAdminService } from './encryption-admin.service.js';
import { OrderService } from './order.service.js';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn'],
  });

  try {
    const admin = app.get(EncryptionAdminService);
    const orders = app.get(OrderService);

    const schema = await admin.checkSchema();
    console.log(
      'schema (dry-run init): таблиц проверено',
      schema.tables.length,
    );

    const statusBefore = await admin.status();
    console.log('status: mode =', statusBefore?.mode);

    const source = await orders.createOrganization('Nest Org A');
    const target = await orders.createOrganization('Nest Org B');

    const order = await orders.create(
      source.id,
      'Nest заказ-1',
      'nest-secret',
      'lazy: заметка',
    );

    const found = await orders.findByPkAndSecret(order.id, 'nest-secret');
    console.log('blind index (PK + tenant):', Boolean(found));

    const loaded = await orders.findDecrypted(order.id);
    if (!loaded) throw new Error('Order was not saved');
    console.log(
      'lazy до decryptLazyFields():',
      (loaded.internalNote as unknown) instanceof Uint8Array
        ? 'ciphertext'
        : 'plaintext',
    );
    await loaded.decryptLazyFields();
    console.log('lazy после decryptLazyFields():', loaded.internalNote);

    // Одна строка, одна транзакция: ciphertext и blind index пересчитаны
    // под новый tenant.
    await orders.move(order.id, target.id);
    const moved = await orders.findByPkAndSecret(order.id, 'nest-secret');
    console.log('после переноса tenant-а строка читается:', Boolean(moved));

    const statusAfter = await admin.status();
    const keyspace = statusAfter?.keyspaces.find(
      (entry) => entry.name === 'nest-env-org',
    );
    console.log(
      'status: tenant keyspace current =',
      keyspace?.currentVersion ?? 'нет',
      'versions =',
      keyspace?.versions.length ?? 0,
    );

    const verification = await admin.verify();
    console.log(
      `verify: checked=${verification?.checkedRows ?? 0} ` +
        `ok=${verification?.okRows ?? 0} issues=${verification?.issues.length ?? 0}`,
    );

    await orders.cleanup(order.id, [source.id, target.id]);
    console.log('Данные примера удалены; TEK и audit-записи сохранены.');
  } finally {
    await app.close();
  }
}

void bootstrap().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
