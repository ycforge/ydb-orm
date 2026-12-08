import { v4 as uuidv4 } from 'uuid';
import type { YdbExecutor, YdbQuery } from '../../core/interfaces.js';
import { mapToYdb } from '../../core/mapper.js';
import { quoteIdentifier } from '../../core/sql-utils.js';
import { YdbEncryptionError } from '../errors.js';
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
 * `details` is canonical JSON of operational metadata (job id, strategy,
 * counts, transitions) and MUST NOT contain key bytes, wrapped key bytes or
 * plaintext field values — callers pass only public identifiers.
 */

/** One audit record before it gets an id and a timestamp. */
export interface YdbAuditAppendInput {
  /** `tek.create|tek.rotate|tek.disable|tek.enable|tek.destroy|mek.rewrap|eek.rotate|tenant.move|job.*`. */
  operation: string;
  keyspace?: string;
  tenantPk?: string;
  tekId?: string;
  /** Positive Int64 version as a decimal string (never a lossy number). */
  tekVersion?: string;
  /** `cli:<command>` | `sdk:<method>` | `job:<jobId>`. */
  actor: string;
  /** Canonical JSON details; an unknown shape is rejected, not stringified. */
  details?: string | Record<string, unknown>;
}

export interface YdbAuditStoreDeps {
  /** Executor used for standalone appends; a caller transaction overrides it. */
  executor: YdbExecutor;
  /** Audit table name; default `ydb_encryption_audit`. */
  tableName?: string;
  now?: () => Date;
  generateId?: () => string;
}

const OPERATION_PATTERN = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/;
const INT64_MAX = 9223372036854775807n;

function fail(detail: string): never {
  throw new YdbEncryptionError('ENCRYPTION_JOB_STATE_INVALID', detail);
}

/** Sanitizes `details` into canonical JSON (no plaintext, no key bytes). */
export function sanitizeAuditDetails(
  details: string | Record<string, unknown> | undefined,
): string | null {
  if (details === undefined) return null;
  if (typeof details === 'string') {
    let parsed: ReturnType<typeof parseCanonicalJson>;
    try {
      parsed = parseCanonicalJson(details);
    } catch {
      return fail('audit details must be canonical JSON');
    }
    return canonicalJson(parsed);
  }
  return canonicalJson(details as Parameters<typeof canonicalJson>[0]);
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
    input: YdbAuditAppendInput,
    options?: { trx?: YdbExecutor; signal?: AbortSignal },
  ): Promise<string> {
    if (
      typeof input.operation !== 'string' ||
      !OPERATION_PATTERN.test(input.operation)
    ) {
      fail(
        `audit operation ${JSON.stringify(input.operation)} is not a valid operation name`,
      );
    }
    if (typeof input.actor !== 'string' || input.actor.length === 0) {
      fail('audit actor must be a non-empty string');
    }
    let tekVersion: string | null = null;
    if (input.tekVersion !== undefined) {
      if (
        typeof input.tekVersion !== 'string' ||
        !/^[1-9][0-9]*$/.test(input.tekVersion) ||
        BigInt(input.tekVersion) > INT64_MAX
      ) {
        fail('audit tekVersion must be a canonical positive Int64 string');
      }
      tekVersion = input.tekVersion;
    }
    const details = sanitizeAuditDetails(input.details);
    const auditId = this.generateId();
    const at = this.now();

    const sql =
      `INSERT INTO ${quoteIdentifier(this.tableName)} ` +
      `(audit_id, operation, keyspace, tenant_pk, tek_id, tek_version, actor, at, details) ` +
      `VALUES ($audit_id, $operation, $keyspace, $tenant_pk, $tek_id, $tek_version, $actor, $at, $details)`;
    const executor = options?.trx ?? this.executor;
    const query: YdbQuery = executor([sql] as unknown as TemplateStringsArray);
    query.parameter('audit_id', mapToYdb('Utf8', auditId));
    query.parameter('operation', mapToYdb('Utf8', input.operation));
    query.parameter('keyspace', mapToYdb('Utf8', input.keyspace ?? null));
    query.parameter('tenant_pk', mapToYdb('Utf8', input.tenantPk ?? null));
    query.parameter('tek_id', mapToYdb('Utf8', input.tekId ?? null));
    query.parameter('tek_version', mapToYdb('Int64', tekVersion));
    query.parameter('actor', mapToYdb('Utf8', input.actor));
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
