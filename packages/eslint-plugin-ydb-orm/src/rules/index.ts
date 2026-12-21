import type { Rule } from 'eslint';

import { rule as noDecoratorCallOutsideModel } from './no-decorator-call-outside-model.js';
import { rule as noInternalSubpathImport } from './no-internal-subpath-import.js';
import { rule as requireEntityPrimaryKey } from './require-entity-primary-key.js';
import { rule as noSqlValueInterpolation } from './no-sql-value-interpolation.js';
import { rule as validEntityTableName } from './valid-entity-table-name.js';
import { rule as validColumnTypeLiteral } from './valid-column-type-literal.js';
import { rule as validEncryptionAadPlacement } from './valid-encryption-aad-placement.js';
import { rule as validEncryptedColumnType } from './valid-encrypted-column-type.js';
import { rule as requireEntityDecoratorForColumn } from './require-entity-decorator-for-column.js';
import { rule as requireTopicHandler } from './require-topic-handler.js';
import { rule as validJoinTablePairing } from './valid-join-table-pairing.js';
import { rule as validEncryptedOptions } from './valid-encrypted-options.js';
import { rule as noRawSqlOutsideRepository } from './no-raw-sql-outside-repository.js';

export const rules: Record<string, Rule.RuleModule> = {
  'no-decorator-call-outside-model': noDecoratorCallOutsideModel,
  'no-internal-subpath-import': noInternalSubpathImport,
  'require-entity-primary-key': requireEntityPrimaryKey,
  'no-sql-value-interpolation': noSqlValueInterpolation,
  'valid-entity-table-name': validEntityTableName,
  'valid-column-type-literal': validColumnTypeLiteral,
  'valid-encryption-aad-placement': validEncryptionAadPlacement,
  'valid-encrypted-column-type': validEncryptedColumnType,
  'require-entity-decorator-for-column': requireEntityDecoratorForColumn,
  'require-topic-handler': requireTopicHandler,
  'valid-join-table-pairing': validJoinTablePairing,
  'valid-encrypted-options': validEncryptedOptions,
  'no-raw-sql-outside-repository': noRawSqlOutsideRepository,
};

export const recommendedRules = [
  'no-decorator-call-outside-model',
  'no-internal-subpath-import',
  'require-entity-primary-key',
  'no-sql-value-interpolation',
  'valid-entity-table-name',
  'valid-column-type-literal',
  'valid-encryption-aad-placement',
  'valid-encrypted-column-type',
  'require-entity-decorator-for-column',
  'require-topic-handler',
  'valid-join-table-pairing',
  'valid-encrypted-options',
] as const;
