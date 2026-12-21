/**
 * Пример 15: трёхуровневое envelope-шифрование (MEK → TEK → EEK).
 *
 * Модель:
 *   Organization — локальный tenant (`@YdbTenantEntity`), keyspace env15-org;
 *   Order        — `full` (из конфигурации): MEK → TEK → EEK, blind index, lazy;
 *   Invoice      — `per-tenant`: MEK → TEK → данные, скалярный tenant-binding;
 *   Device       — `per-entity`: MEK → EEK → данные, tenant не нужен;
 *   LegacyNote   — `legacy`: прежний одноуровневый провайдер.
 *
 * Провайдеры — локальные из `@ycforge/orm-security-providers` (не KMS/HSM).
 * Ключи задаются env:
 *
 *   export YDB_ORM_ENC_KEY=$(openssl rand -base64 32)
 *   export YDB_ORM_BI_KEY=$(openssl rand -base64 32)
 *
 * CLI-эквиваленты (см. README ядра, раздел «Envelope-шифрование»):
 *
 *   ydb-orm encryption:init --dry-run
 *   ydb-orm encryption:status --keyspace env15-org --json
 *   ydb-orm encryption:verify --entity Order --json
 *   ydb-orm encryption:tek:rotate --keyspace env15-org --tenant '<json>' \
 *     --strategy reencrypt-data --output ./retired-eek.jsonl
 *   ydb-orm encryption:tenant:move --entity Order --tenants-file ./moves.jsonl
 *
 * Массовый перенос tenant-а и ротация выполняются job-ом: каждый вызов
 * менеджера возвращает handle, а работу запускает handle.run(). Построчное
 * переписывание выполняют штатные YdbEncryptionRotationStrategies, которые
 * входят в релиз и используются менеджером/CLI по умолчанию; собственную
 * реализацию можно внедрить через конфигурацию.
 */
import {
  DEFAULT_ENCRYPTION_AUDIT_TABLE,
  DEFAULT_ENCRYPTION_JOB_TABLE,
  YdbSchemaSyncer,
  configureEntities,
  createDriver,
  createExecutor,
  getEncryptionManager,
  getOrCreateRepository,
  getReferencedTenantDescriptors,
} from '../../src/index.js';
import { buildYdbOptions } from '../shared/options.js';
import {
  Device,
  Invoice,
  LegacyNote,
  Order,
  Organization,
} from './entities/index.js';
import { buildExampleEncryption } from './shared/encryption.js';

const ENTITIES = [Organization, Order, Invoice, Device, LegacyNote];

async function main(): Promise<void> {
  const { options: encryption } = buildExampleEncryption();
  const dbOptions = buildYdbOptions();
  const driver = await createDriver(dbOptions);

  try {
    const executor = createExecutor(driver, dbOptions);
    const syncer = new YdbSchemaSyncer(driver, executor);

    configureEntities(ENTITIES, {
      executor,
      encryption,
      encryptionSchemaInspector: syncer,
    });

    // DEV: создаём таблицы сущностей (с synthetic-колонками), таблицы ключей,
    // job- и audit-таблицы. В продакшене — migration:generate / encryption:init.
    await syncer.sync(ENTITIES, {
      encryption: {
        mode: encryption.mode,
        tenantDescriptors: getReferencedTenantDescriptors(ENTITIES),
        jobTableName: DEFAULT_ENCRYPTION_JOB_TABLE,
        auditTableName: DEFAULT_ENCRYPTION_AUDIT_TABLE,
      },
    });

    const organizations = getOrCreateRepository(Organization);
    const orders = getOrCreateRepository(Order);
    const invoices = getOrCreateRepository(Invoice);
    const devices = getOrCreateRepository(Device);
    const notes = getOrCreateRepository(LegacyNote);
    const manager = getEncryptionManager();

    const sourceOrg = new Organization();
    sourceOrg.name = 'Org A';
    await organizations.save(sourceOrg);

    const targetOrg = new Organization();
    targetOrg.name = 'Org B';
    await organizations.save(targetOrg);

    // Явное создание TEK для обоих keyspace-tenant-ов (то же делает
    // encryption:tek:create). Без этого TEK создался бы при первой записи.
    const tekJob = await manager.createMissingTek({
      keyspace: 'env15-org',
      tenants: [{ id: sourceOrg.id }, { id: targetOrg.id }],
    });
    const tekRun = await tekJob.run();
    console.log(
      'createMissingTek:',
      tekRun.state,
      `rows=${tekRun.rowsProcessed}`,
    );

    // --- full: MEK → TEK → EEK ---
    const order = new Order();
    order.title = 'Заказ A-1';
    // Навигационный binding принимает частичный объект: достаточно PK.
    order.organization = { id: sourceOrg.id } as Organization;
    order.secret = 'card-4111';
    order.internalNote = 'lazy: внутренняя заметка';
    await orders.save(order);

    const loaded = await orders.find({ id: order.id });
    if (!loaded) throw new Error('Order was not saved');
    console.log('full: secret расшифрован:', loaded.secret);
    console.log(
      'full: lazy-поле до decryptLazyFields():',
      (loaded?.internalNote as unknown) instanceof Uint8Array
        ? 'ciphertext'
        : 'plaintext',
    );
    await loaded.decryptLazyFields();
    console.log(
      'full: lazy-поле после decryptLazyFields():',
      loaded.internalNote,
    );

    // Blind index: полный PK фиксирован, ORM сам resolves tenant проекцией.
    const bySecret = await orders.find({ id: order.id, secret: 'card-4111' });
    console.log('full: поиск по blind index (PK + tenant):', Boolean(bySecret));

    // Без tenant FK и без полного PK равенство по зашифрованному полю
    // неоднозначно — ORM отказывает до SQL.
    try {
      await orders.findAll({ secret: 'card-4111' });
      console.log('full: поиск без tenant (неожиданно) прошёл');
    } catch (error) {
      console.log(
        'full: поиск без tenant отклонён ->',
        (error as Error).message,
      );
    }

    // --- прозрачный перенос tenant-а (одна строка, одна транзакция) ---
    loaded.organization = { id: targetOrg.id } as Organization;
    await orders.save(loaded);
    const moved = await orders.find({ id: order.id, secret: 'card-4111' });
    console.log('move: строка читается под новым tenant-ом:', Boolean(moved));

    // --- per-tenant: MEK → TEK → данные, скалярный binding ---
    const invoice = new Invoice();
    invoice.organizationId = sourceOrg.id;
    invoice.title = 'Счёт A-1';
    invoice.secret = 'invoice-secret';
    await invoices.save(invoice);

    const invoiceFound = await invoices.find({
      organizationId: sourceOrg.id,
      secret: 'invoice-secret',
    });
    console.log(
      'per-tenant: поиск по tenant FK + blind index:',
      Boolean(invoiceFound),
    );

    // --- per-entity: MEK → EEK → данные ---
    const device = new Device();
    device.organizationId = sourceOrg.id;
    device.label = 'POS-1';
    device.secret = 'device-secret';
    await devices.save(device);

    const deviceFound = await devices.findAll({ secret: 'device-secret' });
    console.log(
      'per-entity: blind index без tenant-а:',
      deviceFound.length === 1,
    );

    // --- legacy рядом с envelope-режимами ---
    const note = new LegacyNote();
    note.title = 'Старая заметка';
    note.secret = 'legacy-secret';
    await notes.save(note);

    const noteLoaded = await notes.find({ id: note.id });
    console.log(
      'legacy: строка читается старым провайдером:',
      noteLoaded?.secret,
    );

    // --- read-only отчёты менеджера ---
    const status = await manager.status({ keyspace: 'env15-org' });
    console.log('status: mode =', status.mode);
    for (const keyspace of status.keyspaces) {
      console.log(
        `status: ${keyspace.name} current=${keyspace.currentVersion ?? '-'} ` +
          `versions=${keyspace.versions.length}`,
      );
    }
    for (const entity of status.entities) {
      console.log(`status: ${entity.entityName} -> ${entity.mode}`);
    }

    const verification = await manager.verify({ entity: 'Order' });
    console.log(
      `verify: checked=${verification.checkedRows} ok=${verification.okRows} ` +
        `issues=${verification.issues.length}`,
    );

    // Уборка: EEK живёт в конверте строки и удаляется вместе с ней.
    // TEK и job/audit-записи остаются (часть аудита и жизненного цикла ключей).
    await orders.delete(order.id);
    await invoices.delete(invoice.id);
    await devices.delete(device.id);
    await notes.delete(note.id);
    await organizations.delete(sourceOrg.id);
    await organizations.delete(targetOrg.id);
    console.log(
      'Строки удалены вместе с embedded EEK; TEK и job/audit-записи сохранены.',
    );
  } finally {
    driver.close();
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
