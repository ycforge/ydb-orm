/**
 * Пример 14: relation-owned shadow foreign keys.
 *
 * Показано:
 *  - `@ManyToOne(() => Target)` без объявленной скалярной FK-колонки для
 *    односоставного и составного PK цели;
 *  - запись через полный объект связи и через частичный `{ id, region_id }`;
 *  - очистка связи через `null`;
 *  - eager loading и явный `loadRelations()`;
 *  - фильтрация по полному составному PK и по не-PK полю цели;
 *  - физические FK-колонки не попадают в `Object.keys()` и `JSON.stringify()`.
 */
import { randomUUID } from 'node:crypto';
import { ExampleShadowOrganization } from './organization.entity.js';
import { ExampleShadowOrder } from './order.entity.js';
import { connectToYdb } from '../shared/setup.js';

async function main(): Promise<void> {
  const { driver } = await connectToYdb([
    ExampleShadowOrganization,
    ExampleShadowOrder,
  ]);

  try {
    // --- Целевые строки: две организации, PK = (id, region_id) ---
    const acme = new ExampleShadowOrganization();
    acme.id = randomUUID();
    acme.region_id = 'eu-central';
    acme.name = 'Acme EU';

    const globex = new ExampleShadowOrganization();
    globex.id = randomUUID();
    globex.region_id = 'us-east';
    globex.name = 'Globex US';
    await ExampleShadowOrganization.insertMany([acme, globex]);

    // --- Запись через полный объект связи ---
    const first = new ExampleShadowOrder();
    first.id = randomUUID();
    first.title = 'Через полный объект';
    first.organization = acme;

    // --- Запись через частичный объект: нужен только полный PK цели ---
    const second = new ExampleShadowOrder();
    second.id = randomUUID();
    second.title = 'Через частичный объект';
    second.organization = {
      id: globex.id,
      region_id: globex.region_id,
    } as ExampleShadowOrganization;

    await ExampleShadowOrder.insertMany([first, second]);

    // --- Чтение: eager loading уже подгрузил organization ---
    const orders = await ExampleShadowOrder.findAll({
      id: { $in: [first.id, second.id] },
    });
    for (const order of orders) {
      console.log(
        'Заказ:',
        order.title,
        '→ организация:',
        order.organization?.name,
      );
      // Физические FK-колонки скрыты: их нет ни в ключах, ни в JSON.
      console.log('  Object.keys:', Object.keys(order));
      console.log('  JSON:', JSON.stringify(order));
    }

    // --- Явная загрузка связи (та же батч-выборка) ---
    const loaded = (await ExampleShadowOrder.find({ id: first.id }))!;
    await loaded.loadRelations(['organization']);
    console.log('loadRelations:', loaded.organization?.name);

    // --- Фильтр по полному составному PK: один запрос без выборки цели ---
    const byFullPk = await ExampleShadowOrder.findAll({
      organization: { id: acme.id, region_id: acme.region_id },
    });
    console.log(
      'Фильтр по полному PK:',
      byFullPk.map((order) => order.title),
    );

    // --- Фильтр по не-PK полю цели: выборка идентичностей + grouped predicate ---
    const byName = await ExampleShadowOrder.findAll({
      organization: { name: 'Globex US' },
    });
    console.log(
      'Фильтр по name цели:',
      byName.map((order) => order.title),
    );

    // --- Очистка связи через null: обе FK-колонки становятся NULL ---
    loaded.organization = null as unknown as ExampleShadowOrganization;
    await ExampleShadowOrder.save(loaded);
    const cleared = (await ExampleShadowOrder.find({ id: first.id }))!;
    await cleared.loadRelations(['organization']);
    console.log('После null:', cleared.organization);

    // --- Обратная связь: дети группируются по полному PK родителя ---
    await acme.loadRelations(['orders']);
    console.log(
      'Заказы Acme:',
      acme.orders?.map((order) => order.title),
    );

    // --- Чистим за собой ---
    for (const order of [first, second]) {
      await ExampleShadowOrder.deleteBy({ id: order.id });
    }
    for (const organization of [acme, globex]) {
      await ExampleShadowOrganization.delete({
        id: organization.id,
        region_id: organization.region_id,
      });
    }
  } finally {
    driver.close();
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
