import 'reflect-metadata';
import {
  YdbBaseEntity,
  YdbEntity,
  YdbColumn,
  YdbPrimaryColumn,
  YdbUpdateDateColumn,
  now,
  inc,
  interval,
  add,
  setNull,
  type YdbWriteInput,
  type YdbRepository,
} from '../src/index.js';
import type { Uuid, Utf8 } from '../src/index.js';

type Expect<T extends true> = T;
type Equal<A, B> =
  (<G>() => G extends A ? 1 : 2) extends <G>() => G extends B ? 1 : 2
    ? true
    : false;

@YdbEntity('types_jobs')
class TypesJob extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbColumn('Utf8')
  declare name: Utf8;

  @YdbColumn('Int64')
  declare attempts: number;

  @YdbUpdateDateColumn()
  @YdbColumn('Timestamp')
  declare updated_at: Date;

  describeSelf(): string {
    return this.name;
  }
}

declare const repo: YdbRepository<TypesJob>;
declare const instance: TypesJob;

async function compileChecks(): Promise<void> {
  const widened: YdbWriteInput<TypesJob> = Object.assign(new TypesJob(), {
    updated_at: now(),
    attempts: inc(1),
  });
  // Methods stay unchanged (not widened to expressions).
  const methodResult: string = widened.describeSelf();
  void methodResult;
  // Readonly/optional modifier preservation.
  const readonlyInput: YdbWriteInput<{ readonly id: string; note?: string }> = {
    id: now(),
  };
  const readonlyId: string | import('../src/index.js').YdbExpression =
    readonlyInput.id;
  void readonlyId;

  const savedActive: TypesJob = await TypesJob.save(widened);
  const savedRepo: TypesJob = await repo.save(widened);
  const ordinaryActive: TypesJob = await TypesJob.save(instance);
  const ordinaryRepo: TypesJob = await repo.save(instance);

  const batchActive: TypesJob[] = await TypesJob.insertMany([widened]);
  const batchRepo: TypesJob[] = await repo.insertMany([widened]);
  const ordinaryBatchActive: TypesJob[] = await TypesJob.insertMany([instance]);
  const ordinaryBatchRepo: TypesJob[] = await repo.insertMany([instance]);

  type _1 = Expect<Equal<typeof savedActive, TypesJob>>;
  type _2 = Expect<Equal<typeof savedRepo, TypesJob>>;
  type _3 = Expect<Equal<typeof ordinaryActive, TypesJob>>;
  type _4 = Expect<Equal<typeof ordinaryRepo, TypesJob>>;
  type _5 = Expect<Equal<typeof batchActive, TypesJob[]>>;
  type _6 = Expect<Equal<typeof batchRepo, TypesJob[]>>;
  type _7 = Expect<Equal<typeof ordinaryBatchActive, TypesJob[]>>;
  type _8 = Expect<Equal<typeof ordinaryBatchRepo, TypesJob[]>>;
  const expressions = [
    now(),
    interval('PT5M'),
    add(now(), interval('PT5M')),
    inc(1),
    setNull(),
  ];
  void expressions;
  void savedActive;
  void savedRepo;
  void ordinaryActive;
  void ordinaryRepo;
  void batchActive;
  void batchRepo;
  void ordinaryBatchActive;
  void ordinaryBatchRepo;
}

void compileChecks;
