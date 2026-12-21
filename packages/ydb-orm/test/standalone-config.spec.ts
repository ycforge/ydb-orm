import 'reflect-metadata';
import { describe, it, expect, afterEach, jest } from '@jest/globals';
import {
  YdbEntity,
  YdbColumn,
  YdbPrimaryColumn,
  YdbBaseEntity,
  YdbEncrypted,
  createOrmScope,
  releaseEntitiesFromScope,
  getEntityOrmScope,
} from '../src/index.js';
import type { YdbValidationProvider } from '../src/index.js';
import { TestOnlyEncryptionProvider } from '@ycforge/js-dev-tools';
import { configureEntities } from '../src/core/standalone.js';
import { getEntityRuntime } from '../src/entity/entity-runtime.js';
import { createMockExecutor } from './helpers/mock-executor.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';

@YdbEntity('test_users')
class TestUser extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;

  @YdbColumn('Utf8')
  name!: string;
}

@YdbEntity('test_posts')
class TestPost extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;

  @YdbColumn('Utf8')
  title!: string;
}

@YdbEntity('test_simple')
class TestSimple extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;

  @YdbColumn('Utf8')
  value!: string;
}

@YdbEntity('test_encrypted')
class TestEncrypted extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: string;

  @YdbEncrypted({ blindIndex: true })
  secret?: string;
}

/** Класс-наследник YdbBaseEntity без @YdbEntity. */
class UndecoratedStandalone extends YdbBaseEntity {}

/** Сущность без PK — метаданные невалидны. */
@YdbEntity('test_no_pk')
class NoPkStandalone extends YdbBaseEntity {
  @YdbColumn('Utf8')
  name!: string;
}

/** Тегированные заглушки провайдеров: по значению видно, кто использован. */
function makeTaggedProviders(tag: string) {
  return {
    encryptionProvider: {
      encrypt: (_plaintext: string) =>
        Promise.resolve(new TextEncoder().encode(`enc:${tag}`)),
      decrypt: (ciphertext: Uint8Array) =>
        Promise.resolve(
          new TextDecoder().decode(ciphertext).replace(/^enc:/, ''),
        ),
    },
    blindIndexProvider: {
      hash: (plaintext: string) => Promise.resolve(`bi:${tag}:${plaintext}`),
    },
  };
}

describe('configureEntities', () => {
  afterEach(() => {
    // Чистим runtime-состояние между тестами: сущности глобальны для файла.
    for (const e of [
      TestUser,
      TestPost,
      TestSimple,
      TestEncrypted,
      UndecoratedStandalone,
      NoPkStandalone,
    ]) {
      const scope = getEntityOrmScope(e);
      if (scope) {
        releaseEntitiesFromScope(scope, [e]);
      }
      e.setExecutor(undefined);
      e.setEncryptionProvider(undefined);
      e.setBlindIndexProvider(undefined);
      e.setValidationProvider(undefined);
    }
  });

  it('устанавливает executor на все сущности', async () => {
    const { executor } = createMockExecutor();
    configureEntities([TestUser, TestPost], { executor });

    // Если executor установлен, findAll() не бросит ошибку и вернёт пустой массив
    await expect(TestUser.findAll()).resolves.toEqual([]);
    await expect(TestPost.findAll()).resolves.toEqual([]);
  });

  it('устанавливает encryptionProvider и blindIndexProvider если переданы', async () => {
    const provider = new TestOnlyEncryptionProvider();
    const mock = createMockExecutor([[]]);

    configureEntities([TestEncrypted], {
      executor: mock.executor,
      encryptionProvider: provider,
      blindIndexProvider: provider,
    });

    const e = new TestEncrypted();
    e.secret = 'hello';
    await TestEncrypted.save(e);

    const [saveQ] = mock.queries;
    expect(saveQ.sql).toContain('UPSERT INTO `test_encrypted`');
    expect(saveQ.params.secret).toBeDefined();
    expect(saveQ.params.secret_bi).toBeDefined();
  });

  it('работает без опциональных провайдеров', async () => {
    const { executor } = createMockExecutor();
    configureEntities([TestSimple], { executor });

    await expect(TestSimple.findAll()).resolves.toEqual([]);
  });

  it('устанавливает executor на пустом массиве сущностей без ошибок', () => {
    const { executor } = createMockExecutor();
    expect(() => configureEntities([], { executor })).not.toThrow();
  });

  // ---- uuidVersion (#108) ----

  it('по умолчанию генерирует UUID v7', async () => {
    const mock = createMockExecutor([[]]);
    configureEntities([TestSimple], { executor: mock.executor });

    await TestSimple.save(Object.assign(new TestSimple(), { value: 'x' }));

    const generated = String(mock.queries[0].params.uuid);
    expect(generated[14]).toBe('7');
  });

  it('генерирует UUID v4 при uuidVersion: "v4"', async () => {
    const mock = createMockExecutor([[]]);
    configureEntities([TestSimple], {
      executor: mock.executor,
      uuidVersion: 'v4',
    });

    await TestSimple.save(Object.assign(new TestSimple(), { value: 'x' }));

    const generated = String(mock.queries[0].params.uuid);
    expect(generated[14]).toBe('4');
  });

  // ---- сброс провайдеров при повторном бутстрапе (#108) ----

  it('повторный бутстрап шифрованной сущности без провайдеров падает громко', () => {
    const mock = createMockExecutor([[]]);

    configureEntities([TestEncrypted], {
      executor: mock.executor,
      ...makeTaggedProviders('A'),
    });

    // Повторный бутстрап без провайдеров отклоняется валидацией с именем
    // сущности — провайдеры прошлой конфигурации не переживают его молча.
    expect(() =>
      configureEntities([TestEncrypted], { executor: mock.executor }),
    ).toThrow(
      /configureEntities\(\)[\s\S]*TestEncrypted[\s\S]*no encryptionProvider is configured/,
    );
    expect(mock.queries).toHaveLength(0);
  });

  it('повторный бутстрап сбрасывает прошлые провайдеры у обычной сущности', () => {
    const mock = createMockExecutor([[]]);
    const { encryptionProvider, blindIndexProvider } = makeTaggedProviders('A');

    // Провайдеры остались от прошлой конфигурации
    TestSimple.setExecutor(mock.executor);
    TestSimple.setEncryptionProvider(encryptionProvider);
    TestSimple.setBlindIndexProvider(blindIndexProvider);

    // Повторный бутстрап без провайдеров — явный сброс, а не «молча остались»
    configureEntities([TestSimple], { executor: mock.executor });

    expect(getEntityRuntime(TestSimple).encryptionProvider).toBeUndefined();
    expect(getEntityRuntime(TestSimple).blindIndexProvider).toBeUndefined();
  });

  it('повторный бутстрап подменяет executor и провайдеры на новые', async () => {
    const first = createMockExecutor([[]]);
    const second = createMockExecutor([[]]);

    configureEntities([TestEncrypted], {
      executor: first.executor,
      ...makeTaggedProviders('A'),
    });
    configureEntities([TestEncrypted], {
      executor: second.executor,
      ...makeTaggedProviders('B'),
    });

    const e = new TestEncrypted();
    e.secret = 'hello';
    await TestEncrypted.save(e);

    // Executor старой конфигурации больше не используется
    expect(first.queries).toHaveLength(0);
    expect(second.queries).toHaveLength(1);

    // Использованы новые провайдеры, а не оставшиеся от прошлого бутстрапа
    const [upsert] = second.queries;
    expect((upsert.params.secret as any).value).toEqual(
      new TextEncoder().encode('enc:B'),
    );
    expect((upsert.params.secret_bi as any).value).toBe('bi:B:hello');
  });

  // ---- валидация метаданных перед регистрацией (#108) ----

  it('класс без @YdbEntity — понятная ошибка с именем класса', () => {
    const { executor } = createMockExecutor();

    expect(() =>
      configureEntities([UndecoratedStandalone], { executor }),
    ).toThrow(
      /configureEntities\(\)[\s\S]*UndecoratedStandalone[\s\S]*is not decorated with @YdbEntity/,
    );
  });

  it('невалидная сущность — ошибка с именем сущности и списком проблем', () => {
    const { executor } = createMockExecutor();

    expect(() => configureEntities([NoPkStandalone], { executor })).toThrow(
      /configureEntities\(\)[\s\S]*NoPkStandalone[\s\S]*must declare at least one primary key/,
    );
  });

  it('валидирует все сущности до применения конфигурации (без частичной настройки)', async () => {
    const { executor } = createMockExecutor();

    @YdbEntity('test_atomic_valid')
    class AtomicValid extends YdbBaseEntity {
      @YdbPrimaryColumn('Uuid')
      uuid!: string;
    }

    expect(() =>
      configureEntities([AtomicValid, UndecoratedStandalone], { executor }),
    ).toThrow(/UndecoratedStandalone/);

    // Валидная соседняя сущность тоже не сконфигурирована
    await expect(AtomicValid.findAll()).rejects.toThrow(/YDB executor not set/);
    // И не claim-нута ни в одном скоупе
    expect(getEntityOrmScope(AtomicValid)).toBeUndefined();
  });

  // ---- атомарность владения сущностями (#199) ----

  it('failed configureEntities не claim-ит сущности и не блокирует их для другого скоупа', () => {
    const first = createOrmScope('atomic-standalone-first');
    const second = createOrmScope('atomic-standalone-second');
    const { executor } = createMockExecutor();

    // Попытка сконфигурировать невалидную сущность падает
    expect(() =>
      configureEntities([NoPkStandalone], { executor, scope: first }),
    ).toThrow(/must declare at least one primary key/);

    // Сущность не привязана к первому скоупу
    expect(getEntityOrmScope(NoPkStandalone)).toBeUndefined();

    // Делаем из неё копию-сущность и успешно конфигурируем во втором скоупе
    @YdbEntity('test_atomic_reuse')
    class AtomicReuse extends YdbBaseEntity {
      @YdbPrimaryColumn('Uuid')
      uuid!: string;
    }

    expect(() =>
      configureEntities([AtomicReuse], { executor, scope: second }),
    ).not.toThrow();
    expect(getEntityOrmScope(AtomicReuse)).toBe(second);
  });

  it('successful configureEntities claim-ит все сущности в скоупе', () => {
    const scope = createOrmScope('atomic-standalone-success');
    const { executor } = createMockExecutor();

    configureEntities([TestUser, TestPost], { executor, scope });

    expect(getEntityOrmScope(TestUser)).toBe(scope);
    expect(getEntityOrmScope(TestPost)).toBe(scope);
    expect(scope.entities.size).toBe(2);
  });

  // ---- validationProvider (#95) ----

  function makeTaggedValidationProvider(tag: string) {
    return {
      validate: (entity: any) =>
        Promise.resolve(
          entity.value === 'bad'
            ? [
                {
                  property: 'value',
                  constraint: 'isNotEmpty',
                  message: `invalid:${tag}`,
                },
              ]
            : [],
        ),
    } satisfies YdbValidationProvider;
  }

  it('подключает validationProvider и Active Record его использует (#95)', async () => {
    // UPDATE ... RETURNING * — мок возвращает строку результата
    const mock = createMockExecutor([
      [
        {
          uuid: '00000000-0000-4000-8000-000000000002',
          value: 'ok',
        },
      ],
    ]);
    const provider = makeTaggedValidationProvider('A');

    configureEntities([TestSimple], {
      executor: mock.executor,
      validationProvider: provider,
    });

    expect(getEntityRuntime(TestSimple).validationProvider).toBe(provider);

    // Невалидная сущность не пишется
    const bad = Object.assign(new TestSimple(), {
      uuid: '00000000-0000-4000-8000-000000000001',
      value: 'bad',
    });
    await expect(TestSimple.save(bad)).rejects.toThrow(
      /Validation failed for TestSimple: value: invalid:A \[isNotEmpty\]/,
    );
    expect(mock.queries).toHaveLength(0);

    // Валидная — пишется
    const good = Object.assign(new TestSimple(), {
      uuid: '00000000-0000-4000-8000-000000000002',
      value: 'ok',
    });
    await TestSimple.save(good);
    expect(mock.queries).toHaveLength(1);
  });

  it('повторный бутстрап подменяет validationProvider новым (#95)', async () => {
    const mock = createMockExecutor([[]]);
    const first = makeTaggedValidationProvider('A');
    const second = makeTaggedValidationProvider('B');

    configureEntities([TestSimple], {
      executor: mock.executor,
      validationProvider: first,
    });
    configureEntities([TestSimple], {
      executor: mock.executor,
      validationProvider: second,
    });

    expect(getEntityRuntime(TestSimple).validationProvider).toBe(second);

    const bad = Object.assign(new TestSimple(), {
      uuid: '00000000-0000-4000-8000-000000000001',
      value: 'bad',
    });
    await expect(TestSimple.save(bad)).rejects.toThrow(/invalid:B/);
  });

  it('повторный бутстрап без validationProvider сбрасывает прошлый (#95)', async () => {
    // UPDATE ... RETURNING * — мок возвращает строку результата
    const mock = createMockExecutor([
      [
        {
          uuid: '00000000-0000-4000-8000-000000000001',
          value: 'bad',
        },
      ],
    ]);
    const provider = makeTaggedValidationProvider('A');

    configureEntities([TestSimple], {
      executor: mock.executor,
      validationProvider: provider,
    });

    // Повторный бутстрап без провайдера валидации — явный сброс
    configureEntities([TestSimple], { executor: mock.executor });
    expect(getEntityRuntime(TestSimple).validationProvider).toBeUndefined();

    // Валидация больше не выполняется: UPDATE проходит и возвращает строку
    const bad = Object.assign(new TestSimple(), {
      uuid: '00000000-0000-4000-8000-000000000001',
      value: 'bad',
    });
    const saved = await TestSimple.save(bad);
    expect(saved).toBeInstanceOf(TestSimple);
    expect(mock.queries).toHaveLength(1);
    expect(mock.queries[0].sql).toContain('UPDATE `test_simple`');
  });
});

describe('configureEntities: атомарность runtime-конфигурации (#200)', () => {
  afterEach(() => {
    for (const e of [
      TestUser,
      TestPost,
      TestSimple,
      TestEncrypted,
      UndecoratedStandalone,
      NoPkStandalone,
    ]) {
      const scope = getEntityOrmScope(e);
      if (scope) {
        releaseEntitiesFromScope(scope, [e]);
      }
      e.setExecutor(undefined);
      e.setEncryptionProvider(undefined);
      e.setBlindIndexProvider(undefined);
      e.setValidationProvider(undefined);
    }
  });

  it('откатывает runtime-конфигурацию предыдущих сущностей при ошибке в середине списка', () => {
    const firstExecutor = createMockExecutor();
    const secondExecutor = createMockExecutor();

    // 1. Конфигурируем TestSimple с первым executor'ом (дефолтный скоуп)
    configureEntities([TestSimple], { executor: firstExecutor.executor });
    const simpleRuntimeBefore = getEntityRuntime(TestSimple);
    expect(simpleRuntimeBefore.executor).toBe(firstExecutor.executor);
    const simpleScopeBefore = getEntityOrmScope(TestSimple);
    expect(simpleScopeBefore).toBeDefined(); // привязан к дефолтному скоупу

    // 2. Пытаемся сконфигурировать [TestSimple, TestPost] со вторым executor'ом,
    //    где TestPost.setExecutor выбрасывает ошибку.
    const setExecutorSpy = jest.spyOn(TestPost, 'setExecutor');
    setExecutorSpy.mockImplementationOnce(() => {
      throw new Error('simulated configuration failure');
    });

    expect(() =>
      configureEntities([TestSimple, TestPost], {
        executor: secondExecutor.executor,
      }),
    ).toThrow('simulated configuration failure');

    // 3. Проверяем, что TestSimple откатился к первому executor'у
    const simpleRuntimeAfter = getEntityRuntime(TestSimple);
    expect(simpleRuntimeAfter.executor).toBe(firstExecutor.executor);
    // Провайдеры тоже должны быть восстановлены
    expect(simpleRuntimeAfter.encryptionProvider).toBeUndefined();
    expect(simpleRuntimeAfter.blindIndexProvider).toBeUndefined();
    expect(simpleRuntimeAfter.validationProvider).toBeUndefined();
    // Владение скоупом НЕ должно измениться (уже было до вызова)
    expect(getEntityOrmScope(TestSimple)).toBe(simpleScopeBefore);

    // 4. TestPost — это новая сущность в этом вызове, её владение скоупом откатывается
    expect(getEntityOrmScope(TestPost)).toBeUndefined();

    setExecutorSpy.mockRestore();
  });

  it('восстанавливает ПОЛНОЕ прежнее runtime-состояние сущности, сконфигурированной до падающего вызова', async () => {
    const firstExecutor = createMockExecutor([[]]);
    const secondExecutor = createMockExecutor([[]]);
    const scope = createOrmScope('atomic-full-rollback-scope', {
      transactions: { ambient: true, warnOutsideTransaction: true },
    });
    const { encryptionProvider, blindIndexProvider } = makeTaggedProviders('A');
    const validationProvider: YdbValidationProvider = {
      validate: () => Promise.resolve([]),
    };

    // 1. Сущность УЖЕ сконфигурирована до падающего вызова: заданы все
    //    опции, влияющие на runtime (executor, провайдеры, uuidVersion, aad).
    configureEntities([TestUser], {
      executor: firstExecutor.executor,
      scope,
      encryptionProvider,
      blindIndexProvider,
      validationProvider,
      uuidVersion: 'v4',
      aadFormat: 'legacy',
      aadReadFallback: false,
    });

    const before = getEntityRuntime(TestUser);
    const repositoryBefore = before.repository;
    expect(repositoryBefore).toBeDefined();

    // 2. Падающий вызов СНАЧАЛА применяет новую конфигурацию к TestUser
    //    (новый executor, провайдеры обнуляются, uuid -> v7, repository
    //    пересоздаётся), затем спотыкается на TestPost.
    const setExecutorSpy = jest.spyOn(TestPost, 'setExecutor');
    setExecutorSpy.mockImplementationOnce(() => {
      throw new Error('simulated configuration failure');
    });

    try {
      expect(() =>
        configureEntities([TestUser, TestPost], {
          executor: secondExecutor.executor,
          scope,
        }),
      ).toThrow('simulated configuration failure');
    } finally {
      setExecutorSpy.mockRestore();
    }

    // 3. Runtime TestUser восстановлен ТОЧНО к прежнему состоянию — по ссылкам.
    const after = getEntityRuntime(TestUser);
    expect(after.executor).toBe(firstExecutor.executor);
    expect(after.encryptionProvider).toBe(encryptionProvider);
    expect(after.blindIndexProvider).toBe(blindIndexProvider);
    expect(after.validationProvider).toBe(validationProvider);
    expect(after.uuidGenerator).toBe(before.uuidGenerator);
    expect(after.aadFormat).toBe('legacy');
    expect(after.aadReadFallback).toBe(false);
    expect(after.scope).toBe(scope);
    expect(after.transactions).toBe(scope.transactions);
    expect(after.repository).toBe(repositoryBefore);
    expect(after.repositoryDeps).toBe(before.repositoryDeps);

    // 4. Владение (#199): ранее принадлежавшая сущность осталась за скоупом,
    //    ново заявленная — освобождена.
    expect(getEntityOrmScope(TestUser)).toBe(scope);
    expect(scope.entities.has(TestUser)).toBe(true);
    expect(getEntityOrmScope(TestPost)).toBeUndefined();
    expect(scope.entities.has(TestPost)).toBe(false);

    // 5. Поведение: Active Record снова работает через прежний executor,
    //    а executor падающей конфигурации не использовался вовсе.
    await expect(TestUser.findAll()).resolves.toEqual([]);
    expect(firstExecutor.queries.length).toBeGreaterThan(0);
    expect(secondExecutor.queries).toHaveLength(0);
  });

  it('сохраняет конфигурацию при успешном вызове', () => {
    const firstExecutor = createMockExecutor();
    const secondExecutor = createMockExecutor();

    configureEntities([TestSimple], { executor: firstExecutor.executor });

    configureEntities([TestSimple, TestPost], {
      executor: secondExecutor.executor,
    });

    const simpleRuntime = getEntityRuntime(TestSimple);
    const postRuntime = getEntityRuntime(TestPost);
    expect(simpleRuntime.executor).toBe(secondExecutor.executor);
    expect(postRuntime.executor).toBe(secondExecutor.executor);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Envelope encryption wiring (WS1, contracts A.12 / C.1 / K.1)
// ─────────────────────────────────────────────────────────────────────────────
import { YdbEncryption, YdbTenant, YdbTenantEntity } from '../src/index.js';
import type {
  YdbEncryptionOptions,
  YdbEncryptionProvider,
} from '../src/index.js';
import { getAttachedEncryptionRuntime } from '../src/internal.js';
import {
  StubBlindIndexProvider,
  StubDataCryptoProvider,
  StubMasterKeyProvider,
} from './helpers/envelope-providers.js';

@YdbTenantEntity()
@YdbEntity('sw_tenant_orgs')
class SwTenantOrg extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;
}

@YdbEntity('sw_tenant_orders')
class SwTenantOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;

  @YdbTenant(() => SwTenantOrg)
  organization!: SwTenantOrg;

  @YdbEncrypted({ blindIndex: false })
  secret?: string;
}

@YdbEntity('sw_unbound')
class SwUnbound extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;

  @YdbEncrypted({ blindIndex: false })
  secret?: string;
}

@YdbEntity('sw_plain')
class SwPlain extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;

  @YdbColumn('Utf8')
  value!: string;
}

@YdbEntity('sw_legacy_secret')
class SwLegacySecret extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;

  @YdbEncrypted({ blindIndex: false })
  secret?: string;
}

const swLegacyProvider: YdbEncryptionProvider = {
  encrypt: () => Promise.resolve(new Uint8Array([1])),
  decrypt: () => Promise.resolve('legacy'),
};

function swConnection(): YdbEncryptionOptions {
  const master = new StubMasterKeyProvider('sw.mek:v1');
  const data = new StubDataCryptoProvider('sw.data:v1');
  const blindIndex = new StubBlindIndexProvider('sw.bi:v1');
  return {
    mode: 'full',
    master: { readProviders: [master], writeProvider: master },
    data: { readProviders: [data], writeProvider: data },
    blindIndex: { readProviders: [blindIndex], writeProvider: blindIndex },
  };
}

const swEntities = [
  SwTenantOrg,
  SwTenantOrder,
  SwUnbound,
  SwPlain,
  SwLegacySecret,
];

describe('configureEntities: envelope encryption wiring', () => {
  afterEach(() => {
    for (const entity of swEntities) {
      const scope = getEntityOrmScope(entity);
      if (scope) releaseEntitiesFromScope(scope, [entity]);
      entity.setExecutor(undefined);
      entity.setEncryptionProvider(undefined);
      entity.setBlindIndexProvider(undefined);
    }
  });

  it('attaches a runtime and the resolved per-entity config', () => {
    const scope = createOrmScope('sw-wiring');
    const { executor } = createMockExecutor();
    configureEntities([SwTenantOrder], {
      executor,
      scope,
      encryption: swConnection(),
    });

    const runtime = getAttachedEncryptionRuntime(scope);
    expect(runtime).toBeDefined();
    const entityRuntime = getEntityRuntime(SwTenantOrder);
    expect(entityRuntime.encryption?.runtime).toBe(runtime);
    expect(entityRuntime.encryption?.config.mode).toBe('full');
    expect(entityRuntime.encryption?.config.tenantBinding?.kind).toBe(
      'navigation',
    );
  });

  it('attaches a legacy runtime when no encryption options are passed', () => {
    const scope = createOrmScope('sw-legacy-runtime');
    const { executor } = createMockExecutor();
    configureEntities([SwPlain], { executor, scope });

    const runtime = getAttachedEncryptionRuntime(scope);
    expect(runtime?.options).toBeUndefined();
    expect(getEntityRuntime(SwPlain).encryption?.config.mode).toBe('legacy');
  });

  it('accepts a legacy provider from encryption.legacy for legacy entities', () => {
    const scope = createOrmScope('sw-legacy-coexistence');
    const { executor } = createMockExecutor();
    expect(() =>
      configureEntities([SwLegacySecret], {
        executor,
        scope,
        encryption: {
          ...swConnection(),
          mode: 'per-entity',
          legacy: { encryptionProvider: swLegacyProvider, readFallback: true },
        },
      }),
    ).not.toThrow();
  });

  it('uses encryption.legacy providers when no top-level providers are passed', async () => {
    const scope = createOrmScope('sw-legacy-only-provider');
    const db = createScriptedExecutor();
    configureEntities([SwLegacySecret], {
      executor: db.executor,
      scope,
      encryption: {
        mode: 'legacy',
        legacy: { encryptionProvider: swLegacyProvider },
      } as never,
    });

    db.expect(/UPSERT INTO `sw_legacy_secret`/).returnsRows();
    const instance = new SwLegacySecret();
    instance.uuid = '11111111-1111-4111-8111-111111111111';
    instance.secret = 's';
    await SwLegacySecret.insertMany([instance]);

    db.expect(/SELECT .* FROM `sw_legacy_secret`/).returnsRows({
      uuid: instance.uuid,
      secret: new Uint8Array([1]),
    });
    const found = await SwLegacySecret.find({ uuid: instance.uuid });
    expect(found?.secret).toBe('legacy');
    db.assertComplete();
  });

  it('fails before binding when the mode is missing', () => {
    const scope = createOrmScope('sw-missing-mode');
    const { executor } = createMockExecutor();
    expect(() =>
      configureEntities([SwPlain], {
        executor,
        scope,
        encryption: { master: undefined, data: undefined } as never,
      }),
    ).toThrow(/ENCRYPTION_MODE_INVALID[\s\S]*"encryption.mode" is required/);
    expect(getEntityOrmScope(SwPlain)).toBeUndefined();
    expect(getAttachedEncryptionRuntime(scope)).toBeUndefined();
  });

  it('fails before binding when a full-mode entity has no tenant binding', () => {
    const scope = createOrmScope('sw-tenant-required');
    const { executor } = createMockExecutor();
    expect(() =>
      configureEntities([SwUnbound], {
        executor,
        scope,
        encryption: swConnection(),
      }),
    ).toThrow(/ENCRYPTION_TENANT_REQUIRED/);
    expect(getEntityOrmScope(SwUnbound)).toBeUndefined();
    expect(getAttachedEncryptionRuntime(scope)).toBeUndefined();
    expect(getEntityRuntime(SwUnbound).executor).toBeUndefined();
  });

  it('restores the previous encryption wiring when a later entity fails', () => {
    const scope = createOrmScope('sw-rollback');
    const first = createMockExecutor();
    configureEntities([SwTenantOrder], {
      executor: first.executor,
      scope,
      encryption: swConnection(),
    });
    const previousRuntime = getEntityRuntime(SwTenantOrder).encryption?.runtime;
    expect(previousRuntime).toBeDefined();

    const second = createMockExecutor();
    const spy = jest.spyOn(SwPlain, 'setExecutor');
    spy.mockImplementationOnce(() => {
      throw new Error('simulated wiring failure');
    });
    try {
      expect(() =>
        configureEntities([SwTenantOrder, SwPlain], {
          executor: second.executor,
          scope,
          encryption: { ...swConnection(), mode: 'per-entity' },
        }),
      ).toThrow('simulated wiring failure');
    } finally {
      spy.mockRestore();
    }

    // The already-configured entity is rolled back to the previous runtime and
    // the failed candidate runtime was never attached.
    expect(getEntityRuntime(SwTenantOrder).encryption?.runtime).toBe(
      previousRuntime,
    );
    expect(getAttachedEncryptionRuntime(scope)).toBe(previousRuntime);
    expect(getEntityRuntime(SwTenantOrder).executor).toBe(first.executor);
    expect(getEntityOrmScope(SwPlain)).toBeUndefined();
  });

  it('supports an entity-level per-entity mode inside a full connection', () => {
    @YdbEncryption({ mode: 'per-entity' })
    @YdbEntity('sw_per_entity')
    class SwPerEntity extends YdbBaseEntity {
      @YdbPrimaryColumn('Uuid')
      uuid!: string;

      @YdbEncrypted({ blindIndex: false })
      secret?: string;
    }
    const scope = createOrmScope('sw-per-entity');
    const { executor } = createMockExecutor();
    configureEntities([SwPerEntity], {
      executor,
      scope,
      encryption: swConnection(),
    });
    expect(getEntityRuntime(SwPerEntity).encryption?.config.mode).toBe(
      'per-entity',
    );
    releaseEntitiesFromScope(scope, [SwPerEntity]);
  });
});
