/**
 * Пример 13: кеширование запросов (read-through).
 *
 * Кеш в ORM — opt-in: без провайдера и явной опции { cache } каждый вызов
 * идёт в YDB. Провайдер из коробки — InMemoryQueryCache (LRU + TTL);
 * для прод-вычитки с нескольких инстансов реализуйте YdbQueryCacheProvider
 * поверх Valkey и передайте его так же — через cacheProvider.
 *
 * Правила, которые демонстрирует пример:
 * - чтение с { cache: { ttlMs } }: первый вызов — MISS (запрос в YDB),
 *   повторный — HIT (0 запросов);
 * - запись (save/updateBy/deleteBy) сама инвалидирует кеш: точечно по
 *   полному PK, иначе — по тегу таблицы;
 * - { cache: false } и любая активная транзакция — всегда мимо кеша.
 */
import { InMemoryQueryCache, getOrCreateRepository } from '../../src/index.js';
import { PostEntity } from '../shared/entities/index.js';
import { connectToYdb } from '../shared/setup.js';

async function main(): Promise<void> {
  const cache = new InMemoryQueryCache(1000);
  const { driver } = await connectToYdb([PostEntity], {
    cacheProvider: cache,
  });

  try {
    // Заливаем данные.
    const post = new PostEntity();
    post.title = 'Кешируемый пост';
    post.content = 'текст';
    post.views = 42;
    post.user_uuid = '00000000-0000-4000-8000-000000000000';
    await PostEntity.insertMany([post]);

    // --- 1. MISS → HIT: повторный findAll не ходит в YDB ---
    const where = { views: 42 };
    const opts = { cache: { ttlMs: 30_000 } } as const;
    const t1 = Date.now();
    await PostEntity.findAll(where, opts);
    const missMs = Date.now() - t1;
    const t2 = Date.now();
    const hit = await PostEntity.findAll(where, opts);
    const hitMs = Date.now() - t2;
    console.log(
      `MISS: ${missMs}ms, HIT: ${hitMs}ms, строк: ${hit.length}, stats:`,
      cache.stats(),
    );

    // --- 2. QueryBuilder: .cache() для getMany/getCount ---
    const repo = getOrCreateRepository(PostEntity);
    const top = await repo
      .query()
      .where({ views: 42 })
      .orderBy('views', 'DESC')
      .limit(10)
      .cache(30_000)
      .getMany();
    console.log('Топ через билдер (закэшировано):', top.length);
    const total = await repo.query().where({}).cache(30_000).getCount();
    console.log('Всего постов (закэшировано):', total, typeof total);

    // --- 3. Запись инвалидирует кеш: тот же PK-ключ после save свежий ---
    // Читаем строку по PK дважды (второй раз — HIT), затем меняем её save().
    // save() сносит ровно PK-тег, поэтому повторное чтение по тому же ключу —
    // MISS с новыми данными, а не stale-хит.
    const byPk = { uuid: post.uuid };
    await PostEntity.findOneBy(byPk, opts);
    await PostEntity.findOneBy(byPk, opts); // HIT
    post.views = 100;
    await PostEntity.save(post);
    const fresh = await PostEntity.findOneBy(byPk, opts);
    console.log(
      'После save views =',
      fresh?.views,
      '(ожидалось 100, stats:',
      cache.stats(),
      ')',
    );
    // Важно: save по полному PK сносит ТОЛЬКО PK-тег, но не тег таблицы.
    // Поэтому findAll-кеш из секции 1 (тег [posts]) остался тёплым:
    // не-PK выборки после точечной записи могут вернуть stale — для них
    // используйте updateBy/deleteBy с не-PK WHERE (сносит весь тег таблицы).
    const staleList = await PostEntity.findAll(where, opts); // HIT, views=42
    console.log(
      'findAll({ views: 42 }) после save — всё ещё хит со старыми данными, строк:',
      staleList.length,
    );

    // --- 4. Точечный отказ: мимо декораторов и политик ---
    const noCache = await PostEntity.findAll(where, { cache: false });
    console.log('Без кеша, строк:', noCache.length);

    // --- Чистим за собой ---
    await PostEntity.delete(post.uuid);
    console.log('После delete, stats:', cache.stats());
  } finally {
    driver.close();
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
