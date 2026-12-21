import 'reflect-metadata';
import {
  jest,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from '@jest/globals';
import type { YdbValidationErrorItem } from '../src/index.js';

/**
 * class-validator — опциональный peer dependency и в dev-окружении не
 * установлен: подменяем загрузчик peer-пакетов фейковой реализацией
 * validate(), фиксирующей переданные опции.
 */
const validateCalls: {
  object: unknown;
  options?: Record<string, unknown>;
}[] = [];
let validateResult: any[] = [];

function fakeValidate(object: object, options?: Record<string, unknown>) {
  validateCalls.push({ object, options });
  return Promise.resolve(validateResult);
}

let peerModule: Record<string, unknown> = { validate: fakeValidate };

jest.unstable_mockModule('../src/core/optional-peer.js', () => ({
  loadOptionalPeer: () => Promise.resolve(peerModule),
}));

type Constructor = new (...args: any[]) => any;

interface FakeMetadata {
  target?: Constructor;
  propertyName?: string;
  type: string;
  groups?: string[];
  always?: boolean;
  check?: (value: unknown) => string | undefined;
}

class FakeMetadataStorage {
  readonly validationMetadatas = new Map<unknown, FakeMetadata[]>();

  addValidationMetadata(metadata: FakeMetadata): void {
    const existing = this.validationMetadatas.get(metadata.target);
    if (existing) existing.push(metadata);
    else this.validationMetadatas.set(metadata.target, [metadata]);
  }

  getTargetValidationMetadatas(
    targetCtor: Constructor,
    _targetSchema: string,
    _always: boolean,
    _strictGroups: boolean,
    groups?: string[],
  ): FakeMetadata[] {
    const include = (metadata: FakeMetadata): boolean => {
      if (
        groups &&
        groups.length > 0 &&
        metadata.groups &&
        metadata.groups.length > 0
      ) {
        return metadata.groups.some((group) => groups.includes(group));
      }
      return true;
    };
    const originals = [
      ...(this.validationMetadatas.get(targetCtor) ?? []),
    ].filter(include);
    const inherited: FakeMetadata[] = [];
    for (const [key, list] of this.validationMetadatas.entries()) {
      if (key === targetCtor) continue;
      if (targetCtor.prototype instanceof (key as Constructor)) {
        inherited.push(...list);
      }
    }
    const uniqueInherited = inherited.filter(
      (candidate) =>
        include(candidate) &&
        !originals.some(
          (original) =>
            original.propertyName === candidate.propertyName &&
            original.type === candidate.type,
        ),
    );
    return originals.concat(uniqueInherited);
  }
}

function createMetadataPeer(metadata: FakeMetadata[]) {
  const storage = new FakeMetadataStorage();
  for (const item of metadata) storage.addValidationMetadata(item);
  const invoked: string[] = [];
  const validate = (object: object, options?: Record<string, unknown>) => {
    validateCalls.push({ object, options });
    const groups = options?.groups as string[] | undefined;
    const targetMetadata = storage.getTargetValidationMetadatas(
      (object as { constructor: Constructor }).constructor,
      '',
      false,
      false,
      groups,
    );
    const errors: any[] = [];
    for (const item of targetMetadata) {
      invoked.push(item.propertyName ?? '');
      if (
        groups &&
        groups.length > 0 &&
        item.groups &&
        item.groups.length > 0 &&
        !item.groups.some((group) => groups.includes(group))
      ) {
        continue;
      }
      const value = (object as Record<string, unknown>)[
        item.propertyName ?? ''
      ];
      const message = item.check?.(value);
      if (message) {
        errors.push({
          property: item.propertyName,
          constraints: { [item.type]: message },
          value,
        });
      }
    }
    return Promise.resolve(errors);
  };
  return {
    peer: { validate, getMetadataStorage: () => storage },
    storage,
    invoked,
  };
}

let ClassValidatorProvider: (typeof import('../src/validation/ydb-validate.provider.js'))['ClassValidatorProvider'];

beforeAll(async () => {
  ({ ClassValidatorProvider } =
    await import('../src/validation/ydb-validate.provider.js'));
});

beforeEach(() => {
  validateCalls.length = 0;
  validateResult = [];
  peerModule = { validate: fakeValidate };
});

describe('ClassValidatorProvider (#95)', () => {
  it('по умолчанию передаёт skipMissingProperties: false (безопасный дефолт)', async () => {
    const provider = new ClassValidatorProvider();
    await provider.validate({ name: 'x' });

    expect(validateCalls).toHaveLength(1);
    expect(validateCalls[0].options?.skipMissingProperties).toBe(false);
  });

  it('skipMissingProperties: true восстанавливает прежнее поведение', async () => {
    const provider = new ClassValidatorProvider({
      skipMissingProperties: true,
    });
    await provider.validate({});

    expect(validateCalls[0].options?.skipMissingProperties).toBe(true);
  });

  it('skipMissingProperties: false задаётся явно', async () => {
    const provider = new ClassValidatorProvider({
      skipMissingProperties: false,
    });
    await provider.validate({});

    expect(validateCalls[0].options?.skipMissingProperties).toBe(false);
  });

  it('groups пробрасываются в class-validator', async () => {
    const provider = new ClassValidatorProvider({ groups: ['create'] });
    await provider.validate({});

    expect(validateCalls[0].options?.groups).toEqual(['create']);
  });

  it('валидный объект — пустой список ошибок', async () => {
    validateResult = [];
    const provider = new ClassValidatorProvider();

    await expect(provider.validate({ name: 'x' })).resolves.toEqual([]);
  });

  it('ошибки маппятся в структуру: property/constraint/message/value', async () => {
    validateResult = [
      {
        property: 'name',
        constraints: { isNotEmpty: 'name should not be empty' },
        value: '',
      },
      {
        property: 'email',
        constraints: {
          isEmail: 'email must be an email',
          isNotEmpty: 'email should not be empty',
        },
        value: null,
      },
    ];
    const provider = new ClassValidatorProvider();

    const issues = await provider.validate({ name: '', email: null });

    const expected: YdbValidationErrorItem[] = [
      {
        property: 'name',
        constraint: 'isNotEmpty',
        message: 'name should not be empty',
        value: '',
      },
      {
        property: 'email',
        constraint: 'isEmail',
        message: 'email must be an email',
        value: null,
      },
      {
        property: 'email',
        constraint: 'isNotEmpty',
        message: 'email should not be empty',
        value: null,
      },
    ];
    expect(issues).toEqual(expected);
  });

  it('вложенные children разворачиваются с путём через точку', async () => {
    validateResult = [
      {
        property: 'profile',
        children: [
          {
            property: 'address',
            constraints: { isNotEmpty: 'address should not be empty' },
            value: undefined,
          },
        ],
      },
    ];
    const provider = new ClassValidatorProvider();

    const issues = await provider.validate({ profile: {} });

    // У родителя нет своих constraints — дубли не создаются
    expect(issues).toEqual([
      {
        property: 'profile.address',
        constraint: 'isNotEmpty',
        message: 'address should not be empty',
        value: undefined,
      },
    ]);
  });

  it('аномальная ошибка без constraints/children не теряется', async () => {
    validateResult = [{ property: 'mystery', value: 1 }];
    const provider = new ClassValidatorProvider();

    const issues = await provider.validate({ mystery: 1 });

    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      property: 'mystery',
      constraint: 'unknown',
    });
  });

  it('исключает метаданные свойств с выражениями до вызова валидатора', async () => {
    class DecoratedEntity {
      name = '';
      updated_at: unknown = { expression: true };
      secret = 'x';

      describe(): string {
        return `${this.name}:${this.secret}`;
      }
    }
    let excludedValidatorCalls = 0;
    const { peer, storage, invoked } = createMetadataPeer([
      {
        target: DecoratedEntity,
        propertyName: 'name',
        type: 'isNotEmpty',
        groups: ['create'],
        check: (value) => (value ? undefined : 'name should not be empty'),
      },
      {
        target: DecoratedEntity,
        propertyName: 'updated_at',
        type: 'customExpression',
        groups: ['create'],
        check: () => {
          excludedValidatorCalls += 1;
          throw new Error('excluded validator must not run');
        },
      },
      {
        target: DecoratedEntity,
        propertyName: 'secret',
        type: 'onlyUpdateGroup',
        groups: ['update'],
        check: (value) => (value === 'x' ? 'secret x' : undefined),
      },
    ]);
    peerModule = peer;
    const entity = new DecoratedEntity();
    const provider = new ClassValidatorProvider({ groups: ['create'] });

    const issues = await provider.validate(entity, {
      excludeProperties: ['updated_at'],
    });

    expect(invoked).toEqual(['name']);
    expect(excludedValidatorCalls).toBe(0);
    expect(issues).toEqual([
      {
        property: 'name',
        constraint: 'isNotEmpty',
        message: 'name should not be empty',
        value: '',
      },
    ]);
    const validated = validateCalls[0].object as DecoratedEntity;
    expect(Object.getPrototypeOf(validated)).toBe(DecoratedEntity.prototype);
    expect(validated.constructor).not.toBe(DecoratedEntity);
    expect(validated).toBeInstanceOf(DecoratedEntity);
    expect(validated.describe()).toBe(':x');
    expect(validateCalls[0].options?.groups).toEqual(['create']);
    expect(entity.constructor).toBe(DecoratedEntity);
    expect(storage.validationMetadatas.size).toBe(1);
    expect([...storage.validationMetadatas.keys()]).toEqual([DecoratedEntity]);
  });

  it('не запускает validate, если после исключения не осталось метаданных', async () => {
    class OnlyExpression {
      updated_at: unknown = { expression: true };
    }
    const { peer } = createMetadataPeer([
      {
        target: OnlyExpression,
        propertyName: 'updated_at',
        type: 'customExpression',
        check: () => {
          throw new Error('excluded validator must not run');
        },
      },
    ]);
    peerModule = peer;
    const provider = new ClassValidatorProvider();

    await expect(
      provider.validate(new OnlyExpression(), {
        excludeProperties: ['updated_at'],
      }),
    ).resolves.toEqual([]);
    expect(validateCalls).toHaveLength(0);
  });

  it('очищает временные метаданные в array-backed хранилище (class-validator 0.13)', async () => {
    class ArrayEntity {
      name = 'ok';
      email = 'ok@example.com';
      updated_at: unknown = { expression: true };
    }
    const originals: FakeMetadata[] = [
      { target: ArrayEntity, propertyName: 'name', type: 'isNotEmpty' },
      { target: ArrayEntity, propertyName: 'email', type: 'isEmail' },
      {
        target: ArrayEntity,
        propertyName: 'updated_at',
        type: 'customExpression',
      },
    ];
    const validationMetadatas: FakeMetadata[] = [...originals];
    const storage = {
      validationMetadatas,
      addValidationMetadata(metadata: FakeMetadata) {
        validationMetadatas.push(metadata);
      },
      getTargetValidationMetadatas(targetCtor: Constructor) {
        return validationMetadatas.filter(
          (metadata) => metadata.target === targetCtor,
        );
      },
    };
    let seenDuringValidate = -1;
    peerModule = {
      validate: (object: object, options?: Record<string, unknown>) => {
        validateCalls.push({ object, options });
        seenDuringValidate = validationMetadatas.length;
        return Promise.resolve([]);
      },
      getMetadataStorage: () => storage,
    };
    const provider = new ClassValidatorProvider();

    await expect(
      provider.validate(new ArrayEntity(), {
        excludeProperties: ['updated_at'],
      }),
    ).resolves.toEqual([]);

    // Two cloned metadata entries (name/email) were added for validation.
    expect(seenDuringValidate).toBe(originals.length + 2);
    // Cleanup removed every clone, leaving only the original array entries.
    expect(validationMetadatas).toEqual(originals);
    expect(validationMetadatas).toHaveLength(originals.length);
    expect(validationMetadatas[0]).toBe(originals[0]);
    expect(validationMetadatas[1]).toBe(originals[1]);
    expect(validationMetadatas[2]).toBe(originals[2]);
  });

  it('падает с EXPRESSION_VALIDATION_UNSUPPORTED без getMetadataStorage', async () => {
    peerModule = { validate: fakeValidate };
    const provider = new ClassValidatorProvider();

    await expect(
      provider.validate(
        { name: 'x', updated_at: {} },
        { excludeProperties: ['updated_at'] },
      ),
    ).rejects.toMatchObject({
      code: 'EXPRESSION_VALIDATION_UNSUPPORTED',
    });
    expect(validateCalls).toHaveLength(0);
  });

  it('падает с EXPRESSION_VALIDATION_UNSUPPORTED при неполной поддержке хранилища', async () => {
    peerModule = {
      validate: fakeValidate,
      getMetadataStorage: () => ({}),
    };
    const provider = new ClassValidatorProvider();

    await expect(
      provider.validate(
        { name: 'x', updated_at: {} },
        { excludeProperties: ['updated_at'] },
      ),
    ).rejects.toMatchObject({
      code: 'EXPRESSION_VALIDATION_UNSUPPORTED',
    });
    expect(validateCalls).toHaveLength(0);
  });
});
