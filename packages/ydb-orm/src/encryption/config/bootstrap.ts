import type { YdbBaseEntity } from '../../entity/base-entity.js';
import { getYdbEntityMetadata } from '../../metadata/entity-metadata.js';
import { YdbEncryptionError } from '../errors.js';
import {
  DEFAULT_ENCRYPTION_AUDIT_TABLE,
  DEFAULT_ENCRYPTION_JOB_TABLE,
  DEFAULT_ENCRYPTION_JOB_HEARTBEAT_MS,
  DEFAULT_ENCRYPTION_JOB_LEASE_MS,
  type YdbEncryptionOptions,
} from './ydb-encryption-options.js';
import { getReferencedTenantDescriptors } from '../metadata/tenant-metadata.js';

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
): void {
  if (options === undefined) return;
  validateOptionShapes(options);

  const entityTables = new Map<string, string>();
  for (const entity of entities) {
    const meta = getYdbEntityMetadata(entity);
    if (meta) entityTables.set(meta.tableName, entity.name);
  }

  const keysTables = new Map<string, string>();
  for (const descriptor of getReferencedTenantDescriptors(entities)) {
    const owner = `tenant keyspace "${descriptor.name}"`;
    const collision = keysTables.get(descriptor.keysTable);
    if (collision !== undefined) {
      invalid(
        `tenant keys table "${descriptor.keysTable}" is declared by ${collision} and ${owner}`,
        { table: descriptor.keysTable },
      );
    }
    keysTables.set(descriptor.keysTable, owner);
    const entityOwner = entityTables.get(descriptor.keysTable);
    if (entityOwner !== undefined) {
      invalid(
        `tenant keys table "${descriptor.keysTable}" of ${owner} collides with the ` +
          `entity table of ${entityOwner}`,
        { table: descriptor.keysTable },
      );
    }
  }

  const jobTable = options.jobs?.tableName ?? DEFAULT_ENCRYPTION_JOB_TABLE;
  const auditTable = options.audit?.tableName ?? DEFAULT_ENCRYPTION_AUDIT_TABLE;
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
  }
}
