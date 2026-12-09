import type { YdbBaseEntity } from '../../entity/base-entity.js';
import type { YdbEntityMetadata } from '../../metadata/entity-metadata.js';
import type { YdbExecutor } from '../../core/interfaces.js';
import type { YdbPrimitive } from '../../core/types.js';
import type { QueryOptions } from '../../core/query-options.js';
import type { YdbEncryptionProvider } from '../ydb-encryption-provider.interface.js';
import type { ResolvedEntityEncryptionConfig } from '../config/effective-config.js';
import type { YdbEnvelopeWriter } from '../write/envelope-persistence.js';
import type { YdbEnvelopeWritePlan } from '../write/envelope-persistence.js';
import type { YdbEnvelopeReader } from '../read/envelope-read.js';
import type { StoredEnvelopeState } from '../read/envelope-state.js';
import { ENVELOPE_COLUMN } from '../envelope/columns.js';
import { entityPkTuple } from '../envelope/identity.js';
import { canonicalStoredValue } from '../../core/canonical-value.js';
import {
  getPhysicalPrimaryKeys,
  getShadowJoinColumns,
} from '../../relations/relation-join-columns.js';
import { getYdbEnumMetadata } from '../../decorators/enum.decorator.js';
import { mapToYdb } from '../../core/mapper.js';
import { quoteIdentifier } from '../../core/sql-utils.js';
import { executeYdbQuery } from '../../core/execute-query.js';
import { setShadowValues } from '../../persistence/relation-shadow-store.js';
import { YdbEncryptionError } from '../errors.js';
import type { YdbMoveTenantInput } from '../jobs/job-types.js';
import {
  bindKeysetCursor,
  buildKeysetOrderBySql,
  buildKeysetWhereSql,
  decodeKeysetStoredValue,
  encodeKeysetCheckpoint,
  parseKeysetCheckpoint,
  resolveKeysetPageSize,
  type YdbKeysetColumn,
} from '../jobs/keyset.js';

/**
 * Bulk tenant-move row algorithm (spec §12.2, contract H.2).
 *
 * One row at a time, each in a `serializableReadWrite` transaction and
 * CAS-guarded on the old envelope exactly like the single-row move (H.1):
 * reload + decrypt under the old binding, resolve/create the target tenant TEK,
 * create a new EEK for `full`, re-encrypt every field, recompute every
 * tenant-domain blind index, atomically rewrite the tenant FK columns +
 * synthetic columns and retry on a concurrent write.
 *
 * Enumeration is a bounded full-PK keyset (no `OFFSET`), so a checkpoint is an
 * exact key comparison and resume never skips or repeats a row.
 *
 * The job/manager/CLI wiring is intentionally NOT here: WS4b3/WS5 construct a
 * `YdbTenantMoveRows` through `YdbRepository.createTenantMoveRows()` (see the
 * handoff in AGENTS/README of the workstream) and pass the job lease signal.
 */

/** Doom guard of a caller-owned transaction (commit fails after `doom`). */
export interface YdbCallerTransactionGuard {
  doom(error: unknown): void;
}

/** Canonical tenant identity used in checkpoints and results. */
export interface YdbTenantMoveIdentity {
  name: string;
  primaryKeyValue: string;
}

/** Progress of one source→target pair. */
export interface YdbTenantMoveCheckpoint {
  from: YdbTenantMoveIdentity;
  to: YdbTenantMoveIdentity;
  /** Canonical `pk:v1` of the last processed row; absent when the pair ends. */
  lastKey?: string;
  /** True when no further rows remain for this pair. */
  done: boolean;
}

export interface YdbTenantMovePairResult {
  from: YdbTenantMoveIdentity;
  to: YdbTenantMoveIdentity;
  moved: number;
  lastKey?: string;
  done: boolean;
}

export interface YdbTenantMoveRowsResult {
  moved: number;
  pairs: YdbTenantMovePairResult[];
}

/** Public run input: `YdbMoveTenantInput` minus the entity (bound at construction). */
export interface YdbTenantMoveRowsRequest {
  from?: YdbMoveTenantInput['from'];
  to?: YdbMoveTenantInput['to'];
  pairs?: YdbMoveTenantInput['pairs'];
  batchSize?: number;
  signal?: AbortSignal;
  /** Resume one pair after its last checkpointed key. */
  fromCheckpoint?: YdbTenantMoveCheckpoint;
  /**
   * Bound of pages processed for one pair (default: unbounded). The job
   * strategy uses `1` so every batch page commits with its own checkpoint.
   */
  maxPages?: number;
  /**
   * Called inside the page transaction after every row of the page was
   * rewritten and before it commits. Persist the checkpoint through the
   * supplied `trx` so data changes and the checkpoint commit together.
   */
  onCheckpoint?(
    checkpoint: YdbTenantMoveCheckpoint,
    context?: { trx?: YdbExecutor },
  ): void | Promise<void>;
}

export interface YdbTenantMoveRowDeps {
  entityClass: typeof YdbBaseEntity;
  meta: YdbEntityMetadata;
  config: ResolvedEntityEncryptionConfig;
  createWriter(executor: YdbExecutor): YdbEnvelopeWriter;
  createReader(executor: YdbExecutor): YdbEnvelopeReader;
  /** Legacy provider or undefined (a legacy row then fails closed). */
  legacyProvider(): YdbEncryptionProvider | undefined;
  /** Decrypts a legacy row in place, including lazy fields. */
  decryptLegacyRow(row: Record<string, unknown>): Promise<void>;
  /** Captures the stored envelope state of a raw row (persistence helper). */
  captureStoredState(
    row: Record<string, unknown>,
  ): StoredEnvelopeState | undefined;
  /** Loads one complete physical row by its resolved PK. */
  loadRow(
    db: YdbExecutor,
    pkFilter: Record<string, unknown>,
    options?: QueryOptions,
  ): Promise<Record<string, unknown> | null>;
  /** Executes the CAS-guarded tenant rewrite of one plan. */
  writePlan(args: {
    db: YdbExecutor;
    writer: YdbEnvelopeWriter;
    plan: YdbEnvelopeWritePlan;
    pkFilter: Record<string, unknown>;
    casOldEnvelope: Uint8Array | null;
    previousTenantPk: string | undefined;
    /** Full selected source row; required for a PK-resident rekey. */
    sourceRow: Record<string, unknown>;
    /** Doom guard registered before the first write of a caller transaction. */
    callerTxGuard?: YdbCallerTransactionGuard;
    options?: QueryOptions;
  }): Promise<void>;
  /** True for CAS/transient/TEK-claim failures that allow a fresh retry. */
  isRetryable(error: unknown): boolean;
  /** Registers a caller-owned transaction guard before any write. */
  createCallerTxGuard?(
    db: YdbExecutor,
    options?: QueryOptions,
  ): YdbCallerTransactionGuard | undefined;
  /** Invalidates cached row identities after the page commits. */
  evictRows?(
    entries: readonly {
      pkFilter: Record<string, unknown>;
      nextPkFilter?: Record<string, unknown>;
    }[],
    options?: QueryOptions,
  ): Promise<void>;
}

export interface YdbTenantMoveRowsDeps extends YdbTenantMoveRowDeps {
  executor: YdbExecutor;
  /** Explicit caller transaction; disables per-row transactions. */
  trx?: YdbExecutor;
  /** Physical PK columns in keyset order. */
  pkColumns: readonly YdbKeysetColumn[];
  /** Physical tenant FK columns in descriptor PK order. */
  tenantColumns: readonly YdbKeysetColumn[];
}

/** Attempts of one row move on a retryable conflict (matches single-row H.1). */
const TENANT_MOVE_ATTEMPTS = 3;

/** Validates the per-pair page bound (`maxPages`). */
function resolveMaxPages(value: number | undefined): number {
  if (value === undefined) return Number.POSITIVE_INFINITY;
  if (!Number.isInteger(value) || value < 1) {
    return invalid(
      `tenant move maxPages must be a positive integer (got ${JSON.stringify(value)})`,
    );
  }
  return value;
}

interface ResolvedIdentity {
  identity: YdbTenantMoveIdentity;
  /** Storage values in descriptor PK order. */
  stored: unknown[];
}

type MoveOutcome = 'moved' | 'missing' | 'skipped';

interface MoveResult {
  status: MoveOutcome;
  /** Destination key when a PK-resident tenant column was rewritten. */
  nextPkFilter?: Record<string, unknown>;
}

function invalid(detail: string, context?: Record<string, string>): never {
  throw new YdbEncryptionError(
    'ENCRYPTION_MODE_INVALID',
    detail,
    context ?? {},
  );
}

/**
 * Storage-to-entity conversion of one AAD column, matching hydration exactly:
 * enum ordinals become labels; `@YdbJson` Utf8 text is parsed; native
 * `Json`/`JsonDocument` values are already decoded and stay untouched.
 */
export function entityFacingAadValue(
  entityClass: typeof YdbBaseEntity,
  meta: YdbEntityMetadata,
  key: string,
  value: unknown,
): unknown {
  if (value === null || value === undefined) return value;
  const enumMeta = getYdbEnumMetadata(entityClass).find(
    (item) => item.propertyKey === key,
  );
  if (enumMeta?.storage === 'Int32') {
    const index = Number(value);
    if (
      Number.isInteger(index) &&
      index >= 0 &&
      index < enumMeta.values.length
    ) {
      return enumMeta.values[index];
    }
    return value;
  }
  const dbType = meta.schema[key];
  if (dbType === 'Json' || dbType === 'JsonDocument') return value;
  if (meta.jsonColumns.includes(key) && typeof value === 'string') {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      return value;
    }
  }
  return value;
}

/** Canonical `pk:v1` tuple of a raw row; storage values are used verbatim. */
function storagePkValue(
  entityClass: typeof YdbBaseEntity,
  meta: YdbEntityMetadata,
  row: Record<string, unknown>,
): string | undefined {
  const schema: Record<string, YdbPrimitive> = { ...meta.schema };
  for (const column of getShadowJoinColumns(entityClass)) {
    schema[column.databaseName] = column.type;
  }
  const fields = [...getPhysicalPrimaryKeys(meta)];
  if (
    fields.length === 0 ||
    fields.some((field) => row[field] === undefined || row[field] === null)
  ) {
    return undefined;
  }
  return JSON.stringify([
    'pk:v1',
    fields.map((field) => [
      field,
      schema[field],
      canonicalStoredValue(schema[field], row[field]),
    ]),
  ]);
}

export class YdbTenantMoveRows {
  private readonly deps: YdbTenantMoveRowsDeps;

  constructor(deps: YdbTenantMoveRowsDeps) {
    this.deps = deps;
  }

  /** Moves every matching row of the requested tenant pairs. */
  async run(input: YdbTenantMoveRowsRequest): Promise<YdbTenantMoveRowsResult> {
    const hasPair = input.from !== undefined || input.to !== undefined;
    if (hasPair && (input.from === undefined || input.to === undefined)) {
      return invalid(
        `tenant move on ${this.deps.entityClass.name} requires both "from" and "to"`,
        { entity: this.deps.entityClass.name },
      );
    }
    if (hasPair && input.pairs !== undefined) {
      return invalid(
        `tenant move on ${this.deps.entityClass.name} accepts either (from, to) or pairs, not both`,
        { entity: this.deps.entityClass.name },
      );
    }
    if (!hasPair && input.pairs === undefined) {
      return invalid(
        `tenant move on ${this.deps.entityClass.name} requires (from, to) or pairs`,
        { entity: this.deps.entityClass.name },
      );
    }

    const batchSize = resolveKeysetPageSize(input.batchSize);
    const result: YdbTenantMoveRowsResult = { moved: 0, pairs: [] };

    if (input.pairs !== undefined) {
      for await (const pair of input.pairs) {
        const pairResult = await this.runPair(
          pair.from,
          pair.to,
          batchSize,
          input,
        );
        result.moved += pairResult.moved;
        result.pairs.push(pairResult);
      }
      return result;
    }

    const pairResult = await this.runPair(
      input.from,
      input.to,
      batchSize,
      input,
    );
    result.moved += pairResult.moved;
    result.pairs.push(pairResult);
    return result;
  }

  private async runPair(
    fromInput: YdbMoveTenantInput['from'],
    toInput: YdbMoveTenantInput['to'],
    batchSize: number,
    request: YdbTenantMoveRowsRequest,
  ): Promise<YdbTenantMovePairResult> {
    const from = this.resolveIdentity(fromInput);
    const to = this.resolveIdentity(toInput);
    if (from.identity.name !== to.identity.name) {
      throw new YdbEncryptionError(
        'ENCRYPTION_TENANT_BINDING_MISMATCH',
        `tenant move on ${this.deps.entityClass.name} cannot cross keyspaces ` +
          `("${from.identity.name}" -> "${to.identity.name}")`,
        { entity: this.deps.entityClass.name },
      );
    }
    if (from.identity.primaryKeyValue === to.identity.primaryKeyValue) {
      throw new YdbEncryptionError(
        'ENCRYPTION_MODE_INVALID',
        `tenant move on ${this.deps.entityClass.name} requires different source and target tenants`,
        { entity: this.deps.entityClass.name },
      );
    }

    const resume = this.matchCheckpoint(request.fromCheckpoint, from, to);
    let cursor: unknown[] | undefined = resume?.lastKey
      ? this.decodeCheckpoint(resume.lastKey)
      : undefined;
    if (resume?.done === true) {
      const done: YdbTenantMoveCheckpoint = {
        from: from.identity,
        to: to.identity,
        done: true,
        ...(resume.lastKey !== undefined ? { lastKey: resume.lastKey } : {}),
      };
      await request.onCheckpoint?.(done);
      return {
        from: from.identity,
        to: to.identity,
        moved: 0,
        done: true,
        ...(resume.lastKey !== undefined ? { lastKey: resume.lastKey } : {}),
      };
    }

    let moved = 0;
    let pages = 0;
    const maxPages = resolveMaxPages(request.maxPages);
    for (;;) {
      request.signal?.throwIfAborted();
      const page = await this.runPage(cursor, from, to, batchSize, request);
      moved += page.moved;
      pages += 1;
      if (page.done) {
        return {
          from: from.identity,
          to: to.identity,
          moved,
          done: true,
          ...(page.lastKey !== undefined ? { lastKey: page.lastKey } : {}),
        };
      }
      cursor = page.cursor;
      if (pages >= maxPages) {
        return {
          from: from.identity,
          to: to.identity,
          moved,
          done: false,
          ...(page.lastKey !== undefined ? { lastKey: page.lastKey } : {}),
        };
      }
    }
  }

  /**
   * One keyset page, one transaction: the page is re-read from `cursor` inside
   * the transaction, every row is rewritten through the same executor, and the
   * checkpoint callback runs before commit. A retryable conflict or a failed
   * checkpoint rolls the whole page back and rereads it from scratch.
   */
  private async runPage(
    cursor: unknown[] | undefined,
    from: ResolvedIdentity,
    to: ResolvedIdentity,
    batchSize: number,
    request: YdbTenantMoveRowsRequest,
  ): Promise<{
    moved: number;
    done: boolean;
    cursor?: unknown[];
    lastKey?: string;
  }> {
    const signalOptions = request.signal
      ? { signal: request.signal }
      : undefined;
    const body = async (
      db: YdbExecutor,
      options: QueryOptions | undefined,
      callerGuard: YdbCallerTransactionGuard | undefined,
    ): Promise<{
      moved: number;
      done: boolean;
      cursor?: unknown[];
      lastKey?: string;
      entries: {
        pkFilter: Record<string, unknown>;
        nextPkFilter?: Record<string, unknown>;
      }[];
    }> => {
      const page = await this.readPage(db, from, cursor, batchSize, request);
      if (!page.length) {
        const lastKey =
          cursor !== undefined
            ? encodeKeysetCheckpoint(this.deps.pkColumns, cursor)
            : undefined;
        await request.onCheckpoint?.(
          {
            from: from.identity,
            to: to.identity,
            done: true,
            ...(lastKey !== undefined ? { lastKey } : {}),
          },
          { trx: db },
        );
        return {
          moved: 0,
          done: true,
          ...(lastKey ? { lastKey } : {}),
          entries: [],
        };
      }

      let moved = 0;
      const entries: {
        pkFilter: Record<string, unknown>;
        nextPkFilter?: Record<string, unknown>;
      }[] = [];
      for (const row of page) {
        request.signal?.throwIfAborted();
        const pkFilter = this.pkFilterOf(row);
        const outcome = await this.moveOnce(
          db,
          pkFilter,
          from,
          to,
          options,
          callerGuard,
        );
        if (outcome.status === 'moved') {
          moved += 1;
          entries.push({
            pkFilter,
            ...(outcome.nextPkFilter !== undefined
              ? { nextPkFilter: outcome.nextPkFilter }
              : {}),
          });
        }
      }

      const lastValues = this.deps.pkColumns.map(
        (column) => page[page.length - 1][column.column],
      );
      const done = page.length < batchSize;
      const lastKey = encodeKeysetCheckpoint(this.deps.pkColumns, lastValues);
      await request.onCheckpoint?.(
        {
          from: from.identity,
          to: to.identity,
          done,
          lastKey,
        },
        { trx: db },
      );
      return {
        moved,
        done,
        cursor: lastValues,
        lastKey,
        entries,
      };
    };

    if (this.deps.trx !== undefined) {
      const callerOptions = { ...(signalOptions ?? {}), trx: this.deps.trx };
      // The guard must exist before the page's first write (including pending
      // TEK creation); fail closed when the caller transaction has no hook.
      const callerGuard = this.deps.createCallerTxGuard?.(
        this.deps.trx,
        callerOptions,
      );
      let result: Awaited<ReturnType<typeof body>>;
      try {
        result = await body(this.deps.trx, callerOptions, callerGuard);
      } catch (error) {
        // Any page failure after a write (including a failed checkpoint) must
        // make the caller-owned transaction uncommittable.
        callerGuard?.doom(error);
        throw error;
      }
      await this.deps.evictRows?.(result.entries, callerOptions);
      return result;
    }

    let result: Awaited<ReturnType<typeof body>> | undefined;
    let completed = false;
    for (let attempt = 0; attempt < TENANT_MOVE_ATTEMPTS; attempt += 1) {
      try {
        result = await this.deps.executor
          .transaction({ isolation: 'serializableReadWrite' })
          .execute((trx) => body(trx, signalOptions, undefined));
        completed = true;
        break;
      } catch (error) {
        if (
          attempt + 1 < TENANT_MOVE_ATTEMPTS &&
          this.deps.isRetryable(error)
        ) {
          continue;
        }
        if (this.deps.isRetryable(error)) {
          throw new YdbEncryptionError(
            'ENCRYPTION_ROTATION_CONFLICT',
            `concurrent write conflict persisted for ${this.deps.entityClass.name} ` +
              `after ${TENANT_MOVE_ATTEMPTS} attempts`,
            { entity: this.deps.entityClass.name },
          );
        }
        throw error;
      }
    }
    if (!completed || !result) {
      throw new YdbEncryptionError(
        'ENCRYPTION_ROTATION_CONFLICT',
        `concurrent write conflict persisted for ${this.deps.entityClass.name} after ` +
          `${TENANT_MOVE_ATTEMPTS} attempts`,
        { entity: this.deps.entityClass.name },
      );
    }
    // Eviction runs after the retry boundary: a cache failure must not replay
    // an already committed page.
    await this.deps.evictRows?.(result.entries, signalOptions);
    return result;
  }

  private matchCheckpoint(
    checkpoint: YdbTenantMoveCheckpoint | undefined,
    from: ResolvedIdentity,
    to: ResolvedIdentity,
  ): YdbTenantMoveCheckpoint | undefined {
    if (!checkpoint) return undefined;
    if (
      checkpoint.from.primaryKeyValue !== from.identity.primaryKeyValue ||
      checkpoint.to.primaryKeyValue !== to.identity.primaryKeyValue
    ) {
      return undefined;
    }
    return checkpoint;
  }

  private decodeCheckpoint(checkpoint: string): unknown[] {
    return parseKeysetCheckpoint(
      checkpoint,
      this.deps.pkColumns.map((column) => ({
        column: column.column,
        type: column.type,
      })),
    );
  }

  private pkFilterOf(row: Record<string, unknown>): Record<string, unknown> {
    const filter: Record<string, unknown> = {};
    for (const column of this.deps.pkColumns) {
      filter[column.column] = row[column.column];
    }
    return filter;
  }

  /** One bounded keyset page of full PKs for the source tenant. */
  private async readPage(
    db: YdbExecutor,
    from: ResolvedIdentity,
    cursor: unknown[] | undefined,
    limit: number,
    request: YdbTenantMoveRowsRequest,
  ): Promise<Record<string, unknown>[]> {
    const tenantPredicate = this.deps.tenantColumns
      .map((column, index) => `${quoteIdentifier(column.column)} = $t${index}`)
      .join(' AND ');
    const successor =
      cursor !== undefined
        ? ` AND (${buildKeysetWhereSql(this.deps.pkColumns)})`
        : '';
    const projection = this.deps.pkColumns
      .map((column) => quoteIdentifier(column.column))
      .join(', ');
    const sql =
      `SELECT ${projection} FROM ${quoteIdentifier(this.deps.meta.tableName)} ` +
      `WHERE ${tenantPredicate}${successor} ` +
      `ORDER BY ${buildKeysetOrderBySql(this.deps.pkColumns)} LIMIT ${limit}`;
    const query = db([sql] as unknown as TemplateStringsArray);
    this.deps.tenantColumns.forEach((column, index) => {
      query.parameter(
        `t${index}`,
        mapToYdb(column.type, from.stored[index], column.column),
      );
    });
    if (cursor !== undefined) {
      bindKeysetCursor(query, this.deps.pkColumns, cursor);
    }
    const rows = await executeYdbQuery<Record<string, unknown>[][]>(
      query,
      request.signal ? { signal: request.signal } : undefined,
    );
    return rows[0] ?? [];
  }

  private async moveOnce(
    db: YdbExecutor,
    pkFilter: Record<string, unknown>,
    from: ResolvedIdentity,
    to: ResolvedIdentity,
    options: QueryOptions | undefined,
    callerGuard?: YdbCallerTransactionGuard,
  ): Promise<MoveResult> {
    // Forward the explicit caller-transaction marker so the rekey path can
    // register/consult the same doom guard even outside an ambient context.
    const writeOptions: QueryOptions | undefined =
      this.deps.trx !== undefined && db === this.deps.trx
        ? { ...(options ?? {}), trx: db }
        : options;
    const row = await this.deps.loadRow(db, pkFilter, writeOptions);
    if (!row) return { status: 'missing' };
    const current = rowTenantIdentity(this.deps, row);
    if (current === undefined) return { status: 'missing' };
    if (current === to.identity.primaryKeyValue) return { status: 'skipped' };
    if (current !== from.identity.primaryKeyValue) {
      return { status: 'skipped' };
    }

    const stored = this.deps.captureStoredState(row);
    if (stored === undefined || stored.scheme === null) {
      const legacy = this.deps.legacyProvider();
      if (!legacy) {
        throw new YdbEncryptionError(
          'ENCRYPTION_LEGACY_PROVIDER_MISSING',
          `tenant move of ${this.deps.entityClass.name} must convert a Legacy row ` +
            `but no legacy encryption provider is configured`,
          { entity: this.deps.entityClass.name },
        );
      }
      await this.deps.decryptLegacyRow(row);
    } else {
      const reader = this.deps.createReader(db);
      await reader.decryptRow(row, {
        includeLazy: true,
        ...(writeOptions?.signal ? { signal: writeOptions.signal } : {}),
      });
    }

    const fullPlaintext: Record<string, string | null> = {};
    for (const field of this.deps.meta.encryptedFields) {
      const value = row[field.propertyKey];
      fullPlaintext[field.propertyKey] =
        value === undefined || value === null ? null : (value as string);
    }

    const entityPkValue =
      storagePkValue(this.deps.entityClass, this.deps.meta, row) ??
      entityPkTuple(this.deps.entityClass, row);
    if (!entityPkValue) {
      throw new YdbEncryptionError(
        'ENCRYPTION_MODE_INVALID',
        `tenant move of ${this.deps.entityClass.name} requires the complete entity primary key`,
        { entity: this.deps.entityClass.name },
      );
    }

    const targetColumns = new Map<string, unknown>();
    const tenantSource: Record<string, unknown> = {};
    const nextPkFilter: Record<string, unknown> = { ...pkFilter };
    let rekeyed = false;
    this.deps.tenantColumns.forEach((column, index) => {
      targetColumns.set(column.column, to.stored[index]);
      // Declared scalar bindings read the plain property; shadow FKs read the
      // hidden store. Set both so either binding kind resolves the new tuple.
      tenantSource[column.column] = to.stored[index];
      if (this.deps.pkColumns.some((pk) => pk.column === column.column)) {
        nextPkFilter[column.column] = to.stored[index];
        rekeyed = true;
      }
    });
    setShadowValues(tenantSource, targetColumns);

    // A tenant FK may participate in the entity PK: authenticate and wrap the
    // rewritten row under the NEW complete key tuple.
    const newPkRow: Record<string, unknown> = { ...row };
    for (const [column, value] of targetColumns) {
      newPkRow[column] = value;
    }
    const effectivePkValue =
      storagePkValue(this.deps.entityClass, this.deps.meta, newPkRow) ??
      entityPkValue;

    // A tenant FK may also be a supplementary AAD field: authenticate the
    // rewritten row against the target FK, not the source row. Stored AAD
    // values (enum ordinals, JSON text) are converted to the entity-facing
    // form the writer's AAD builder expects.
    const aadSource: Record<string, unknown> = {};
    for (const field of this.deps.meta.aadFields) {
      if (row[field] !== undefined) {
        aadSource[field] = entityFacingAadValue(
          this.deps.entityClass,
          this.deps.meta,
          field,
          row[field],
        );
      }
    }
    for (const [column, value] of targetColumns) {
      if (this.deps.meta.aadFields.includes(column)) {
        aadSource[column] = entityFacingAadValue(
          this.deps.entityClass,
          this.deps.meta,
          column,
          value,
        );
      }
    }

    const writer = this.deps.createWriter(db);
    const plan = await writer.prepareUpdate(tenantSource, {
      entityPkValue: effectivePkValue,
      aadSource,
      tenantSource,
      ...(stored !== undefined ? { stored } : {}),
      fullPlaintext,
      ...(writeOptions?.signal ? { signal: writeOptions.signal } : {}),
    });
    try {
      if (writer.hasPendingKeyFamily(plan)) {
        await writer.insertPendingKeyFamily(plan, db);
      }
      const oldEnvelope =
        row[ENVELOPE_COLUMN] instanceof Uint8Array
          ? row[ENVELOPE_COLUMN]
          : null;
      await this.deps.writePlan({
        db,
        writer,
        plan,
        pkFilter,
        casOldEnvelope: oldEnvelope,
        previousTenantPk: stored?.tenantPkValue,
        sourceRow: row,
        ...(callerGuard !== undefined ? { callerTxGuard: callerGuard } : {}),
        ...(writeOptions !== undefined ? { options: writeOptions } : {}),
      });
      return {
        status: 'moved',
        ...(rekeyed ? { nextPkFilter } : {}),
      };
    } catch (error) {
      callerGuard?.doom(error);
      throw error;
    } finally {
      writer.release(plan);
    }
  }

  private resolveIdentity(input: YdbMoveTenantInput['from']): ResolvedIdentity {
    if (input === undefined) {
      return invalid(
        `tenant move on ${this.deps.entityClass.name} requires a tenant identity`,
        {
          entity: this.deps.entityClass.name,
        },
      );
    }
    const columns = this.tenantKeysetColumns();
    const primaryKeyValue = (input as { primaryKeyValue?: unknown })
      .primaryKeyValue;
    if (typeof primaryKeyValue === 'string') {
      const declaredName = (input as { name?: unknown }).name;
      const bindingName = this.bindingName();
      if (typeof declaredName === 'string' && declaredName !== bindingName) {
        return invalid(
          `tenant identity "${declaredName}" does not match binding "${bindingName}" ` +
            `on ${this.deps.entityClass.name}`,
          { entity: this.deps.entityClass.name },
        );
      }
      const stored = parseKeysetCheckpoint(primaryKeyValue, columns);
      return {
        identity: {
          name: bindingName,
          primaryKeyValue: encodeKeysetCheckpoint(columns, stored),
        },
        stored,
      };
    }
    const record = input as Record<string, unknown>;
    const stored = this.bindingColumns().map((column) => {
      const value = record[column.property];
      if (value === undefined || value === null) {
        return invalid(
          `tenant identity for ${this.deps.entityClass.name} is missing "${column.property}"`,
          { entity: this.deps.entityClass.name },
        );
      }
      return value;
    });
    return {
      identity: {
        name: this.bindingName(),
        primaryKeyValue: encodeKeysetCheckpoint(columns, stored),
      },
      stored,
    };
  }

  private bindingName(): string {
    const name = this.deps.config.tenantBinding?.descriptor.name;
    if (!name) {
      return invalid(
        `tenant move requires a tenant binding on ${this.deps.entityClass.name}`,
        { entity: this.deps.entityClass.name },
      );
    }
    return name;
  }

  private bindingColumns() {
    const binding = this.deps.config.tenantBinding;
    if (!binding) {
      return invalid(
        `tenant move requires a tenant binding on ${this.deps.entityClass.name}`,
        { entity: this.deps.entityClass.name },
      );
    }
    return binding.columns;
  }

  /** Descriptor columns as keyset columns (property name + declared type). */
  private tenantKeysetColumns(): YdbKeysetColumn[] {
    return this.bindingColumns().map((column) => ({
      column: column.property,
      type: column.type,
    }));
  }
}

/** Canonical tenant tuple of a raw row, or undefined when incomplete. */
function rowTenantIdentity(
  deps: YdbTenantMoveRowsDeps,
  row: Record<string, unknown>,
): string | undefined {
  const binding = deps.config.tenantBinding;
  if (!binding) return undefined;
  const stored: unknown[] = [];
  for (const column of binding.columns) {
    const value = row[column.column];
    if (value === undefined || value === null) return undefined;
    stored.push(value);
  }
  return JSON.stringify([
    'pk:v1',
    binding.columns.map((column, index) => [
      column.property,
      column.type,
      canonicalStored(column.type, stored[index]),
    ]),
  ]);
}

/** Canonical storage encoding of a tenant PK component. */
function canonicalStored(type: YdbPrimitive, value: unknown): string {
  return canonicalStoredValue(type, value);
}

/** Decodes a canonical stored value (exported for external resume tooling). */
export function decodeTenantMoveStoredValue(
  type: YdbPrimitive,
  value: string,
): unknown {
  return decodeKeysetStoredValue(type, value);
}
