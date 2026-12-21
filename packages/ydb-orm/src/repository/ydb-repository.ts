import type { FindOptions, QueryOptions } from '../core/query-options.js';
import type { YdbBaseEntity } from '../entity/base-entity.js';
import type { YdbQueryBuilder } from '../query/query-builder.js';
import type {
  YdbEntityPersistence,
  YdbEntityConstructor,
} from '../persistence/entity-persistence.js';
import type { YdbEntityRelations } from '../relations/entity-relations.js';
import type { YdbWriteInput } from '../persistence/write-expressions.js';
import type { YdbUpdateBuilder } from '../persistence/update-where.js';
import type { KeysetOptions, KeysetPage } from '../query/keyset.js';
import type {
  InsertManyConflictOptions,
  InsertManyConflictResult,
} from '../persistence/insert-conflict.js';

export type { YdbEntityConstructor };

/**
 * Repository for working with a specific YDB entity.
 *
 * Contains `YdbEntityPersistence` (CRUD, encryption, lifecycle hooks)
 * and `YdbEntityRelations` (eager/lazy relations). Serves as the public DI API:
 * `YdbOrmModule.forFeature([...])` from `@ycforge/ydb-orm-nestjs` registers
 * an injectable `YdbRepository<Entity>`.
 *
 * Usage in NestJS:
 * ```ts
 * @Injectable()
 * class UserService {
 *   constructor(
 *     @InjectRepository(User) private repo: YdbRepository<User>,
 *   ) {}
 *
 *   async findByEmail(email: string) {
 *     return this.repo.findOneBy({ email });
 *   }
 * }
 * ```
 */
export class YdbRepository<T extends YdbBaseEntity> {
  constructor(
    public readonly entityClass: YdbEntityConstructor<T>,
    public readonly persistence: YdbEntityPersistence<T>,
    public readonly relations: YdbEntityRelations<T>,
  ) {}

  /**
   * Returns a fresh repository targeting this entity's own table with the
   * given prefix override (#324), without mutating metadata or the shared
   * runtime repository.
   */
  withPrefix(prefix: string): YdbRepository<T> {
    return new YdbRepository(
      this.entityClass,
      this.persistence.withOwnTablePrefix(prefix),
      this.relations,
    );
  }

  find(where: Record<string, any>, options?: QueryOptions): Promise<T | null> {
    return this.persistence.find(where, options);
  }

  findOneBy(
    where: Record<string, any>,
    options?: QueryOptions,
  ): Promise<T | null> {
    return this.persistence.findOneBy(where, options);
  }

  /**
   * @deprecated Use findAll() instead.
   */
  findAllPaged(
    where?: Record<string, any>,
    options?: QueryOptions & { pageSize?: number },
  ): Promise<T[]> {
    return this.persistence.findAllPaged(where ?? {}, options);
  }

  findAll(where?: Record<string, any>, options?: FindOptions): Promise<T[]> {
    return this.persistence.findAll(where ?? {}, options);
  }

  findBy(where: Record<string, any>, options?: FindOptions): Promise<T[]> {
    return this.persistence.findBy(where, options);
  }

  count(where?: Record<string, any>, options?: QueryOptions): Promise<number> {
    return this.persistence.count(where ?? {}, options);
  }

  query(): YdbQueryBuilder<T> {
    return this.persistence.query();
  }

  keyset(options: KeysetOptions): Promise<KeysetPage<T>> {
    return this.persistence.keyset(options);
  }

  insertMany(entities: T[], options?: QueryOptions): Promise<T[]>;
  insertMany(
    entities: YdbWriteInput<T>[],
    options?: QueryOptions,
  ): Promise<T[]>;
  insertMany(
    entities: T[] | YdbWriteInput<T>[],
    options?: QueryOptions,
  ): Promise<T[]> {
    return this.persistence.insertMany(entities, options);
  }

  insertManyWithConflict(
    entities: T[],
    options: InsertManyConflictOptions,
  ): Promise<InsertManyConflictResult>;
  insertManyWithConflict(
    entities: YdbWriteInput<T>[],
    options: InsertManyConflictOptions,
  ): Promise<InsertManyConflictResult>;
  insertManyWithConflict(
    entities: T[] | YdbWriteInput<T>[],
    options: InsertManyConflictOptions,
  ): Promise<InsertManyConflictResult> {
    return this.persistence.insertManyWithConflict(entities, options);
  }

  save(entity: T, options?: QueryOptions): Promise<T>;
  save(entity: YdbWriteInput<T>, options?: QueryOptions): Promise<T>;
  save(entity: T | YdbWriteInput<T>, options?: QueryOptions): Promise<T> {
    return this.persistence.save(entity, options);
  }

  delete(
    pkValue: string | number | Record<string, any>,
    options?: QueryOptions,
  ): Promise<T | null> {
    return this.persistence.delete(pkValue, options);
  }

  deleteBy(
    where: Record<string, any>,
    options?: QueryOptions,
  ): Promise<number> {
    return this.persistence.deleteBy(where, options);
  }

  updateBy(
    where: Record<string, any>,
    patch: Partial<Record<string, any>>,
    options?: QueryOptions,
  ): Promise<number> {
    return this.persistence.updateBy(where, patch, options);
  }

  updateWhere(where: Record<string, any>): YdbUpdateBuilder<T> {
    return this.persistence.updateWhere(where);
  }

  loadRelations(
    items: T[],
    relationNames: string[],
    options?: QueryOptions,
  ): Promise<void> {
    return this.relations.loadRelations(items, relationNames, options);
  }

  /**
   * @internal Bulk tenant-move row engine (contract H.2) for the explicit
   * `moveTenant` job strategy. The job layer owns leases/checkpoints/resume.
   */
  createTenantMoveRows(options?: {
    executor?: import('../core/interfaces.js').YdbExecutor;
    trx?: import('../core/interfaces.js').YdbExecutor;
    signal?: AbortSignal;
  }): import('../encryption/move/tenant-move.js').YdbTenantMoveRows {
    return this.persistence.createTenantMoveRows(options);
  }
}
