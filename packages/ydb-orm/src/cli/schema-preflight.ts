import type { YdbCliConfig } from './config.js';
import type { YdbEncryptionSchemaOptions } from '../encryption/schema/encryption-schema.js';
import { getReferencedTenantDescriptors } from '../encryption/metadata/tenant-metadata.js';
import { validateEncryptionNamespaces } from '../encryption/config/bootstrap.js';
import { buildExpectedSchemas } from '../schema/schema-sync.js';
import { requireEntityMeta } from './migration-verify.js';
import type { YdbBaseEntity } from '../entity/base-entity.js';
import { validateTablePrefix } from '../core/table-names.js';

/** Encryption schema options from a CLI config, when `encryption` is present. */
export function encryptionSchemaOptions(
  config: YdbCliConfig,
): YdbEncryptionSchemaOptions | undefined {
  if (!config.encryption || !config.entities?.length) return undefined;
  return {
    mode: config.encryption.mode,
    tenantDescriptors: getReferencedTenantDescriptors(config.entities),
    ...(config.encryption.jobs?.tableName !== undefined
      ? { jobTableName: config.encryption.jobs.tableName }
      : {}),
    ...(config.encryption.audit?.tableName !== undefined
      ? { auditTableName: config.encryption.audit.tableName }
      : {}),
  };
}

export function tableOptions(
  config: YdbCliConfig,
): { prefix?: string } | undefined {
  return config.prefix !== undefined ? { prefix: config.prefix } : undefined;
}

export function schemaTableOptions(
  config: YdbCliConfig,
  ownTablePrefixOverride: string | undefined,
): { prefix?: string; ownTablePrefixOverride?: string } | undefined {
  const options: { prefix?: string; ownTablePrefixOverride?: string } = {};
  if (config.prefix !== undefined) options.prefix = config.prefix;
  if (ownTablePrefixOverride !== undefined) {
    options.ownTablePrefixOverride = ownTablePrefixOverride;
  }
  return Object.keys(options).length ? options : undefined;
}

/**
 * Validates the prefixed table namespace of configured entities before any
 * connection is opened (#315/#324).
 */
export function validatePrefixedConfigTables(
  config: YdbCliConfig,
  ownTablePrefixOverride?: string,
): void {
  const configuredPrefix = validateTablePrefix(config.prefix);
  const validatedOverride = validateTablePrefix(ownTablePrefixOverride);
  if (
    (configuredPrefix === undefined && validatedOverride === undefined) ||
    !config.entities?.length
  ) {
    return;
  }
  for (const entity of config.entities) {
    requireEntityMeta(entity);
  }
  validateEncryptionNamespaces(
    config.entities as unknown as (typeof YdbBaseEntity)[],
    config.encryption,
    configuredPrefix,
    validatedOverride,
  );
  const encryption = encryptionSchemaOptions(config);
  buildExpectedSchemas(config.entities, {
    ...(encryption ? { encryption } : {}),
    ...(configuredPrefix !== undefined ? { prefix: configuredPrefix } : {}),
    ...(validatedOverride !== undefined
      ? { ownTablePrefixOverride: validatedOverride }
      : {}),
  });
}
