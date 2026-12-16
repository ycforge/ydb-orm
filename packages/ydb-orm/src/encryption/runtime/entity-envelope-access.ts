import type { YdbBaseEntity } from '../../entity/base-entity.js';
import { getEntityRuntime } from '../../entity/entity-runtime.js';
import { canonicalStoredValue } from '../../core/canonical-value.js';
import type { YdbPrimitive } from '../../core/types.js';
import {
  getYdbEntityMetadata,
  type YdbEntityMetadata,
} from '../../metadata/entity-metadata.js';
import { resolveEntityTableMetadata } from '../../core/table-names.js';
import {
  getPhysicalDbSchema,
  isEntityEnvelopeEnrolled,
} from '../../persistence/physical-columns.js';
import { getPhysicalPrimaryKeys } from '../../relations/relation-join-columns.js';
import {
  getYdbEnumMetadata,
  type YdbEnumMeta,
} from '../../decorators/enum.decorator.js';
import { buildAad, DEFAULT_AAD_FORMAT, type AadFormat } from '../aad.js';
import type { ResolvedEntityEncryptionConfig } from '../config/effective-config.js';
import { YdbEncryptionError } from '../errors.js';
import type { YdbKeysetColumn } from '../jobs/keyset.js';
import type { YdbKeyService } from '../keys/key-service.js';
import { YdbEnvelopeReader } from '../read/envelope-read.js';
import { YdbEnvelopeWriter } from '../write/envelope-persistence.js';
import type { YdbEncryptionRuntime } from './encryption-runtime.js';

/**
 * Shared entity/view resolution for envelope-aware tooling (manager scans and
 * rotation strategies). One instance carries everything an envelope
 * read/write plan needs, so the same AAD canonicalization is used by status,
 * verification and rotation.
 */
export interface YdbEnvelopeEntityTable {
  entity: typeof YdbBaseEntity;
  meta: YdbEntityMetadata;
  config: ResolvedEntityEncryptionConfig;
  /** Physical PK columns in physical order (keyset/checkpoint order). */
  keysetColumns: YdbKeysetColumn[];
  /** Physical tenant FK columns in descriptor PK order. */
  tenantColumns: YdbKeysetColumn[];
  /** Declared encrypted property names (envelope field names). */
  encryptedFields: string[];
  /** True when the entity has the synthetic envelope columns. */
  enrolled: boolean;
}

function modeInvalid(entity: string, detail: string, field?: string): never {
  throw new YdbEncryptionError(
    'ENCRYPTION_MODE_INVALID',
    detail,
    field !== undefined ? { entity, field } : { entity },
  );
}

/** Canonical storage form of an AAD field read from a raw database row. */
export function canonicalStorageValueFor(
  table: Pick<YdbEnvelopeEntityTable, 'entity' | 'meta'>,
  field: string,
  value: unknown,
): string {
  const type = getPhysicalDbSchema(table.meta)[field];
  if (type === undefined) {
    return modeInvalid(
      table.entity.name,
      `AAD field "${field}" of ${table.entity.name} has no physical column type`,
      field,
    );
  }
  return canonicalStoredValue(type, value);
}

/**
 * Canonical entity-facing form of an AAD field (enum labels converted to their
 * stored ordinal, exactly like hydration).
 */
export function canonicalKeyValueFor(
  table: Pick<YdbEnvelopeEntityTable, 'entity' | 'meta'>,
  field: string,
  value: unknown,
): string {
  const type = getPhysicalDbSchema(table.meta)[field];
  if (type === undefined) {
    return modeInvalid(
      table.entity.name,
      `AAD field "${field}" of ${table.entity.name} has no physical column type`,
      field,
    );
  }
  const enumeration: YdbEnumMeta | undefined = getYdbEnumMetadata(
    table.entity,
  ).find((item) => item.propertyKey === field);
  return canonicalStoredValue(type, enumStoredValue(table, enumeration, value));
}

function enumStoredValue(
  table: Pick<YdbEnvelopeEntityTable, 'entity'>,
  enumeration: YdbEnumMeta | undefined,
  value: unknown,
): unknown {
  if (!enumeration || value === null || value === undefined) return value;
  const text =
    typeof value === 'string'
      ? value
      : typeof value === 'number' || typeof value === 'boolean'
        ? `${value}`
        : (JSON.stringify(value) ?? '[unsupported enum value]');
  if (!enumeration.values.includes(text)) {
    return modeInvalid(
      table.entity.name,
      `Invalid enum value "${text}" for field "${enumeration.propertyKey}"`,
      enumeration.propertyKey,
    );
  }
  return enumeration.storage === 'Int32'
    ? enumeration.values.indexOf(text)
    : text;
}

function aadFormat(table: YdbEnvelopeEntityTable): AadFormat {
  return getEntityRuntime(table.entity).aadFormat ?? DEFAULT_AAD_FORMAT;
}

function supplementaryAad(
  table: YdbEnvelopeEntityTable,
  source: Record<string, unknown>,
  field: { aadOverride?: string },
  storage: boolean,
): string {
  if (field.aadOverride !== undefined) return field.aadOverride;
  return buildAad(
    table.meta.aadFields,
    (name) => {
      const value = source[name];
      if (value === undefined || value === null) return value;
      return storage
        ? canonicalStorageValueFor(table, name, value)
        : canonicalKeyValueFor(table, name, value);
    },
    aadFormat(table),
  );
}

/** AAD field map for the provider context of one raw row or instance. */
export function aadFieldsFor(
  table: YdbEnvelopeEntityTable,
  source: Record<string, unknown>,
  storage: boolean,
): Record<string, string> {
  const values: Record<string, string> = {};
  for (const name of table.meta.aadFields) {
    const value = source[name];
    if (value === undefined || value === null) continue;
    values[name] = storage
      ? canonicalStorageValueFor(table, name, value)
      : canonicalKeyValueFor(table, name, value);
  }
  return values;
}

/** Envelope reader whose AAD callbacks resolve storage or instance values. */
export function createEnvelopeReaderFor(
  table: YdbEnvelopeEntityTable,
  keyService: YdbKeyService,
): YdbEnvelopeReader {
  return new YdbEnvelopeReader({
    entityClass: table.entity,
    meta: table.meta,
    config: table.config,
    keyService,
    supplementaryAad: (source, field, storage) =>
      supplementaryAad(table, source, field, storage),
    aadFields: (source, storage) => aadFieldsFor(table, source, storage),
  });
}

/** Envelope writer whose AAD callbacks resolve storage or instance values. */
export function createEnvelopeWriterFor(
  table: YdbEnvelopeEntityTable,
  keyService: YdbKeyService,
): YdbEnvelopeWriter {
  return new YdbEnvelopeWriter({
    entityClass: table.entity,
    meta: table.meta,
    config: table.config,
    keyService,
    buildSupplementaryAad: (source, field, storage) =>
      supplementaryAad(table, source, field, storage === true),
    buildAadFields: (source, storage) =>
      aadFieldsFor(table, source, storage === true),
  });
}

/**
 * Resolves the configured entity tables of one runtime. Entities without
 * `@YdbEntity` metadata are skipped: they cannot appear in a keyset scan.
 */
export function describeEnvelopeEntityTables(
  runtime: YdbEncryptionRuntime,
  entities: readonly (typeof YdbBaseEntity)[],
): YdbEnvelopeEntityTable[] {
  const tables: YdbEnvelopeEntityTable[] = [];
  for (const entity of entities) {
    const logicalMeta = getYdbEntityMetadata(entity);
    if (!logicalMeta) continue;
    const meta = resolveEntityTableMetadata(logicalMeta, runtime.prefix);
    const config = runtime.getEntityConfig(entity);
    const schema = getPhysicalDbSchema(meta);
    const keysetColumns: YdbKeysetColumn[] = [];
    for (const property of getPhysicalPrimaryKeys(meta)) {
      const type = schema[property] as YdbPrimitive | undefined;
      if (type === undefined) {
        throw new YdbEncryptionError(
          'ENCRYPTION_MODE_INVALID',
          `entity "${entity.name}" primary key "${property}" has no physical column type`,
          { entity: entity.name },
        );
      }
      keysetColumns.push({ column: property, type });
    }
    const tenantColumns: YdbKeysetColumn[] =
      config.tenantBinding?.columns.map((column) => ({
        column: column.column,
        type: column.type,
      })) ?? [];
    tables.push({
      entity,
      meta,
      config,
      keysetColumns,
      tenantColumns,
      encryptedFields: meta.encryptedFields.map((field) => field.propertyKey),
      enrolled: isEntityEnvelopeEnrolled(meta, runtime),
    });
  }
  return tables;
}
