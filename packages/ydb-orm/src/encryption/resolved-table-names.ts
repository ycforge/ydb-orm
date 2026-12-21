import { resolveEffectiveTableName } from '../core/table-names.js';
import { getYdbEntityMetadata } from '../metadata/entity-metadata.js';
import {
  DEFAULT_ENCRYPTION_AUDIT_TABLE,
  DEFAULT_ENCRYPTION_JOB_TABLE,
  type YdbEncryptionOptions,
} from './config/ydb-encryption-options.js';
import type { YdbTenantDescriptor } from './metadata/tenant-metadata.js';

/** Effective physical names of the internal encryption job/audit tables. */
export interface ResolvedEncryptionTableNames {
  readonly jobTableName: string;
  readonly auditTableName: string;
}

/**
 * Resolves the job and audit table names of the connection options (#315).
 * Logical option values stay untouched; the entity ignore flag never applies
 * to internal tables.
 */
export function resolveEncryptionTableNames(
  options: YdbEncryptionOptions | undefined,
  prefix: string | undefined,
): ResolvedEncryptionTableNames {
  return {
    jobTableName: resolveEffectiveTableName(
      options?.jobs?.tableName ?? DEFAULT_ENCRYPTION_JOB_TABLE,
      prefix,
      false,
    ),
    auditTableName: resolveEffectiveTableName(
      options?.audit?.tableName ?? DEFAULT_ENCRYPTION_AUDIT_TABLE,
      prefix,
      false,
    ),
  };
}

/**
 * Returns a copy of a tenant descriptor with physical `keysTable` and, for a
 * local descriptor, physical `localTableName` (honoring the local entity's
 * `ignoreGlobalPrefix` flag). The keyspace `name` and PK stay logical;
 * external descriptors never acquire a local table. The source descriptor is
 * never mutated.
 */
export function resolveTenantDescriptorTables(
  descriptor: YdbTenantDescriptor,
  prefix: string | undefined,
): YdbTenantDescriptor {
  const keysTable = resolveEffectiveTableName(
    descriptor.keysTable,
    prefix,
    false,
  );
  let localTableName = descriptor.localTableName;
  if (descriptor.localTableName !== undefined) {
    const meta = descriptor.localEntity
      ? getYdbEntityMetadata(descriptor.localEntity)
      : undefined;
    localTableName = resolveEffectiveTableName(
      descriptor.localTableName,
      prefix,
      meta?.ignoreGlobalPrefix,
    );
  }
  if (
    keysTable === descriptor.keysTable &&
    localTableName === descriptor.localTableName
  ) {
    return descriptor;
  }
  return {
    ...descriptor,
    keysTable,
    ...(localTableName !== undefined ? { localTableName } : {}),
  };
}
