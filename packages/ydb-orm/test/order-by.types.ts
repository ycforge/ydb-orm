import 'reflect-metadata';
import {
  YdbBaseEntity,
  YdbEntity,
  YdbColumn,
  YdbPrimaryColumn,
  type FindOptions,
  type QueryOptions,
  type YdbRepository,
} from '../src/index.js';

type Expect<T extends true> = T;
type Equal<A, B> =
  (<G>() => G extends A ? 1 : 2) extends <G>() => G extends B ? 1 : 2
    ? true
    : false;

@YdbEntity('types_find_order')
class TypesFindOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: string;

  @YdbColumn('Utf8')
  declare status: string;
}

declare const repo: YdbRepository<TypesFindOrder>;
declare const instance: TypesFindOrder;

async function compileChecks(): Promise<void> {
  const findOptions: FindOptions = {
    orderBy: ['status', ['id', 'DESC']],
    limit: 10,
  };

  const activeAll: TypesFindOrder[] = await TypesFindOrder.findAll(
    {},
    findOptions,
  );
  const activeBy: TypesFindOrder[] = await TypesFindOrder.findBy(
    {},
    findOptions,
  );
  const repoAll: TypesFindOrder[] = await repo.findAll({}, findOptions);
  const repoBy: TypesFindOrder[] = await repo.findBy({}, findOptions);

  const writeOptions: QueryOptions = findOptions;
  const savedActive: TypesFindOrder = await TypesFindOrder.save(
    instance,
    writeOptions,
  );
  const savedRepo: TypesFindOrder = await repo.save(instance, writeOptions);
  const updatedActive: number = await TypesFindOrder.updateBy(
    { id: '1' },
    { status: 'x' },
    writeOptions,
  );
  const updatedRepo: number = await repo.updateBy(
    { id: '1' },
    { status: 'x' },
    writeOptions,
  );
  const batchActive: TypesFindOrder[] = await TypesFindOrder.insertMany(
    [instance],
    writeOptions,
  );
  const batchRepo: TypesFindOrder[] = await repo.insertMany(
    [instance],
    writeOptions,
  );

  type _1 = Expect<Equal<typeof activeAll, TypesFindOrder[]>>;
  type _2 = Expect<Equal<typeof activeBy, TypesFindOrder[]>>;
  type _3 = Expect<Equal<typeof repoAll, TypesFindOrder[]>>;
  type _4 = Expect<Equal<typeof repoBy, TypesFindOrder[]>>;
  type _5 = Expect<Equal<typeof savedActive, TypesFindOrder>>;
  type _6 = Expect<Equal<typeof savedRepo, TypesFindOrder>>;
  type _7 = Expect<Equal<typeof updatedActive, number>>;
  type _8 = Expect<Equal<typeof updatedRepo, number>>;
  type _9 = Expect<Equal<typeof batchActive, TypesFindOrder[]>>;
  type _10 = Expect<Equal<typeof batchRepo, TypesFindOrder[]>>;

  const plainQueryOptions: QueryOptions = {};
  // @ts-expect-error orderBy is exposed only by FindOptions, not QueryOptions.
  plainQueryOptions.orderBy = ['status'];

  void activeAll;
  void activeBy;
  void repoAll;
  void repoBy;
  void savedActive;
  void savedRepo;
  void updatedActive;
  void updatedRepo;
  void batchActive;
  void batchRepo;
}

void compileChecks;
