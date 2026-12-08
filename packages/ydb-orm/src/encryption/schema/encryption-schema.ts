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
  return (decorator?.mode ?? connectionMode) !== 'legacy';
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
): ExpectedTableSchema[] {
  const keysTables = new Map<string, string>();
  for (const descriptor of options.tenantDescriptors) {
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
  const resolvedJobTable =
    jobTableName ?? buildJobExpectedTableSchema().tableName;
  const resolvedAuditTable =
    auditTableName ?? buildAuditExpectedTableSchema().tableName;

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

  const schemas: ExpectedTableSchema[] = options.tenantDescriptors.map(
    (descriptor) => buildTekExpectedTableSchema(descriptor),
  );
  schemas.push(buildJobExpectedTableSchema(resolvedJobTable));
  schemas.push(buildAuditExpectedTableSchema(resolvedAuditTable));
  return schemas;
}
