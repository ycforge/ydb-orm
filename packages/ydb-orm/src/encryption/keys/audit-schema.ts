import type { YdbPrimitive } from '../../core/types.js';
import type { ExpectedTableSchema } from '../../schema/schema-sync.js';
import { DEFAULT_ENCRYPTION_AUDIT_TABLE } from '../config/ydb-encryption-options.js';

/** Audit table name constant (contract E.3). */
export const DEFAULT_AUDIT_TABLE = DEFAULT_ENCRYPTION_AUDIT_TABLE;

/**
 * Exact physical schema of the append-only encryption audit table
 * (contract E.3, AD-14).
 */
export function buildAuditExpectedTableSchema(
  tableName: string = DEFAULT_ENCRYPTION_AUDIT_TABLE,
): ExpectedTableSchema {
  const columns: Record<string, YdbPrimitive> = {
    audit_id: 'Utf8',
    operation: 'Utf8',
    keyspace: 'Utf8',
    tenant_pk: 'Utf8',
    tek_id: 'Utf8',
    tek_version: 'Int64',
    actor: 'Utf8',
    at: 'Timestamp',
    details: 'Utf8',
  };
  return {
    tableName,
    columns,
    primaryKey: ['audit_id'],
    indexes: [],
    optionalColumns: [
      'keyspace',
      'tenant_pk',
      'tek_id',
      'tek_version',
      'details',
    ],
  };
}
