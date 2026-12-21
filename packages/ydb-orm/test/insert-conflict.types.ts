import 'reflect-metadata';
import {
  YdbBaseEntity,
  YdbEntity,
  YdbColumn,
  YdbPrimaryColumn,
  YdbUpdateDateColumn,
  now,
  type InsertManyConflictOptions,
  type InsertManyConflictResult,
  type QueryOptions,
  type YdbExecutor,
  type YdbRepository,
  type YdbWriteInput,
} from '../src/index.js';

type Expect<T extends true> = T;
type Equal<A, B> =
  (<G>() => G extends A ? 1 : 2) extends <G>() => G extends B ? 1 : 2
    ? true
    : false;

@YdbEntity('types_conflict_items')
class TypesConflictItem extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: string;

  @YdbColumn('Utf8')
  declare name: string;

  @YdbUpdateDateColumn()
  @YdbColumn('Timestamp')
  declare updated_at: Date;
}

declare const repo: YdbRepository<TypesConflictItem>;
declare const instance: TypesConflictItem;
declare const trx: YdbExecutor;

async function compileChecks(): Promise<void> {
  const typedOptions = { trx, onConflict: 'fail' as const };
  const conflictOptions: InsertManyConflictOptions = typedOptions;
  const widened: QueryOptions = typedOptions;

  // insertMany keeps QueryOptions and returns instances even with the extra
  // runtime property present.
  const ordinaryActive: TypesConflictItem[] =
    await TypesConflictItem.insertMany([instance], widened);
  const ordinaryRepo: TypesConflictItem[] = await repo.insertMany(
    [instance],
    widened,
  );

  const conflictActive: InsertManyConflictResult =
    await TypesConflictItem.insertManyWithConflict([instance], typedOptions);
  const conflictRepo: InsertManyConflictResult =
    await repo.insertManyWithConflict([instance], typedOptions);

  const expressionInput: YdbWriteInput<TypesConflictItem> = Object.assign(
    new TypesConflictItem(),
    { updated_at: now() },
  );
  const expressionActive: InsertManyConflictResult =
    await TypesConflictItem.insertManyWithConflict(
      [expressionInput],
      typedOptions,
    );
  const expressionRepo: InsertManyConflictResult =
    await repo.insertManyWithConflict([expressionInput], typedOptions);

  // Result counts tuple type checks.
  const keys: ReadonlyArray<readonly unknown[]> = conflictActive.keys;
  const created: number = conflictActive.created;
  void keys;
  void created;

  type _1 = Expect<Equal<typeof ordinaryActive, TypesConflictItem[]>>;
  type _2 = Expect<Equal<typeof ordinaryRepo, TypesConflictItem[]>>;
  type _3 = Expect<Equal<typeof conflictActive, InsertManyConflictResult>>;
  type _4 = Expect<Equal<typeof conflictRepo, InsertManyConflictResult>>;
  type _5 = Expect<Equal<typeof expressionActive, InsertManyConflictResult>>;
  type _6 = Expect<Equal<typeof expressionRepo, InsertManyConflictResult>>;

  // @ts-expect-error widened QueryOptions lacks the required onConflict mode.
  await TypesConflictItem.insertManyWithConflict([instance], widened);
  // @ts-expect-error widened QueryOptions lacks the required onConflict mode.
  await repo.insertManyWithConflict([instance], widened);
  // @ts-expect-error missing onConflict is rejected.
  await TypesConflictItem.insertManyWithConflict([instance], { trx });
  // @ts-expect-error invalid onConflict literal is rejected.
  await repo.insertManyWithConflict([instance], { onConflict: 'bad' });

  void conflictOptions;
  void ordinaryActive;
  void ordinaryRepo;
  void conflictRepo;
  void expressionActive;
  void expressionRepo;
}

void compileChecks;
