import type { YdbExecutor } from '../../core/interfaces.js';
import type { YdbPrimitive } from '../../core/types.js';
import type { YdbBaseEntity } from '../../entity/base-entity.js';
import { getYdbEntityMetadata } from '../../metadata/entity-metadata.js';
import { resolveEntityTableMetadata } from '../../core/table-names.js';
import { getPhysicalDbSchema } from '../../persistence/physical-columns.js';
import { isEntityEnvelopeEnrolled } from '../../persistence/physical-columns.js';
import { getPhysicalPrimaryKeys } from '../../relations/relation-join-columns.js';
import { YdbEncryptionError, isYdbEncryptionError } from '../errors.js';
import {
  canonicalJson,
  parseCanonicalJson,
  type CanonicalJsonValue,
} from '../envelope/canonical-json.js';
import { decodeEnvelope } from '../envelope/codec.js';
import {
  ENVELOPE_COLUMN,
  ENVELOPE_SCHEME_COLUMN,
} from '../envelope/columns.js';
import type { YdbMasterKeyReference } from '../envelope/references.js';
import type { YdbTenantKeyReference } from '../envelope/references.js';
import type {
  YdbEnvelopeEek,
  YdbEnvelopeFieldEntry,
  YdbEnvelopeV1,
} from '../envelope/types.js';
import type { YdbEncryptionVerification } from './job-types.js';
import {
  bindKeysetCursor,
  buildKeysetPageSql,
  encodeKeysetCheckpoint,
  parseKeysetCheckpoint,
  resolveKeysetPageSize,
  type YdbKeysetColumn,
} from './keyset.js';

/**
 * Completion verification (spec §16.4 step 4, contract I.7).
 *
 * Bounded, resumable full-PK keyset scans of the registered entity tables:
 * SELECT PK + `_ydb_enc_scheme` + `_ydb_envelope` (+ tenant columns), decode
 * every envelope in-process with the WS2 codec and check field/EEK/TEK/MEK
 * references. There is no JSON-in-`Bytes` SQL: parsing happens only here, in
 * memory. Field ciphertext is never decrypted.
 *
 * The proof is deliberately scoped: rows written by raw SQL and tables that are
 * not registered through ORM metadata are outside it and are reported as
 * explicit coverage limitations.
 */

/** Issue codes emitted by the in-process envelope check. */
export const ENVELOPE_VERIFICATION_ISSUE_CODES = [
  'ENVELOPE_MISSING',
  'ENVELOPE_PARSE_FAILED',
  'SCHEME_MISMATCH',
  'MODE_MISMATCH',
  'TEK_REFERENCE_MISMATCH',
  'EEK_REFERENCE_MISMATCH',
  'MEK_REFERENCE_MISMATCH',
  'INVALID_KEY_REFERENCE',
  'FIELD_KEY_MISMATCH',
  'FIELD_NOT_DECLARED',
] as const;

export type YdbEnvelopeVerificationIssueCode =
  (typeof ENVELOPE_VERIFICATION_ISSUE_CODES)[number];

/** One verification issue: row identity + stable code, no secret material. */
export interface YdbEnvelopeVerificationIssue {
  tableName: string;
  pk: string;
  /** One of ENVELOPE_VERIFICATION_ISSUE_CODES; kept open for forward compat. */
  code: string;
  detail?: string;
}

/** Full MEK reference used by `rewrapMek` verification. */
export interface YdbEnvelopeMekExpectation {
  providerId: string;
  mekId: string;
  mekVersion: string;
}

/** Reference expectations derived from the job target (contract I.7). */
export interface YdbEnvelopeExpectation {
  /** Expected envelope mode of every row in the table. */
  mode?: 'full' | 'per-tenant' | 'per-entity';
  /** `rotateTek`: every envelope must reference exactly this TEK id/version. */
  tekId?: string;
  tekVersion?: string;
  /** `rotateTek`: every TEK version must be at least this one. */
  minTekVersion?: string;
  /** `rotateEek`: every envelope must reference exactly this EEK id/generation. */
  eekId?: string;
  eekVersion?: string;
  /** `rewrapMek`: compare the complete MEK reference (provider + id + version). */
  mek?: YdbEnvelopeMekExpectation;
  /** `rewrapMek` shorthand: provider-only comparison. */
  masterProviderId?: string;
  /** Rows without an envelope are issues (default true). */
  requireEnvelope?: boolean;
}

/** One registered table of the verification scan. */
export interface YdbEnvelopeVerificationTable {
  tableName: string;
  entityName?: string;
  /** Physical PK columns in physical order (keyset order). */
  primaryKey: readonly YdbKeysetColumn[];
  /** Declared encrypted properties (envelope field names). */
  encryptedFields?: readonly string[];
  /** Tenant binding columns; selected but not decrypted. */
  tenantColumns?: readonly YdbKeysetColumn[];
  expectation?: YdbEnvelopeExpectation;
}

/** Input of the in-process row check. */
export interface YdbEnvelopeRowCheckInput {
  tableName: string;
  /** Canonical `pk:v1` of the row. */
  pk: string;
  scheme: string | null;
  envelopeBytes: Uint8Array | null;
  expectation?: YdbEnvelopeExpectation;
  encryptedFields?: readonly string[];
}

export interface YdbEnvelopeRowCheck {
  issues: YdbEnvelopeVerificationIssue[];
  envelope?: YdbEnvelopeV1;
}

/** Result of one bounded keyset page of a table. */
export interface YdbEnvelopeScanPage {
  rows: Array<{
    pk: string;
    /** Typed cursor values of the row (for the next keyset predicate). */
    pkValues: unknown[];
    scheme: string | null;
    envelopeBytes: Uint8Array | null;
    tenantValues: Record<string, unknown>;
  }>;
  /** True when the table has no rows after this page. */
  done: boolean;
}

const MAX_VERIFICATION_ISSUES = 1000;
const MAX_ISSUE_DETAIL_LENGTH = 300;
const POSITIVE_VERSION = /^[1-9][0-9]*$/;

const BASE_COVERAGE_LIMITATIONS = [
  'Rows written or modified by raw SQL are outside this proof; verification covers only rows written through ORM metadata.',
  'Tables not registered in the encryption configuration are outside this proof.',
] as const;

function issue(
  tableName: string,
  pk: string,
  code: YdbEnvelopeVerificationIssueCode,
  detail?: string,
): YdbEnvelopeVerificationIssue {
  return {
    tableName,
    pk,
    code,
    ...(detail !== undefined ? { detail: sanitizeDetail(detail) } : {}),
  };
}

function sanitizeDetail(detail: string): string {
  const flattened = detail.replace(/\p{Cc}+/gu, ' ').trim();
  return flattened.length > MAX_ISSUE_DETAIL_LENGTH
    ? `${flattened.slice(0, MAX_ISSUE_DETAIL_LENGTH)}…`
    : flattened;
}

function checkTekReference(
  tableName: string,
  pk: string,
  reference: YdbTenantKeyReference,
  expectation: YdbEnvelopeExpectation | undefined,
): YdbEnvelopeVerificationIssue[] {
  const found: YdbEnvelopeVerificationIssue[] = [];
  if (!POSITIVE_VERSION.test(reference.tekVersion)) {
    found.push(
      issue(
        tableName,
        pk,
        'INVALID_KEY_REFERENCE',
        `TEK version "${reference.tekVersion}" is not a positive Int64`,
      ),
    );
    return found;
  }
  if (
    expectation?.tekId !== undefined &&
    reference.tekId !== expectation.tekId
  ) {
    found.push(
      issue(
        tableName,
        pk,
        'TEK_REFERENCE_MISMATCH',
        `TEK id "${reference.tekId}" does not match target "${expectation.tekId}"`,
      ),
    );
  }
  if (
    expectation?.tekVersion !== undefined &&
    reference.tekVersion !== expectation.tekVersion
  ) {
    found.push(
      issue(
        tableName,
        pk,
        'TEK_REFERENCE_MISMATCH',
        `TEK version "${reference.tekVersion}" does not match target "${expectation.tekVersion}"`,
      ),
    );
  }
  if (
    expectation?.minTekVersion !== undefined &&
    (!POSITIVE_VERSION.test(expectation.minTekVersion) ||
      BigInt(reference.tekVersion) < BigInt(expectation.minTekVersion))
  ) {
    found.push(
      issue(
        tableName,
        pk,
        'TEK_REFERENCE_MISMATCH',
        `TEK version "${reference.tekVersion}" is below the target "${expectation.minTekVersion}"`,
      ),
    );
  }
  return found;
}

/**
 * Pure envelope check of one row (no I/O). Legacy rows (`_ydb_enc_scheme IS
 * NULL` and no envelope) are valid unless the job requires migration.
 */
export function checkEnvelopeRow(
  input: YdbEnvelopeRowCheckInput,
): YdbEnvelopeRowCheck {
  const { tableName, pk } = input;
  const expectation = input.expectation;
  const requireEnvelope = expectation?.requireEnvelope !== false;
  const bytes =
    input.envelopeBytes === null || input.envelopeBytes.length === 0
      ? null
      : input.envelopeBytes;

  if (bytes === null) {
    if (input.scheme === null || input.scheme.length === 0) {
      if (!requireEnvelope) return { issues: [] };
      return {
        issues: [
          issue(
            tableName,
            pk,
            'ENVELOPE_MISSING',
            'legacy row without a row envelope',
          ),
        ],
      };
    }
    return {
      issues: [
        issue(
          tableName,
          pk,
          'ENVELOPE_MISSING',
          `_ydb_enc_scheme is "${input.scheme}" but _ydb_envelope is empty`,
        ),
      ],
    };
  }

  let envelope: YdbEnvelopeV1;
  try {
    envelope = decodeEnvelope(bytes);
  } catch (error) {
    const detail = isYdbEncryptionError(error)
      ? `${error.code}: ${error.message}`
      : error instanceof Error
        ? error.message
        : String(error);
    return {
      issues: [issue(tableName, pk, 'ENVELOPE_PARSE_FAILED', detail)],
    };
  }

  const issues: YdbEnvelopeVerificationIssue[] = [];

  if (input.scheme === null || input.scheme.length === 0) {
    issues.push(
      issue(
        tableName,
        pk,
        'SCHEME_MISMATCH',
        `envelope mode "${envelope.mode}" but _ydb_enc_scheme is NULL`,
      ),
    );
  } else if (input.scheme !== envelope.mode) {
    issues.push(
      issue(
        tableName,
        pk,
        'SCHEME_MISMATCH',
        `_ydb_enc_scheme "${input.scheme}" does not match envelope mode "${envelope.mode}"`,
      ),
    );
  }

  if (expectation?.mode !== undefined && envelope.mode !== expectation.mode) {
    issues.push(
      issue(
        tableName,
        pk,
        'MODE_MISMATCH',
        `envelope mode "${envelope.mode}" does not match target "${expectation.mode}"`,
      ),
    );
  }

  const checkReference = (reference: YdbTenantKeyReference): void => {
    issues.push(...checkTekReference(tableName, pk, reference, expectation));
  };

  if (envelope.mode === 'full') {
    const eek = envelope.eek;
    if (eek && eek.wrapping.kind === 'tek') {
      checkReference(eek.wrapping.reference);
    }
    issues.push(...checkEekTarget(tableName, pk, eek, expectation));
    for (const [field, entry] of Object.entries(envelope.fields)) {
      issues.push(...checkFieldEek(tableName, pk, field, entry, eek));
    }
  } else if (envelope.mode === 'per-tenant') {
    for (const [field, entry] of Object.entries(envelope.fields)) {
      if (entry.key.kind !== 'tek') {
        issues.push(
          issue(
            tableName,
            pk,
            'FIELD_KEY_MISMATCH',
            `field "${field}" is not TEK-bound in a per-tenant envelope`,
          ),
        );
        continue;
      }
      checkReference(entry.key.reference);
    }
  } else {
    const eek = envelope.eek;
    if (eek && eek.wrapping.kind === 'mek') {
      issues.push(
        ...checkMekReference(
          tableName,
          pk,
          eek.wrapping.reference,
          expectation,
        ),
      );
    }
    issues.push(...checkEekTarget(tableName, pk, eek, expectation));
    for (const [field, entry] of Object.entries(envelope.fields)) {
      issues.push(...checkFieldEek(tableName, pk, field, entry, eek));
    }
  }

  if (input.encryptedFields !== undefined) {
    const declared = new Set(input.encryptedFields);
    for (const field of Object.keys(envelope.fields)) {
      if (!declared.has(field)) {
        issues.push(
          issue(
            tableName,
            pk,
            'FIELD_NOT_DECLARED',
            `field "${field}" is not a declared encrypted property`,
          ),
        );
      }
    }
  }

  return { issues, envelope };
}

/** EEK target comparison: id and generation when the job specifies them. */
function checkEekTarget(
  tableName: string,
  pk: string,
  eek: YdbEnvelopeEek | undefined,
  expectation: YdbEnvelopeExpectation | undefined,
): YdbEnvelopeVerificationIssue[] {
  const found: YdbEnvelopeVerificationIssue[] = [];
  if (expectation?.eekId !== undefined && eek?.id !== expectation.eekId) {
    found.push(
      issue(
        tableName,
        pk,
        'EEK_REFERENCE_MISMATCH',
        `EEK id "${eek?.id ?? '(none)'}" does not match target "${expectation.eekId}"`,
      ),
    );
  }
  if (
    expectation?.eekVersion !== undefined &&
    eek?.version !== expectation.eekVersion
  ) {
    found.push(
      issue(
        tableName,
        pk,
        'EEK_REFERENCE_MISMATCH',
        `EEK version "${eek?.version ?? '(none)'}" does not match target "${expectation.eekVersion}"`,
      ),
    );
  }
  return found;
}

/** Every field key must name the row EEK **and** its generation. */
function checkFieldEek(
  tableName: string,
  pk: string,
  field: string,
  entry: YdbEnvelopeFieldEntry,
  eek: YdbEnvelopeEek | undefined,
): YdbEnvelopeVerificationIssue[] {
  if (entry.key.kind !== 'eek') {
    return [
      issue(
        tableName,
        pk,
        'FIELD_KEY_MISMATCH',
        `field "${field}" is not EEK-bound`,
      ),
    ];
  }
  if (entry.key.eekId !== eek?.id || entry.key.eekVersion !== eek?.version) {
    return [
      issue(
        tableName,
        pk,
        'FIELD_KEY_MISMATCH',
        `field "${field}" does not reference the row EEK generation`,
      ),
    ];
  }
  return [];
}

/**
 * MEK target comparison: the complete reference when the job carries one
 * (`rewrapMek`), otherwise the provider-only shorthand.
 */
function checkMekReference(
  tableName: string,
  pk: string,
  reference: YdbMasterKeyReference,
  expectation: YdbEnvelopeExpectation | undefined,
): YdbEnvelopeVerificationIssue[] {
  const found: YdbEnvelopeVerificationIssue[] = [];
  const target = expectation?.mek;
  if (target !== undefined) {
    for (const field of ['providerId', 'mekId', 'mekVersion'] as const) {
      if (reference[field] !== target[field]) {
        found.push(
          issue(
            tableName,
            pk,
            'MEK_REFERENCE_MISMATCH',
            `MEK ${field} "${reference[field]}" does not match target "${target[field]}"`,
          ),
        );
      }
    }
    return found;
  }
  if (
    expectation?.masterProviderId !== undefined &&
    reference.providerId !== expectation.masterProviderId
  ) {
    found.push(
      issue(
        tableName,
        pk,
        'MEK_REFERENCE_MISMATCH',
        `MEK provider "${reference.providerId}" does not match target "${expectation.masterProviderId}"`,
      ),
    );
  }
  return found;
}

function toBytes(value: unknown): Uint8Array | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value)) return new Uint8Array(value as number[]);
  return null;
}

/** One bounded keyset page of one table (read-only SELECT). */
export async function scanEnvelopePage(
  executor: YdbExecutor,
  input: {
    table: YdbEnvelopeVerificationTable;
    cursor?: readonly unknown[];
    limit: number;
    signal?: AbortSignal;
  },
): Promise<YdbEnvelopeScanPage> {
  const projection = [
    ENVELOPE_SCHEME_COLUMN,
    ENVELOPE_COLUMN,
    ...(input.table.tenantColumns ?? []).map((column) => column.column),
  ];
  const sql = buildKeysetPageSql({
    tableName: input.table.tableName,
    columns: input.table.primaryKey,
    projection,
    hasCursor: input.cursor !== undefined,
    limit: input.limit,
  });
  const query = executor([sql] as unknown as TemplateStringsArray);
  if (input.cursor !== undefined) {
    bindKeysetCursor(query, input.table.primaryKey, input.cursor);
  }
  if (input.signal) {
    if (input.signal.aborted) {
      throw new YdbEncryptionError(
        'ENCRYPTION_JOB_STATE_INVALID',
        'envelope verification aborted by signal',
      );
    }
    query.signal(input.signal);
  }
  const result = (await query) as unknown as Record<string, unknown>[][];
  const rows = result[0] ?? [];
  return {
    rows: rows.map((row) => {
      const pkValues = input.table.primaryKey.map(
        (column) => row[column.column],
      );
      return {
        pk: encodeKeysetCheckpoint(input.table.primaryKey, pkValues),
        pkValues,
        scheme:
          typeof row[ENVELOPE_SCHEME_COLUMN] === 'string'
            ? row[ENVELOPE_SCHEME_COLUMN]
            : null,
        envelopeBytes: toBytes(row[ENVELOPE_COLUMN]),
        tenantValues: Object.fromEntries(
          (input.table.tenantColumns ?? []).map((column) => [
            column.column,
            row[column.column],
          ]),
        ),
      };
    }),
    done: rows.length < input.limit,
  };
}

/** Resume pointer of a multi-table scan (`verify()` checkpoint). */
export interface YdbEnvelopeScanCheckpoint {
  /** Table to resume at. */
  nextTable: string;
  /** Canonical `pk:v1` of the last fully scanned row of `nextTable`. */
  pk?: string;
}

export interface YdbEnvelopeVerificationReport extends YdbEncryptionVerification {
  /** True when every registered table was scanned to the end. */
  complete: boolean;
  /** Resume pointer when `complete` is false. */
  checkpoint?: string;
}

export interface YdbEnvelopeVerifyInput {
  tables: readonly YdbEnvelopeVerificationTable[];
  /** Resume pointer from a previous call. */
  checkpoint?: string | YdbEnvelopeScanCheckpoint;
  /** Default 100, capped at 1000 rows per page. */
  batchSize?: number;
  /** Page budget of one call (default 10); keeps a call bounded. */
  maxBatches?: number;
  /** Tables known to exist but not registered through ORM metadata. */
  unregisteredTables?: readonly string[];
  /** Extra call-site disclaimers. */
  coverageLimitations?: readonly string[];
  signal?: AbortSignal;
}

function parseScanCheckpoint(
  checkpoint: string | YdbEnvelopeScanCheckpoint,
): YdbEnvelopeScanCheckpoint {
  if (typeof checkpoint !== 'string') return checkpoint;
  let parsed: CanonicalJsonValue;
  try {
    parsed = parseCanonicalJson(checkpoint);
  } catch {
    throw new YdbEncryptionError(
      'ENCRYPTION_JOB_STATE_INVALID',
      'verification checkpoint is not canonical JSON',
    );
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new YdbEncryptionError(
      'ENCRYPTION_JOB_STATE_INVALID',
      'verification checkpoint must be an object',
    );
  }
  const nextTable = parsed.nextTable;
  if (typeof nextTable !== 'string' || nextTable.length === 0) {
    throw new YdbEncryptionError(
      'ENCRYPTION_JOB_STATE_INVALID',
      'verification checkpoint is missing "nextTable"',
    );
  }
  const pk = parsed.pk;
  if (pk !== undefined && typeof pk !== 'string') {
    throw new YdbEncryptionError(
      'ENCRYPTION_JOB_STATE_INVALID',
      'verification checkpoint "pk" must be a string',
    );
  }
  return { nextTable, ...(pk !== undefined ? { pk } : {}) };
}

/**
 * Scans registered tables with a bounded page budget. Each call returns the
 * accumulated counters plus a resume pointer, so a caller can verify a large
 * database in several bounded steps without re-scanning finished tables.
 */
export class YdbEnvelopeVerifier {
  private readonly executor: YdbExecutor;

  constructor(deps: { executor: YdbExecutor }) {
    this.executor = deps.executor;
  }

  async verify(
    input: YdbEnvelopeVerifyInput,
  ): Promise<YdbEnvelopeVerificationReport> {
    const limit = resolveKeysetPageSize(input.batchSize);
    const maxBatches = input.maxBatches ?? 10;
    if (!Number.isInteger(maxBatches) || maxBatches < 1) {
      throw new YdbEncryptionError(
        'ENCRYPTION_JOB_STATE_INVALID',
        `maxBatches must be a positive integer (got ${JSON.stringify(input.maxBatches)})`,
      );
    }

    const coverageLimitations: string[] = [
      ...BASE_COVERAGE_LIMITATIONS,
      ...(input.unregisteredTables ?? []).map(
        (table) => `Unregistered table "${table}" is outside this proof.`,
      ),
      ...(input.coverageLimitations ?? []),
    ];

    const tables = input.tables;
    let checkedRows = 0;
    let okRows = 0;
    const issues: YdbEnvelopeVerificationIssue[] = [];
    let issuesTruncated = false;
    let pages = 0;
    let complete = false;
    let resume: YdbEnvelopeScanCheckpoint | undefined;

    let startIndex = 0;
    let cursor: unknown[] | undefined;
    if (input.checkpoint !== undefined) {
      const parsed = parseScanCheckpoint(input.checkpoint);
      startIndex = tables.findIndex(
        (table) => table.tableName === parsed.nextTable,
      );
      if (startIndex < 0) {
        throw new YdbEncryptionError(
          'ENCRYPTION_JOB_STATE_INVALID',
          `verification checkpoint references unknown table "${parsed.nextTable}"`,
        );
      }
      if (parsed.pk !== undefined) {
        cursor = parseKeysetCheckpoint(
          parsed.pk,
          tables[startIndex].primaryKey,
        );
      }
    }

    let index = startIndex;
    while (index < tables.length) {
      if (pages >= maxBatches) {
        resume = {
          nextTable: tables[index].tableName,
          ...(cursor !== undefined
            ? {
                pk: encodeKeysetCheckpoint(tables[index].primaryKey, cursor),
              }
            : {}),
        };
        break;
      }
      const table = tables[index];
      const page = await scanEnvelopePage(this.executor, {
        table,
        ...(cursor !== undefined ? { cursor } : {}),
        limit,
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      });
      pages += 1;
      for (const row of page.rows) {
        checkedRows += 1;
        const checked = checkEnvelopeRow({
          tableName: table.tableName,
          pk: row.pk,
          scheme: row.scheme,
          envelopeBytes: row.envelopeBytes,
          ...(table.expectation !== undefined
            ? { expectation: table.expectation }
            : {}),
          ...(table.encryptedFields !== undefined
            ? { encryptedFields: table.encryptedFields }
            : {}),
        });
        if (checked.issues.length === 0) {
          okRows += 1;
        } else {
          // Set the truncation flag whenever ANY issue is dropped, even when
          // this is the last row that produces issues.
          const room = MAX_VERIFICATION_ISSUES - issues.length;
          if (checked.issues.length > room) issuesTruncated = true;
          if (room > 0) {
            issues.push(...checked.issues.slice(0, room));
          }
        }
      }
      if (page.done || page.rows.length === 0) {
        index += 1;
        cursor = undefined;
        continue;
      }
      cursor = page.rows[page.rows.length - 1].pkValues;
    }
    if (index >= tables.length) complete = true;

    if (issuesTruncated) {
      coverageLimitations.push(
        `Verification stopped recording issues after ${MAX_VERIFICATION_ISSUES}; ` +
          `counters still reflect every scanned row.`,
      );
    }

    return {
      checkedRows,
      okRows,
      issues,
      coverageLimitations,
      complete,
      ...(resume !== undefined
        ? { checkpoint: canonicalJson(resume as unknown as CanonicalJsonValue) }
        : {}),
    };
  }
}

/**
 * Builds verification tables from entity metadata. Non-enrolled entities have
 * no envelope columns and are skipped with a coverage limitation instead of
 * silently counting as verified.
 */
export function describeEnvelopeVerificationTables(
  entities: readonly (typeof YdbBaseEntity)[],
  prefix?: string,
): {
  tables: YdbEnvelopeVerificationTable[];
  coverageLimitations: string[];
} {
  const tables: YdbEnvelopeVerificationTable[] = [];
  const coverageLimitations: string[] = [];
  for (const entity of entities) {
    const logicalMeta = getYdbEntityMetadata(entity);
    if (!logicalMeta) {
      coverageLimitations.push(
        `Class "${entity.name}" has no @YdbEntity metadata and is outside this proof.`,
      );
      continue;
    }
    const meta = resolveEntityTableMetadata(logicalMeta, prefix);
    if (!isEntityEnvelopeEnrolled(meta)) {
      coverageLimitations.push(
        `Entity "${entity.name}" is not enrolled for envelope encryption and is outside this proof.`,
      );
      continue;
    }
    const schema = getPhysicalDbSchema(meta);
    const primaryKey: YdbKeysetColumn[] = [];
    for (const property of getPhysicalPrimaryKeys(meta)) {
      const type = schema[property] as YdbPrimitive | undefined;
      if (type === undefined) {
        throw new YdbEncryptionError(
          'ENCRYPTION_MODE_INVALID',
          `entity "${entity.name}" primary key "${property}" has no physical column type`,
        );
      }
      primaryKey.push({ column: property, type });
    }
    tables.push({
      tableName: meta.tableName,
      entityName: entity.name,
      primaryKey,
      encryptedFields: meta.encryptedFields.map((field) => field.propertyKey),
    });
  }
  return { tables, coverageLimitations };
}
