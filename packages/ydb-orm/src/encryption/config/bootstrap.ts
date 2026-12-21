import type { YdbBaseEntity } from '../../entity/base-entity.js';
import { getYdbEntityMetadata } from '../../metadata/entity-metadata.js';
import { YdbEncryptionError } from '../errors.js';
import {
  DEFAULT_ENCRYPTION_JOB_HEARTBEAT_MS,
  DEFAULT_ENCRYPTION_JOB_LEASE_MS,
  type YdbEncryptionOptions,
} from './ydb-encryption-options.js';
import { getReferencedTenantDescriptors } from '../metadata/tenant-metadata.js';
import {
  resolveEntityTableMetadata,
  validateTablePrefix,
} from '../../core/table-names.js';
import {
  resolveEncryptionTableNames,
  resolveTenantDescriptorTables,
} from '../resolved-table-names.js';
import { resolveMigrationTableNames } from '../../migrations/migration-table-names.js';
import { isEntityEnrolledForSchema } from '../schema/encryption-schema.js';
import { isEntityEnvelopeEnrolled } from '../../persistence/physical-columns.js';
import {
  assertOwnTablePrefixSupported,
  collectManyToManyParticipants,
  hasEntityTenantMetadata,
} from '../../metadata/table-prefix-eligibility.js';

/** CLI --batch-size and encryption.jobs.batchSize share this bound. */
export const MAX_ENCRYPTION_JOB_BATCH_SIZE = 10_000;

function invalid(
  detail: string,
  context?: Record<string, string | number>,
): never {
  throw new YdbEncryptionError('ENCRYPTION_MODE_INVALID', detail, context);
}

function requirePositiveInteger(
  value: unknown,
  option: string,
  max?: number,
): void {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    (max !== undefined && value > max)
  ) {
    invalid(
      `"${option}" must be an integer between 1 and ${max ?? 'Number.MAX_SAFE_INTEGER'}, got ${JSON.stringify(value)}`,
      { option },
    );
  }
}

function validateTableName(value: unknown, option: string): void {
  if (typeof value !== 'string' || value.trim().length === 0) {
    invalid(`"${option}" must be a non-empty table name`, { option });
  }
}

/**
 * Validates connection-level encryption option shapes that are not covered by
 * the provider registry: eekLifetime, key-cache/job bounds and table names
 * (contract A.2). Runs at bootstrap; no database access.
 */
function validateOptionShapes(options: YdbEncryptionOptions): void {
  if (
    options.eekLifetime !== undefined &&
    options.eekLifetime !== 'persistent' &&
    options.eekLifetime !== 'per-write'
  ) {
    invalid(
      `"encryption.eekLifetime" must be "persistent" or "per-write", got ${JSON.stringify(options.eekLifetime)}`,
      { option: 'encryption.eekLifetime' },
    );
  }
  if (options.keyCache !== undefined) {
    if (
      options.keyCache.enabled !== undefined &&
      typeof options.keyCache.enabled !== 'boolean'
    ) {
      invalid('"encryption.keyCache.enabled" must be a boolean');
    }
    if (options.keyCache.ttlMs !== undefined) {
      requirePositiveInteger(
        options.keyCache.ttlMs,
        'encryption.keyCache.ttlMs',
      );
    }
    if (options.keyCache.maxEntries !== undefined) {
      requirePositiveInteger(
        options.keyCache.maxEntries,
        'encryption.keyCache.maxEntries',
      );
    }
  }
  if (options.jobs !== undefined) {
    if (options.jobs.batchSize !== undefined) {
      requirePositiveInteger(
        options.jobs.batchSize,
        'encryption.jobs.batchSize',
        MAX_ENCRYPTION_JOB_BATCH_SIZE,
      );
    }
    if (options.jobs.leaseMs !== undefined) {
      requirePositiveInteger(options.jobs.leaseMs, 'encryption.jobs.leaseMs');
    }
    if (options.jobs.heartbeatMs !== undefined) {
      requirePositiveInteger(
        options.jobs.heartbeatMs,
        'encryption.jobs.heartbeatMs',
      );
    }
    const leaseMs = options.jobs.leaseMs ?? DEFAULT_ENCRYPTION_JOB_LEASE_MS;
    const heartbeatMs =
      options.jobs.heartbeatMs ?? DEFAULT_ENCRYPTION_JOB_HEARTBEAT_MS;
    if (heartbeatMs >= leaseMs) {
      invalid(
        `"encryption.jobs.heartbeatMs" (${heartbeatMs}) must be less than "encryption.jobs.leaseMs" (${leaseMs})`,
        { option: 'encryption.jobs.heartbeatMs' },
      );
    }
    if (options.jobs.tableName !== undefined) {
      validateTableName(options.jobs.tableName, 'encryption.jobs.tableName');
    }
  }
  if (options.audit !== undefined && options.audit.tableName !== undefined) {
    validateTableName(options.audit.tableName, 'encryption.audit.tableName');
  }
}

/**
 * Bootstrap validation of physical namespace collisions (contract B.7/E.4):
 * one keys table per tenant descriptor, no keys table equal to an entity table,
 * and neither the job nor the audit table may collide with an entity table, a
 * keys table, or each other. Runs before any entity is bound.
 */
export function validateEncryptionNamespaces(
  entities: readonly (typeof YdbBaseEntity)[],
  options?: YdbEncryptionOptions,
  prefix?: string,
  ownTablePrefixOverride?: string,
): void {
  const validatedPrefix = validateTablePrefix(prefix);
  const validatedOverride = validateTablePrefix(ownTablePrefixOverride);
  if (options === undefined) {
    if (validatedPrefix !== undefined) {
      resolveMigrationTableNames(validatedPrefix);
    }
    if (validatedOverride !== undefined) {
      const participants = collectManyToManyParticipants([...entities]);
      for (const entity of entities) {
        const meta = getYdbEntityMetadata(entity);
        if (meta) {
          resolveEntityTableMetadata(meta, validatedPrefix, validatedOverride);
          assertOwnTablePrefixSupported(entity, {
            enrolled: isEntityEnvelopeEnrolled(meta),
            tenant: hasEntityTenantMetadata(entity),
            manyToMany: participants.has(entity),
          });
        }
      }
    }
    return;
  }
  validateOptionShapes(options);

  const entityTables = new Map<string, string>();
  const participants =
    validatedOverride !== undefined
      ? collectManyToManyParticipants([...entities])
      : undefined;
  for (const entity of entities) {
    const meta = getYdbEntityMetadata(entity);
    if (meta) {
      const physical = resolveEntityTableMetadata(
        meta,
        validatedPrefix,
        validatedOverride,
      );
      if (validatedOverride !== undefined) {
        assertOwnTablePrefixSupported(entity, {
          enrolled: isEntityEnrolledForSchema(entity, options.mode),
          tenant: hasEntityTenantMetadata(entity),
          manyToMany: participants?.has(entity) === true,
        });
      }
      entityTables.set(physical.tableName, entity.name);
    }
  }

  const migrationNames =
    validatedPrefix !== undefined
      ? resolveMigrationTableNames(validatedPrefix)
      : undefined;
  if (migrationNames !== undefined) {
    for (const [table, owner] of [
      [migrationNames.migrationsTable, 'the migration bookkeeping table'],
      [migrationNames.stepsTable, 'the migration step bookkeeping table'],
    ] as const) {
      const entityOwner = entityTables.get(table);
      if (entityOwner !== undefined) {
        invalid(
          `reserved ${owner} "${table}" collides with the entity table of ${entityOwner}`,
          { table },
        );
      }
    }
  }

  const keysTables = new Map<string, string>();
  for (const rawDescriptor of getReferencedTenantDescriptors(entities)) {
    const descriptor = resolveTenantDescriptorTables(
      rawDescriptor,
      validatedPrefix,
    );
    const owner = `tenant keyspace "${descriptor.name}"`;
    const collision = keysTables.get(descriptor.keysTable);
    if (collision !== undefined) {
      invalid(
        `tenant keys table "${descriptor.keysTable}" is declared by ${collision} and ${owner}`,
        { table: descriptor.keysTable },
      );
    }
    keysTables.set(descriptor.keysTable, owner);
    if (
      migrationNames !== undefined &&
      (descriptor.keysTable === migrationNames.migrationsTable ||
        descriptor.keysTable === migrationNames.stepsTable)
    ) {
      invalid(
        `tenant keys table "${descriptor.keysTable}" of ${owner} collides with a reserved migration table`,
        { table: descriptor.keysTable },
      );
    }
    const entityOwner = entityTables.get(descriptor.keysTable);
    if (entityOwner !== undefined) {
      invalid(
        `tenant keys table "${descriptor.keysTable}" of ${owner} collides with the ` +
          `entity table of ${entityOwner}`,
        { table: descriptor.keysTable },
      );
    }
  }

  const resolvedNames = resolveEncryptionTableNames(options, validatedPrefix);
  const jobTable = resolvedNames.jobTableName;
  const auditTable = resolvedNames.auditTableName;
  if (jobTable === auditTable) {
    invalid(
      `encryption job table and audit table must differ (both "${jobTable}")`,
      { table: jobTable },
    );
  }
  for (const [table, owner] of [
    [jobTable, 'encryption jobs table'],
    [auditTable, 'encryption audit table'],
  ] as const) {
    const entityOwner = entityTables.get(table);
    if (entityOwner !== undefined) {
      invalid(
        `internal ${owner} "${table}" collides with the entity table of ${entityOwner}`,
        { table },
      );
    }
    const keysOwner = keysTables.get(table);
    if (keysOwner !== undefined) {
      invalid(`internal ${owner} "${table}" collides with ${keysOwner}`, {
        table,
      });
    }
    if (
      migrationNames !== undefined &&
      (table === migrationNames.migrationsTable ||
        table === migrationNames.stepsTable)
    ) {
      invalid(
        `internal ${owner} "${table}" collides with a reserved migration table`,
        { table },
      );
    }
  }
}
