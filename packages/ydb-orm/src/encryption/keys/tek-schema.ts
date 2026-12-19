import type { YdbPrimitive } from '../../core/types.js';
import type { YdbTenantDescriptor } from '../metadata/tenant-metadata.js';
import type { ExpectedTableSchema } from '../../schema/schema-sync.js';

/** `key_version` of the tenant state row (spec §9.1). */
export const TEK_STATE_VERSION = 0;

/** Column name of the positive key-version primary key component. */
export const TEK_VERSION_COLUMN = 'key_version';

/** State-row-only columns. */
export const TEK_STATE_COLUMNS = ['current_version', 'latest_version'] as const;

/** Columns of a positive TEK version row. */
export const TEK_VERSION_ROW_COLUMNS = [
  'status',
  'wrapped_key',
  'mek_provider_id',
  'mek_id',
  'mek_version',
  'data_provider_id',
  'key_format_id',
  'wrap_algorithm_id',
  'disabled_at',
] as const;

/**
 * Exact physical schema of one per-keyspace TEK table (contract E.1).
 *
 * PK `(tenantPkColumns..., key_version Int64)`. Every column that is NULL on
 * either the state row (`key_version = 0`) or a version row is declared
 * optional in DDL.
 */
export function buildTekExpectedTableSchema(
  descriptor: YdbTenantDescriptor,
): ExpectedTableSchema {
  const columns: Record<string, YdbPrimitive> = {};
  for (const component of descriptor.primaryKey) {
    columns[component.property] = component.type;
  }
  columns[TEK_VERSION_COLUMN] = 'Int64';
  columns.tek_id = 'Utf8';
  columns.status = 'Utf8';
  columns.wrapped_key = 'Bytes';
  columns.mek_provider_id = 'Utf8';
  columns.mek_id = 'Utf8';
  columns.mek_version = 'Utf8';
  columns.data_provider_id = 'Utf8';
  columns.key_format_id = 'Utf8';
  columns.wrap_algorithm_id = 'Utf8';
  columns.current_version = 'Int64';
  columns.latest_version = 'Int64';
  columns.created_at = 'Timestamp';
  columns.updated_at = 'Timestamp';
  columns.disabled_at = 'Timestamp';

  return {
    tableName: descriptor.keysTable,
    columns,
    primaryKey: [
      ...descriptor.primaryKey.map((component) => component.property),
      TEK_VERSION_COLUMN,
    ],
    indexes: [],
    optionalColumns: [
      'status',
      'wrapped_key',
      'mek_provider_id',
      'mek_id',
      'mek_version',
      'data_provider_id',
      'key_format_id',
      'wrap_algorithm_id',
      'current_version',
      'latest_version',
      'updated_at',
      'disabled_at',
    ],
  };
}
