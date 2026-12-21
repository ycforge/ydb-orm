import { loadOptionalPeer } from '../core/optional-peer.js';
import { YdbQueryError } from '../core/query-error.js';
import type {
  YdbValidationProvider,
  YdbValidationOptions,
  YdbValidationErrorItem,
  YdbValidationContext,
} from './ydb-validate.interface.js';

/**
 * Safe explicit default (#95): missing properties are validated.
 * Previously this was hardcoded to true — @IsNotEmpty/@IsDefined on
 * unfilled fields silently passed validation on save() of a new object.
 */
const DEFAULT_SKIP_MISSING_PROPERTIES = false;

/** Minimal structural slice of ValidationError from class-validator. */
interface ClassValidatorErrorLike {
  property?: string;
  value?: unknown;
  constraints?: Record<string, string>;
  children?: ClassValidatorErrorLike[];
  /** Real ValidationError has a human-readable toString(). */
  toString?: () => string;
}

/** Constructor type used by class-validator metadata registries. */
type Constructor = new (...args: any[]) => any;

/** Minimal structural slice of ValidationMetadata from class-validator. */
interface ClassValidatorMetadataLike {
  target?: unknown;
  propertyName?: string;
  type?: string;
  [key: string]: unknown;
}

/** Minimal structural slice of MetadataStorage from class-validator. */
interface ClassValidatorMetadataStorageLike {
  getTargetValidationMetadatas: (
    targetConstructor: Constructor,
    targetSchema: string,
    always: boolean,
    strictGroups: boolean,
    groups?: string[],
  ) => ClassValidatorMetadataLike[];
  addValidationMetadata: (metadata: ClassValidatorMetadataLike) => void;
  /**
   * class-validator 0.14 stores a Map; 0.13.x stores a flat metadata array.
   */
  validationMetadatas?: Map<unknown, unknown> | unknown[];
}

interface ClassValidatorModuleLike {
  validate: (
    object: object,
    options?: Record<string, unknown>,
  ) => Promise<ClassValidatorErrorLike[]>;
  getMetadataStorage?: () => ClassValidatorMetadataStorageLike;
}

interface SelectiveMetadataRegistration {
  storage: ClassValidatorMetadataStorageLike;
  target: Constructor;
}

/**
 * `YdbValidationProvider` backed by `class-validator` (optional peer
 * dependency). Translates class-validator's `ValidationError` tree into
 * the structured `YdbValidationErrorItem[]` format.
 */
export class ClassValidatorProvider implements YdbValidationProvider {
  readonly supportsSelectiveValidation = true;
  private readonly groups?: string[];
  private readonly skipMissingProperties: boolean;

  constructor(options?: YdbValidationOptions) {
    this.groups = options?.groups;
    this.skipMissingProperties =
      options?.skipMissingProperties ?? DEFAULT_SKIP_MISSING_PROPERTIES;
  }

  async validate(
    entity: any,
    context?: YdbValidationContext,
  ): Promise<YdbValidationErrorItem[]> {
    // class-validator is an optional peer dependency
    const mod = await loadOptionalPeer<ClassValidatorModuleLike>(
      'class-validator',
      'ClassValidatorProvider',
    );
    const validateFn = mod.validate;

    const excluded = new Set(context?.excludeProperties ?? []);
    let target: object = entity as object;
    let registration: SelectiveMetadataRegistration | undefined;
    if (excluded.size > 0) {
      const selective = createSelectiveValidationTarget(
        mod,
        entity as object,
        excluded,
      );
      if (selective === null) return [];
      target = selective.target;
      registration = selective.registration;
    }

    try {
      const errors = await validateFn(target, {
        groups: this.groups,
        skipMissingProperties: this.skipMissingProperties,
      });

      if (!errors?.length) return [];

      const issues: YdbValidationErrorItem[] = [];
      collectIssues(errors, '', issues);
      return issues;
    } finally {
      if (registration) removeSelectiveMetadata(registration);
    }
  }
}

/**
 * Builds a validation target whose property metadata truly excludes the
 * expression-bearing properties. class-validator resolves metadata from
 * `object.constructor`, so a temporary constructor with cloned metadata is
 * required; merely dropping properties from the instance still runs their
 * validators (possibly custom validators with side effects) on `undefined`.
 */
function createSelectiveValidationTarget(
  mod: ClassValidatorModuleLike,
  entity: object,
  excluded: ReadonlySet<string>,
): {
  target: object;
  registration: SelectiveMetadataRegistration;
} | null {
  if (entity === null || typeof entity !== 'object') {
    throw new YdbQueryError(
      'EXPRESSION_VALIDATION_UNSUPPORTED',
      'Selective expression validation requires an object entity instance',
    );
  }
  const getMetadataStorage = mod.getMetadataStorage;
  if (typeof getMetadataStorage !== 'function') {
    throw new YdbQueryError(
      'EXPRESSION_VALIDATION_UNSUPPORTED',
      'class-validator does not expose getMetadataStorage; per-property exclusion is unavailable',
    );
  }
  let storage: ClassValidatorMetadataStorageLike;
  try {
    storage = getMetadataStorage();
  } catch {
    throw new YdbQueryError(
      'EXPRESSION_VALIDATION_UNSUPPORTED',
      'class-validator metadata storage is unavailable for per-property exclusion',
    );
  }
  if (
    !storage ||
    typeof storage.getTargetValidationMetadatas !== 'function' ||
    typeof storage.addValidationMetadata !== 'function'
  ) {
    throw new YdbQueryError(
      'EXPRESSION_VALIDATION_UNSUPPORTED',
      'class-validator metadata storage does not support per-property exclusion',
    );
  }
  const originalCtor = (entity as { constructor?: unknown }).constructor;
  if (typeof originalCtor !== 'function') {
    throw new YdbQueryError(
      'EXPRESSION_VALIDATION_UNSUPPORTED',
      'Selective expression validation requires a class-constructed entity',
    );
  }
  const originalMetadata = storage.getTargetValidationMetadatas(
    originalCtor as unknown as Constructor,
    undefined as unknown as string,
    false,
    false,
    undefined,
  );
  const remaining = originalMetadata.filter(
    (metadata) =>
      typeof metadata.propertyName !== 'string' ||
      !excluded.has(metadata.propertyName),
  );
  if (remaining.length === 0) return null;

  const selectiveCtor =
    function SelectiveValidationTarget(): void {} as unknown as Constructor;
  Object.defineProperty(selectiveCtor, 'name', {
    value: originalCtor.name,
    configurable: true,
  });
  // Keep the temporary constructor's prototype detached from the entity
  // prototype: class-validator discovers inherited metadata through the
  // constructor prototype chain, which would otherwise re-expose excluded
  // property metadata from the original class and its bases.
  for (const metadata of remaining) {
    const clone = Object.create(
      Object.getPrototypeOf(metadata) as object | null,
    ) as Record<string, unknown>;
    const descriptors = Object.getOwnPropertyDescriptors(metadata);
    descriptors.target = {
      value: selectiveCtor,
      writable: true,
      enumerable: true,
      configurable: true,
    };
    Object.defineProperties(clone, descriptors);
    storage.addValidationMetadata(clone);
  }
  const originalPrototype = Object.getPrototypeOf(entity) as object | null;
  const target = copyWithoutProperties(
    entity,
    excluded,
    originalPrototype ?? Object.create(null),
  );
  Object.defineProperty(target, 'constructor', {
    value: selectiveCtor,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  return {
    target,
    registration: { storage, target: selectiveCtor },
  };
}

/** Best-effort cleanup so temporary metadata does not accumulate forever. */
function removeSelectiveMetadata(
  registration: SelectiveMetadataRegistration,
): void {
  const metadatas = registration.storage.validationMetadatas;
  if (metadatas instanceof Map) {
    metadatas.delete(registration.target);
    return;
  }
  if (Array.isArray(metadatas)) {
    for (let index = metadatas.length - 1; index >= 0; index -= 1) {
      const entry = metadatas[index] as { target?: unknown } | null;
      if (
        entry !== null &&
        typeof entry === 'object' &&
        entry.target === registration.target
      ) {
        metadatas.splice(index, 1);
      }
    }
  }
}

function copyWithoutProperties(
  entity: any,
  excluded: ReadonlySet<string>,
  prototypeOverride?: object | null,
): object {
  if (entity === null || typeof entity !== 'object') return entity as object;
  const prototype: object | null =
    prototypeOverride !== undefined
      ? prototypeOverride
      : typeof Object.getPrototypeOf === 'function'
        ? (Object.getPrototypeOf(entity) as object | null)
        : null;
  const copy = Object.create(prototype) as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(entity)) {
    if (key === 'constructor' || excluded.has(key)) continue;
    const descriptor = Object.getOwnPropertyDescriptor(entity, key);
    if (!descriptor) continue;
    if ('value' in descriptor) {
      Object.defineProperty(copy, key, {
        value: descriptor.value,
        enumerable: descriptor.enumerable,
        configurable: true,
        writable: true,
      });
    } else {
      Object.defineProperty(copy, key, { ...descriptor, configurable: true });
    }
  }
  return copy;
}

/**
 * Flattens a ValidationError tree into a flat list of structured
 * errors: property (nesting via dot), constraint, message, value.
 */
function collectIssues(
  errors: ClassValidatorErrorLike[],
  prefix: string,
  out: YdbValidationErrorItem[],
): void {
  for (const error of errors ?? []) {
    const property = error.property
      ? prefix
        ? `${prefix}.${error.property}`
        : error.property
      : prefix;

    const constraints = error.constraints;
    const children = error.children;

    if (constraints) {
      for (const [constraint, message] of Object.entries(constraints)) {
        out.push({
          property,
          constraint,
          message: String(message),
          value: error.value,
        });
      }
    }

    if (children?.length) {
      collectIssues(children, property, out);
      continue;
    }

    // Neither constraints nor children: anomalous error format — don't drop it
    if (!constraints) {
      out.push({
        property,
        constraint: 'unknown',
        message: describeUnknownError(error),
        value: error.value,
      });
    }
  }
}

/** Safe serialization of an anomalous error without constraints. */
function describeUnknownError(error: ClassValidatorErrorLike): string {
  const text = error.toString?.();
  if (typeof text === 'string') return text;
  try {
    return JSON.stringify(error) ?? '';
  } catch {
    return 'unknown validation error';
  }
}
