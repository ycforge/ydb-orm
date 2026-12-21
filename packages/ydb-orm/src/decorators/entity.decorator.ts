import 'reflect-metadata';
import { YdbPrimitive } from '../core/types.js';
import { validateTableName } from '../core/sql-utils.js';
import {
  YDB_ENTITY_KEY,
  YDB_ENTITY_OPTIONS_KEY,
  YDB_COLUMNS_KEY,
} from '../metadata/entity-metadata.js';
import { assertPrimaryKeyOrderShape } from '../metadata/primary-key-order.js';
import { registerYdbEntity } from '../metadata/entity-registry.js';

/** Options of `@YdbEntity` (#300). */
export interface YdbEntityOptions {
  /**
   * Explicit physical primary-key order. When present it MUST list every
   * physical primary-key column exactly once: declared @YdbPrimaryColumn
   * properties and relation-owned (shadow or adopted) PK columns. Absent —
   * the automatic declaration order is kept byte-for-byte.
   */
  readonly primaryKeyOrder?: readonly string[];
  /**
   * When true, a configured table prefix (#315) is not applied to this
   * entity's own table. M:N join tables are always prefixed regardless of
   * this flag. Own metadata only: a subclass with its own @YdbEntity and no
   * flag uses the prefix again. Default: false.
   */
  readonly ignoreGlobalPrefix?: boolean;
}

/**
 * Class decorator. Sets the table name in YDB.
 * The class is also registered in the global entity registry (see
 * entity-registry).
 *
 * The table name is validated immediately at decoration time (#91): it is
 * used to build the path for DescribeTable and DDL, so an invalid name must
 * fail at module load rather than on the first DB access. The optional
 * `primaryKeyOrder` is shape-validated at decoration time (#300); the
 * all-or-nothing check against the physical PK runs at metadata resolution.
 *
 * @param tableName - Table name in YDB (must match /^[a-zA-Z_][a-zA-Z0-9_]*$/).
 * @param options - Optional entity options (`primaryKeyOrder`).
 * @returns Class decorator function.
 * @throws If tableName or primaryKeyOrder is invalid.
 */
export function YdbEntity(
  tableName: string,
  options?: YdbEntityOptions,
): ClassDecorator {
  return (target) => {
    validateTableName(tableName);

    Reflect.defineMetadata(YDB_ENTITY_KEY, tableName, target);
    if (options !== undefined) {
      if (
        options.ignoreGlobalPrefix !== undefined &&
        typeof options.ignoreGlobalPrefix !== 'boolean'
      ) {
        throw new Error('@YdbEntity: "ignoreGlobalPrefix" must be a boolean');
      }
      assertPrimaryKeyOrderShape(
        (target as { name?: string }).name ?? 'class',
        options.primaryKeyOrder,
      );
      Reflect.defineMetadata(
        YDB_ENTITY_OPTIONS_KEY,
        Object.freeze({
          ...options,
          ...(options.primaryKeyOrder !== undefined
            ? { primaryKeyOrder: Object.freeze([...options.primaryKeyOrder]) }
            : {}),
        }),
        target,
      );
    }
    registerYdbEntity(target as unknown as new (...args: any[]) => any);

    if (!Reflect.hasMetadata(YDB_COLUMNS_KEY, target)) {
      Reflect.defineMetadata(
        YDB_COLUMNS_KEY,
        new Map<string, YdbPrimitive>(),
        target,
      );
    }
  };
}
