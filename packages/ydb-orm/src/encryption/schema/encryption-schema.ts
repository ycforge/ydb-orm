import type { YdbPrimitive } from '../../core/types.js';
import type { YdbEntityMetadata } from '../../metadata/entity-metadata.js';
import type { ExpectedTableSchema } from '../../schema/schema-sync.js';
import type { YdbBaseEntity } from '../../entity/base-entity.js';
import type { YdbEncryptionMode } from '../config/ydb-encryption-options.js';
import type { YdbTenantDescriptor } from '../metadata/tenant-metadata.js';
import { getEntityEncryptionOptions } from '../decorators/entity-encryption.decorator.js';
import { getEncryptionSyntheticColumns } from '../../persistence/physical-columns.js';
import { YdbEncryptionError } from '../errors.js';
import { buildTekExpectedTableSchema } from '../keys/tek-schema.js';
import { buildJobExpectedTableSchema } from '../keys/job-schema.js';
import { buildAuditExpectedTableSchema } from '../keys/audit-schema.js';
import {
  resolveEffectiveTableName,
  validateTablePrefix,
} from '../../core/table-names.js';
import { resolveTenantDescriptorTables } from '../resolved-table-names.js';

/** Input of `buildEncryptionExpectedSchemas` (contract E.4). */
export interface YdbEncryptionSchemaOptions {
  mode: YdbEncryptionMode;
  tenantDescriptors: readonly YdbTenantDescriptor[];
  jobTableName?: string;
  auditTableName?: string;
}

function invalid(detail: string, context?: Record<string, string>): never {
  throw new YdbEncryptionError('ENCRYPTION_MODE_INVALID', detail, context);
}

/**
 * Enrollment for schema tooling, which has no bootstrapped runtime:
 * `@YdbEncryption({ mode })` wins, otherwise the connection mode applies
 * (contract E.4 / plan AD-4).
 */
export function isEntityEnrolledForSchema(
  entity: typeof YdbBaseEntity | (new (...args: any[]) => any),
  connectionMode: YdbEncryptionMode,
): boolean {
  const decorator = getEntityEncryptionOptions(entity);
  // Contract E.4: an explicit @YdbEncryption decorator enrolls the entity even
  // when its mode is `legacy` (rows still need scheme/envelope columns).
  return decorator !== undefined || connectionMode !== 'legacy';
}

/** Envelope columns of an entity for the expected physical schema. */
export function buildEntityEnvelopeColumns(
  meta: YdbEntityMetadata,
  enrolled: boolean,
): Record<string, YdbPrimitive> {
  return getEncryptionSyntheticColumns(meta, enrolled);
}

/**
 * Expected schemas of every internal encryption table: one TEK table per
 * referenced keyspace, the job table and the audit table (contract E.4).
 *
 * Collisions between internal table names fail configuration before any DDL.
 */
export function buildEncryptionExpectedSchemas(
  options: YdbEncryptionSchemaOptions,
  prefix?: string,
): ExpectedTableSchema[] {
  const validatedPrefix = validateTablePrefix(prefix);
  const deduped = dedupeTenantDescriptors(options.tenantDescriptors);
  const descriptors = deduped.map((descriptor) =>
    resolveTenantDescriptorTables(descriptor, validatedPrefix),
  );
  const keysTables = new Map<string, string>();
  for (const descriptor of descriptors) {
    const owner = keysTables.get(descriptor.keysTable);
    if (owner !== undefined && owner !== descriptor.name) {
      invalid(
        `tenant keyspaces "${owner}" and "${descriptor.name}" both use keys table ` +
          `"${descriptor.keysTable}"`,
        { table: descriptor.keysTable },
      );
    }
    keysTables.set(descriptor.keysTable, descriptor.name);
  }

  const jobTableName = options.jobTableName;
  const auditTableName = options.auditTableName;
  const resolvedJobTable = resolveEffectiveTableName(
    jobTableName ?? buildJobExpectedTableSchema().tableName,
    validatedPrefix,
    false,
  );
  const resolvedAuditTable = resolveEffectiveTableName(
    auditTableName ?? buildAuditExpectedTableSchema().tableName,
    validatedPrefix,
    false,
  );

  if (resolvedJobTable === resolvedAuditTable) {
    invalid(
      `encryption job table and audit table must differ ("${resolvedJobTable}")`,
      { table: resolvedJobTable },
    );
  }
  for (const [keysTable, keyspace] of keysTables) {
    if (keysTable === resolvedJobTable || keysTable === resolvedAuditTable) {
      invalid(
        `keys table "${keysTable}" of tenant "${keyspace}" collides with an ` +
          `internal encryption table`,
        { table: keysTable, keyspace },
      );
    }
  }

  const schemas: ExpectedTableSchema[] = descriptors.map((descriptor) =>
    buildTekExpectedTableSchema(descriptor),
  );
  schemas.push(buildJobExpectedTableSchema(resolvedJobTable));
  schemas.push(buildAuditExpectedTableSchema(resolvedAuditTable));
  return schemas;
}

function descriptorFingerprint(descriptor: YdbTenantDescriptor): string {
  return JSON.stringify({
    keysTable: descriptor.keysTable,
    primaryKey: descriptor.primaryKey.map((component) => [
      component.property,
      component.type,
    ]),
  });
}

/**
 * Keeps one descriptor per keyspace name. Identical re-declarations (e.g. the
 * same local descriptor discovered twice) collapse; conflicting definitions of
 * one keyspace fail configuration before any DDL.
 */
function dedupeTenantDescriptors(
  descriptors: readonly YdbTenantDescriptor[],
): YdbTenantDescriptor[] {
  const byName = new Map<string, YdbTenantDescriptor>();
  for (const descriptor of descriptors) {
    const existing = byName.get(descriptor.name);
    if (!existing) {
      byName.set(descriptor.name, descriptor);
      continue;
    }
    if (descriptorFingerprint(existing) !== descriptorFingerprint(descriptor)) {
      invalid(
        `tenant keyspace "${descriptor.name}" is declared with conflicting ` +
          `schemas (keys table / primary key)`,
        { keyspace: descriptor.name },
      );
    }
  }
  return [...byName.values()];
}
