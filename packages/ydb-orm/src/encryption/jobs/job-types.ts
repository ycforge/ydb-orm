import type { YdbBaseEntity } from '../../entity/base-entity.js';
import type { YdbTenantDescriptorClass } from '../metadata/tenant-metadata.js';
import type { YdbRetiredEekSink } from '../escrow/retired-eek.js';

/** Operation kinds of the encryption job table (spec §9.4, contract A.14). */
export type YdbEncryptionJobKind =
  | 'createMissingTek'
  | 'rotateTek'
  | 'rewrapMek'
  | 'rotateEek'
  | 'moveTenant'
  | 'backfillLegacy';

/** States of the encryption job table (spec §9.4). */
export type YdbEncryptionJobState =
  'pending' | 'running' | 'completed' | 'failed';

/** TEK rotation strategies (spec §16.4). */
export type YdbTekRotationStrategy = 'rewrap-eek' | 'reencrypt-data';

/** Canonical tenant identity used by all manager/CLI inputs. */
export interface YdbTenantIdentity {
  name: string;
  primaryKeyValue: string;
}

/** Input shorthand: plain object of tenant PK values, canonicalized by the ORM. */
export type YdbTenantIdentityInput =
  YdbTenantIdentity | Record<string, unknown>;

/** Tenant keyspace reference: descriptor class, local entity or name. */
export type YdbTenantKeyspaceRef =
  YdbTenantDescriptorClass | typeof YdbBaseEntity | string;

/** Retired-EEK escrow options of rotation inputs (spec §17). */
export interface YdbEscrowOptions {
  /** Streaming retired-EEK sink (SDK) or file path (CLI --output). */
  sink?: YdbRetiredEekSink;
  outputPath?: string;
  /** Optional archival rewrap provider ID (registered master provider). */
  rewrapWith?: string;
}

export interface YdbCreateMissingTekInput {
  keyspace: YdbTenantKeyspaceRef;
  /** Default: discover local tenants from registered configured tables. */
  tenants?:
    readonly YdbTenantIdentityInput[] | AsyncIterable<YdbTenantIdentityInput>;
  /**
   * Stable application identity of a streamed tenant source. Required for a
   * streamed source; it is the dedupe identity of the job and must stay stable
   * across process restarts.
   */
  sourceId?: string;
  /**
   * Reattach a streamed source to an existing resumable job. Both the job id
   * and the exact source identity are required; the job must be pending,
   * running or failed.
   */
  reattach?: { jobId: string; sourceId: string };
  batchSize?: number;
  signal?: AbortSignal;
}

export interface YdbRotateTekInput {
  keyspace: YdbTenantKeyspaceRef;
  /** Exactly one tenant family per job. */
  tenant: YdbTenantIdentityInput;
  strategy: YdbTekRotationStrategy;
  batchSize?: number;
  escrow?: YdbEscrowOptions;
  signal?: AbortSignal;
}

export interface YdbRewrapMekInput {
  /** Optional filters; default: all keyspaces + all configured per-entity tables. */
  keyspaces?: readonly YdbTenantKeyspaceRef[];
  entities?: readonly (typeof YdbBaseEntity | string)[];
  /** Defaults to the registry master write provider. */
  targetMasterProviderId?: string;
  batchSize?: number;
  signal?: AbortSignal;
}

export interface YdbRotateEekInput {
  entity: typeof YdbBaseEntity | string;
  pk: Record<string, unknown> | string;
  escrow?: YdbEscrowOptions;
  signal?: AbortSignal;
}

export interface YdbMoveTenantInput {
  entity: typeof YdbBaseEntity | string;
  /** Exactly one of (from+to) or pairs. */
  from?: YdbTenantIdentityInput;
  to?: YdbTenantIdentityInput;
  pairs?:
    | readonly { from: YdbTenantIdentityInput; to: YdbTenantIdentityInput }[]
    | AsyncIterable<{
        from: YdbTenantIdentityInput;
        to: YdbTenantIdentityInput;
      }>;
  batchSize?: number;
  signal?: AbortSignal;
}

export interface YdbTekReferenceInput {
  keyspace: YdbTenantKeyspaceRef;
  tenant: YdbTenantIdentityInput;
  tekId: string;
  tekVersion: string;
}

export interface YdbDestroyTekInput extends YdbTekReferenceInput {
  force?: boolean;
}

export interface YdbDestroyTekResult {
  destroyed: true;
  referencesScanned: number;
  latestVersionPreserved: string;
  auditId: string;
}

export interface YdbResetJobLeasesInput {
  /** Explicit stopped-worker precondition (AD-7). Anything else is an error. */
  workersStopped: true;
}

export interface YdbResetJobLeasesResult {
  jobTable: string;
  resetJobs: number;
}

export interface YdbEncryptionInitOptions {
  dryRun?: boolean;
  signal?: AbortSignal;
}

export interface YdbEncryptionInitResult {
  createdTables: string[];
  createdColumns: { table: string; columns: string[] }[];
  verifiedTables: string[];
}

/**
 * Verification summary of a job's completion scan (spec §16.4 / contract A.15).
 * Declared next to the job types because `YdbEncryptionJobRunResult` carries it.
 */
export interface YdbEncryptionVerification {
  checkedRows: number;
  okRows: number;
  issues: { tableName: string; pk: string; code: string; detail?: string }[];
  /** Raw-SQL rows / unregistered tables disclaimers. */
  coverageLimitations: string[];
}

export interface YdbEncryptionJobRunResult {
  jobId: string;
  kind: YdbEncryptionJobKind;
  state: YdbEncryptionJobState;
  batchesProcessed: number;
  rowsProcessed: number;
  checkpoint?: string;
  error?: { code: string; message: string };
  verification?: YdbEncryptionVerification;
  /** Operator-facing warnings of the job (no key material). */
  warnings?: string[];
}

export interface YdbEncryptionJobHandle {
  readonly jobId: string;
  readonly kind: YdbEncryptionJobKind;
  run(options?: { signal?: AbortSignal }): Promise<YdbEncryptionJobRunResult>;
  status(): Promise<YdbEncryptionJobStatus>;
  result(): Promise<YdbEncryptionJobRunResult>;
}

export interface YdbEncryptionJobStatus {
  jobId: string;
  kind: YdbEncryptionJobKind;
  state: YdbEncryptionJobState;
  strategy?: string;
  keyspace?: string;
  tenantPk?: string;
  entityName?: string;
  tableName?: string;
  checkpoint?: string;
  leaseOwner?: string;
  leaseExpiresAt?: string;
  fencingToken?: number;
  errorCode?: string;
  errorMessage?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  /** Operator-facing warnings of the job (no key material). */
  warnings?: string[];
}
