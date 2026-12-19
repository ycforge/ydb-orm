import type { QueryOptions } from '../core/query-options.js';
import type { YdbBaseEntity } from '../entity/base-entity.js';

/** Result of a conditional UPDATE with optional RETURNING projection. */
export interface UpdateWhereResult<T> {
  /** Number of rows matched and updated. */
  affected: number;
  /** Approved plain returned fields, or [] when returning() was not used. */
  rows: Partial<T>[];
}

export interface UpdateWhereExecutionInput {
  factors: Record<string, any>[];
  patch?: Partial<Record<string, any>>;
  returning?: string[];
  options?: QueryOptions;
}

export interface UpdateWhereExecutor<T> {
  executeUpdateWhere(
    input: UpdateWhereExecutionInput,
  ): Promise<UpdateWhereResult<T>>;
}

/**
 * Chainable conditional UPDATE builder (#322): each where() call is an AND
 * factor, set() carries the patch (including write expressions) and
 * returning() selects approved plain fields.
 */
export class YdbUpdateBuilder<T extends YdbBaseEntity> {
  private readonly factors: Record<string, any>[];
  private patch?: Partial<Record<string, any>>;
  private returningFields?: string[];

  constructor(
    private readonly executor: UpdateWhereExecutor<T>,
    private readonly entityName: string,
    initialWhere: Record<string, any>,
  ) {
    this.factors = [initialWhere];
  }

  /** Adds a separate AND filter factor. */
  where(criteria: Record<string, any>): this {
    this.factors.push(criteria);
    return this;
  }

  /** Sets the patch fields (values or write expressions). */
  set(patch: Partial<Record<string, any>>): this {
    this.patch = patch;
    return this;
  }

  /** Selects approved plain fields to return. */
  returning(fields: string[]): this {
    this.returningFields = fields;
    return this;
  }

  execute(options?: QueryOptions): Promise<UpdateWhereResult<T>> {
    return this.executor.executeUpdateWhere({
      factors: [...this.factors],
      ...(this.patch !== undefined ? { patch: this.patch } : {}),
      ...(this.returningFields !== undefined
        ? { returning: [...this.returningFields] }
        : {}),
      ...(options !== undefined ? { options } : {}),
    });
  }
}
