import { createHash } from 'node:crypto';
import { v4 as uuidv4 } from 'uuid';
import type { YdbExecutor, YdbQuery } from '../../core/interfaces.js';
import { mapToYdb } from '../../core/mapper.js';
import { quoteIdentifier } from '../../core/sql-utils.js';
import { YdbEncryptionError } from '../errors.js';
import { isKnownEncryptionErrorCode } from '../error-codes.js';
import {
  canonicalJson,
  parseCanonicalJson,
} from '../envelope/canonical-json.js';
import { DEFAULT_ENCRYPTION_AUDIT_TABLE } from '../config/ydb-encryption-options.js';

/**
 * Append-only audit writer (spec §9.5, contract E.3 / AD-14).
 *
 * The ORM has exactly one way to write the audit table: `append()`. There is
 * no update or delete path, so audit rows are immutable by construction.
 *
 * `details` is NOT caller-supplied JSON: every event is a member of a closed
 * union and its details object is built here from allowlisted, type-checked
 * fields only. Arbitrary extra keys are rejected, so a caller cannot smuggle
 * plaintext, key bytes or wrapped bytes into the audit trail.
 */

/** Fields shared by every audit event (all are public metadata). */
export interface YdbAuditEventBase {
  keyspace?: string;
  tenantPk?: string;
  tekId?: string;
  /** Positive Int64 version as a decimal string (never a lossy number). */
  tekVersion?: string;
  /** `cli:<command>` | `sdk:<method>` | `job:<jobId>`. */
  actor: string;
}

/**
 * Closed audit-event union. Extend it (with an explicit details builder) when
 * a new operation needs auditing — never add a free-form `details` field.
 */
export type YdbAuditEvent =
  | (YdbAuditEventBase & {
      operation: 'job.created';
      jobId: string;
      kind: string;
    })
  | (YdbAuditEventBase & {
      operation: 'job.completed';
      jobId: string;
      checkpoint?: string;
    })
  | (YdbAuditEventBase & {
      operation: 'job.failed';
      jobId: string;
      errorCode: string;
    })
  | (YdbAuditEventBase & {
      operation: 'job.leases-reset';
      resetJobs: number;
    });

export interface YdbAuditStoreDeps {
  /** Executor used for standalone appends; a caller transaction overrides it. */
  executor: YdbExecutor;
  /** Audit table name; default `ydb_encryption_audit`. */
  tableName?: string;
  now?: () => Date;
  generateId?: () => string;
}

const OPERATION_PATTERN = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/;
const JOB_KIND_PATTERN = /^[A-Za-z][A-Za-z0-9]{0,63}$/;
const INT64_MAX = 9223372036854775807n;

/** Bounded fingerprint of a completion checkpoint (never the full value). */
export function checkpointFingerprint(checkpoint: string): string {
  return createHash('sha256')
    .update(checkpoint, 'utf8')
    .digest('hex')
    .slice(0, 16);
}

const EVENT_KEYS: Record<YdbAuditEvent['operation'], readonly string[]> = {
  'job.created': [
    'operation',
    'jobId',
    'kind',
    'keyspace',
    'tenantPk',
    'tekId',
    'tekVersion',
    'actor',
  ],
  'job.completed': [
    'operation',
    'jobId',
    'checkpoint',
    'keyspace',
    'tenantPk',
    'tekId',
    'tekVersion',
    'actor',
  ],
  'job.failed': [
    'operation',
    'jobId',
    'errorCode',
    'keyspace',
    'tenantPk',
    'tekId',
    'tekVersion',
    'actor',
  ],
  'job.leases-reset': [
    'operation',
    'resetJobs',
    'keyspace',
    'tenantPk',
    'tekId',
    'tekVersion',
    'actor',
  ],
};

function fail(detail: string): never {
  throw new YdbEncryptionError('ENCRYPTION_JOB_STATE_INVALID', detail);
}

function requireString(
  value: unknown,
  what: string,
  maxLength: number,
): string {
  if (typeof value !== 'string' || value.length === 0) {
    fail(`audit ${what} must be a non-empty string`);
  }
  if (value.length > maxLength) {
    fail(`audit ${what} exceeds ${maxLength} characters`);
  }
  return value;
}

/**
 * Builds the canonical details object of one event from its allowlisted
 * fields. Only this function shapes `details`; there is no arbitrary JSON path.
 */
export function buildAuditDetails(event: YdbAuditEvent): string | null {
  switch (event.operation) {
    case 'job.created': {
      const kind = requireString(event.kind, 'kind', 64);
      if (!JOB_KIND_PATTERN.test(kind)) {
        return fail('audit kind is not a valid job kind');
      }
      return canonicalJson({ kind });
    }
    case 'job.completed':
      if (event.checkpoint === undefined) return null;
      // Bounded fingerprint only: a large checkpoint must never make the
      // completion transaction fail (and the full tuple is job-table state).
      return canonicalJson({
        checkpointFingerprint: checkpointFingerprint(
          requireCheckpoint(event.checkpoint),
        ),
      });
    case 'job.failed':
      return canonicalJson({
        errorCode: requireErrorCode(event.errorCode),
      });
    case 'job.leases-reset':
      if (!Number.isInteger(event.resetJobs) || event.resetJobs < 0) {
        fail('audit resetJobs must be a non-negative integer');
      }
      return canonicalJson({ resetJobs: event.resetJobs });
  }
}

function requireCheckpoint(checkpoint: string): string {
  let parsed: ReturnType<typeof parseCanonicalJson>;
  try {
    parsed = parseCanonicalJson(checkpoint);
  } catch {
    return fail('audit checkpoint must be canonical JSON');
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 2 ||
    parsed[0] !== 'pk:v1' ||
    !Array.isArray(parsed[1]) ||
    parsed[1].length === 0 ||
    canonicalJson(parsed) !== checkpoint
  ) {
    return fail('audit checkpoint must be a canonical pk:v1 tuple');
  }
  return checkpoint;
}

function requireErrorCode(code: string): string {
  if (!isKnownEncryptionErrorCode(code)) {
    return fail('audit errorCode must be a taxonomy error code');
  }
  return code;
}

function assertAllowedKeys(event: YdbAuditEvent): void {
  const allowed = new Set(EVENT_KEYS[event.operation]);
  for (const key of Object.keys(event)) {
    if (!allowed.has(key)) {
      fail(
        `audit event "${event.operation}" does not allow the "${key}" field`,
      );
    }
  }
}

export class YdbAuditStore {
  private readonly executor: YdbExecutor;
  private readonly tableName: string;
  private readonly now: () => Date;
  private readonly generateId: () => string;

  constructor(deps: YdbAuditStoreDeps) {
    this.executor = deps.executor;
    this.tableName = deps.tableName ?? DEFAULT_ENCRYPTION_AUDIT_TABLE;
    this.now = deps.now ?? (() => new Date());
    this.generateId = deps.generateId ?? (() => uuidv4());
  }

  /** Appends one immutable audit row; returns its id. */
  async append(
    event: YdbAuditEvent,
    options?: { trx?: YdbExecutor; signal?: AbortSignal },
  ): Promise<string> {
    if (
      typeof event.operation !== 'string' ||
      !OPERATION_PATTERN.test(event.operation) ||
      !(event.operation in EVENT_KEYS)
    ) {
      fail(
        `audit operation ${JSON.stringify((event as { operation?: unknown }).operation)} is not supported`,
      );
    }
    assertAllowedKeys(event);
    const actor = requireString(event.actor, 'actor', 256);
    const jobId = (event as { jobId?: unknown }).jobId;
    if (jobId !== undefined) {
      requireString(jobId, 'jobId', 128);
    }
    let tekVersion: string | null = null;
    if (event.tekVersion !== undefined) {
      if (
        typeof event.tekVersion !== 'string' ||
        !/^[1-9][0-9]*$/.test(event.tekVersion) ||
        BigInt(event.tekVersion) > INT64_MAX
      ) {
        fail('audit tekVersion must be a canonical positive Int64 string');
      }
      tekVersion = event.tekVersion;
    }
    const details = buildAuditDetails(event);
    const auditId = this.generateId();
    const at = this.now();

    const sql =
      `INSERT INTO ${quoteIdentifier(this.tableName)} ` +
      `(audit_id, operation, keyspace, tenant_pk, tek_id, tek_version, actor, at, details) ` +
      `VALUES ($audit_id, $operation, $keyspace, $tenant_pk, $tek_id, $tek_version, $actor, $at, $details)`;
    const executor = options?.trx ?? this.executor;
    const query: YdbQuery = executor([sql] as unknown as TemplateStringsArray);
    query.parameter('audit_id', mapToYdb('Utf8', auditId));
    query.parameter('operation', mapToYdb('Utf8', event.operation));
    query.parameter('keyspace', mapToYdb('Utf8', event.keyspace ?? null));
    query.parameter('tenant_pk', mapToYdb('Utf8', event.tenantPk ?? null));
    query.parameter('tek_id', mapToYdb('Utf8', event.tekId ?? null));
    query.parameter('tek_version', mapToYdb('Int64', tekVersion));
    query.parameter('actor', mapToYdb('Utf8', actor));
    query.parameter('at', mapToYdb('Timestamp', at));
    query.parameter('details', mapToYdb('Utf8', details));
    if (options?.signal) {
      if (options.signal.aborted) fail('audit append aborted by signal');
      query.signal(options.signal);
    }
    await query;
    return auditId;
  }
}
