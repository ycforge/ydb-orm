import type { YdbPrimitive } from '../../core/types.js';
import type { ExpectedTableSchema } from '../../schema/schema-sync.js';
import { DEFAULT_ENCRYPTION_JOB_TABLE } from '../config/ydb-encryption-options.js';

/** Job table name constant (contract E.2). */
export const DEFAULT_JOB_TABLE = DEFAULT_ENCRYPTION_JOB_TABLE;

/**
 * Exact physical schema of the encryption job table (contract E.2).
 * `job_id` is the only primary key; every optional column is nullable.
 */
export function buildJobExpectedTableSchema(
  tableName: string = DEFAULT_ENCRYPTION_JOB_TABLE,
): ExpectedTableSchema {
  const columns: Record<string, YdbPrimitive> = {
    job_id: 'Utf8',
    kind: 'Utf8',
    state: 'Utf8',
    entity_name: 'Utf8',
    table_name: 'Utf8',
    keyspace: 'Utf8',
    tenant_pk: 'Utf8',
    strategy: 'Utf8',
    target_ref: 'Utf8',
    checkpoint: 'Utf8',
    lease_owner: 'Utf8',
    lease_expires_at: 'Timestamp',
    fencing_token: 'Int64',
    dedupe_key: 'Utf8',
    error_code: 'Utf8',
    error_message: 'Utf8',
    created_at: 'Timestamp',
    updated_at: 'Timestamp',
    completed_at: 'Timestamp',
    manifest: 'Utf8',
    verification_state: 'Utf8',
    rows_processed: 'Int64',
    batches_processed: 'Int64',
  };
  return {
    tableName,
    columns,
    primaryKey: ['job_id'],
    indexes: [],
    optionalColumns: [
      'entity_name',
      'table_name',
      'keyspace',
      'tenant_pk',
      'strategy',
      'target_ref',
      'checkpoint',
      'lease_owner',
      'lease_expires_at',
      'dedupe_key',
      'error_code',
      'error_message',
      'completed_at',
      'manifest',
      'verification_state',
      'rows_processed',
      'batches_processed',
    ],
  };
}
