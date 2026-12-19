import 'reflect-metadata';
import { getEntityRuntime } from '../../src/entity/entity-runtime.js';
import {
  YdbBaseEntity,
  YdbColumn,
  YdbEncrypted,
  YdbEncryption,
  YdbEntity,
  YdbExtendedTenant,
  YdbExtendedTenantPK,
  YdbPrimaryColumn,
  YdbTenantEntity,
  YdbTenantKey,
} from '../../src/index.js';
import type { Uuid, YdbEncryptionRotationStrategies } from '../../src/index.js';
import { createOrmScope } from '../../src/core/orm-scope.js';
import { createEncryptionRuntime } from '../../src/encryption/runtime/encryption-runtime.js';
import { YdbTekStore } from '../../src/encryption/keys/tek-store.js';
import { YdbKeyService } from '../../src/encryption/keys/key-service.js';
import { YdbAuditStore } from '../../src/encryption/keys/audit-store.js';
import { YdbJobStore } from '../../src/encryption/jobs/job-store.js';
import { YdbJobRunner } from '../../src/encryption/jobs/job-runner.js';
import { YdbEnvelopeVerifier } from '../../src/encryption/jobs/verification.js';
import {
  YdbEncryptionManager,
  type YdbEncryptionManagerOptions,
  type YdbEncryptionSchemaInspector,
} from '../../src/encryption/runtime/ydb-encryption-manager.js';
import type { YdbKeyService as YdbKeyServiceContract } from '../../src/encryption/keys/key-service.js';
import type { ScriptedMockExecutor } from './ydb-mock.js';
import { stubEncryptionStack } from './envelope-providers.js';
import {
  encodeVerificationProgress,
  verificationCheckpointFingerprint,
} from '../../src/encryption/jobs/verification-state.js';
import {
  encodeEnvelope,
  encodeBase64,
} from '../../src/encryption/envelope/codec.js';

/** Deterministic clock of every store in the harness. */
export const NOW = new Date('2026-12-08T00:00:00.000Z');

/**
 * Stable fixtures of the manager suites. Table/keyspace names are unique so
 * they cannot collide with fixtures of other suites (schema sync is not used).
 */

@YdbExtendedTenant('mgr-org', { keysTable: 'mgr_org_tenant_keys' })
export class ManagerOrgTenant {
  @YdbExtendedTenantPK('Uuid')
  declare id: Uuid;
}

@YdbTenantEntity({ name: 'mgr-local', keysTable: 'mgr_local_tenant_keys' })
@YdbEntity('mgr_local_orgs')
export class ManagerLocalOrg extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;
}

@YdbEncryption({ mode: 'full' })
@YdbEntity('mgr_documents')
export class ManagerDocument extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbColumn('Uuid')
  @YdbTenantKey(() => ManagerOrgTenant, (tenant) => tenant.id)
  declare orgId: Uuid;

  @YdbEncrypted()
  declare secret: string;

  @YdbEncrypted({ lazy: true })
  declare lazySecret: string;
}

@YdbEncryption({ mode: 'per-entity' })
@YdbEntity('mgr_devices')
export class ManagerDevice extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbEncrypted()
  declare secret: string;
}

export const ORG_ID = '0b6c2b0e-6d1c-4f07-9b2f-2f4b7a1c3d55';
export const DOC_ID = '5e9d0693-5aa5-4c21-a511-b4de4cf20960';
export const ORG_PK = `["pk:v1",[["id","Uuid","${ORG_ID}"]]]`;
export const DOC_PK = `["pk:v1",[["id","Uuid","${DOC_ID}"]]]`;

/** Data provider of the harness stub stack. */
export const DATA_PROVIDER_ID = 'acme.data-mgr:v1';
/** Master provider of the harness stub stack. */
export const MEK_PROVIDER_ID = 'acme.mek-mgr:v1';

/** A structurally valid `full` envelope for `ManagerDocument.secret`. */
export function documentEnvelopeBytes(
  overrides: { tekVersion?: string } = {},
): Uint8Array {
  return encodeEnvelope({
    format: 'ydb-orm.envelope/v1',
    mode: 'full',
    tenant: { name: 'mgr-org', primaryKeyValue: ORG_PK },
    eek: {
      id: 'eek-1',
      version: '1',
      keyFormatId: 'ycforge.stub-raw-256:v1',
      wrappedKey: encodeBase64(new Uint8Array([1, 2, 3, 4])),
      wrapping: {
        kind: 'tek',
        reference: {
          providerId: DATA_PROVIDER_ID,
          tenantName: 'mgr-org',
          tenantPrimaryKeyValue: ORG_PK,
          tekId: 'tek-1',
          tekVersion: overrides.tekVersion ?? '1',
        },
      },
    },
    fields: {
      secret: {
        providerId: DATA_PROVIDER_ID,
        key: { kind: 'eek', eekId: 'eek-1', eekVersion: '1' },
      },
      lazySecret: {
        providerId: DATA_PROVIDER_ID,
        key: { kind: 'eek', eekId: 'eek-1', eekVersion: '1' },
      },
    },
  });
}

/** Raw row of `mgr_documents` with a valid envelope and ciphertext. */
export function documentRow(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: DOC_ID,
    orgId: ORG_ID,
    secret: new Uint8Array([9, 8, 7]),
    lazySecret: new Uint8Array([6, 5, 4]),
    _ydb_enc_scheme: 'full',
    _ydb_envelope: documentEnvelopeBytes(),
    ...overrides,
  };
}

/** A TEK family state row (`key_version = 0`). */
export function tekStateRow(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: ORG_ID,
    key_version: 0n,
    tek_id: 'tek-1',
    current_version: 2n,
    latest_version: 2n,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

/** A positive TEK version row of the same family. */
export function tekVersionRow(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: ORG_ID,
    key_version: 1n,
    tek_id: 'tek-1',
    status: 'enabled',
    mek_provider_id: MEK_PROVIDER_ID,
    mek_id: 'mek-1',
    mek_version: '1',
    data_provider_id: DATA_PROVIDER_ID,
    key_format_id: 'ycforge.stub-raw-256:v1',
    wrap_algorithm_id: 'stub.master',
    created_at: NOW,
    disabled_at: null,
    ...overrides,
  };
}

/** Silent heartbeat timers: tests never wait for a real interval. */
const silentTimers = {
  setInterval: () => 'handle',
  clearInterval: () => undefined,
};

/** Job/audit/keys SQL shapes shared by the manager suites. */
export const SELECT_JOB = /^SELECT `job_id`, `kind`, `state`,/;
export const STATE_SELECT = /^SELECT tek_id, current_version, latest_version/;
export const DEDUPE_SELECT =
  /^SELECT `job_id`, `kind`, .*WHERE dedupe_key = \$dedupe_key/;
export const INSERT_JOB = /^INSERT INTO `ydb_encryption_jobs`/;
export const INSERT_AUDIT = /^INSERT INTO `ydb_encryption_audit`/;
export const CLAIM_UPDATE =
  /^UPDATE `ydb_encryption_jobs` SET lease_owner = \$lease_owner, lease_expires_at/;
export const TERMINAL_UPDATE =
  /^UPDATE `ydb_encryption_jobs` SET lease_expires_at = \$lease_expires_at/;
export const FAIL_UPDATE =
  /^UPDATE `ydb_encryption_jobs` SET state = \$state, error_code = \$error_code/;
export const JOB_STATE_SCAN =
  /^SELECT `job_id`, `kind`, .* FROM `ydb_encryption_jobs` WHERE state = \$state ORDER BY/;
export const ACTIVE_TEK_JOB_SCAN =
  /^SELECT `job_id`, `kind`, .* FROM `ydb_encryption_jobs` WHERE kind = \$kind AND state = \$state AND keyspace = \$keyspace ORDER BY/;
export const BATCH_UPDATE =
  /^UPDATE `ydb_encryption_jobs` SET checkpoint = \$checkpoint, lease_expires_at/;
export const VERIFY_STATE_UPDATE =
  /^UPDATE `ydb_encryption_jobs` SET verification_state = \$verification_state/;
export const COMPLETE_UPDATE =
  /^UPDATE `ydb_encryption_jobs` SET (checkpoint = \$checkpoint, )?state = \$state, completed_at/;

/** A persisted job row as returned by the job table. */
export function jobRow(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    job_id: 'job-1',
    kind: 'rotateTek',
    state: 'pending',
    entity_name: null,
    table_name: null,
    keyspace: 'mgr-org',
    tenant_pk: ORG_PK,
    strategy: 'reencrypt-data',
    target_ref: '{"mode":"full"}',
    checkpoint: null,
    lease_owner: null,
    lease_expires_at: null,
    fencing_token: 0n,
    dedupe_key: null,
    error_code: null,
    error_message: null,
    created_at: NOW,
    updated_at: NOW,
    completed_at: null,
    manifest: null,
    verification_state: null,
    rows_processed: 0n,
    batches_processed: 0n,
    ...overrides,
  };
}

/** Persisted clean/complete verification state bound to a data checkpoint. */
export function verifiedState(
  input: {
    checkpoint?: string;
    checkedRows?: number;
    okRows?: number;
    coverageLimitations?: string[];
  } = {},
): string {
  return encodeVerificationProgress({
    ...(input.checkpoint !== undefined
      ? {
          checkpointFingerprint: verificationCheckpointFingerprint(
            input.checkpoint,
          ),
        }
      : {}),
    complete: true,
    clean: true,
    checkedRows: input.checkedRows ?? 0,
    okRows: input.okRows ?? input.checkedRows ?? 0,
    issues: [],
    coverageLimitations: input.coverageLimitations ?? [],
  });
}

/** Completion-transaction read of a running, verified job row. */
export function verifiedJobRow(
  input: {
    checkpoint?: string;
    fencingToken?: bigint;
    kind?: string;
  } = {},
): Record<string, unknown> {
  return jobRow({
    state: 'running',
    ...(input.kind !== undefined ? { kind: input.kind } : {}),
    ...(input.checkpoint !== undefined ? { checkpoint: input.checkpoint } : {}),
    ...(input.fencingToken !== undefined
      ? { fencing_token: input.fencingToken }
      : {}),
    lease_owner: 'worker-1',
    verification_state: verifiedState({
      ...(input.checkpoint !== undefined
        ? { checkpoint: input.checkpoint }
        : {}),
    }),
  });
}

export interface ManagerHarness {
  runtime: ReturnType<typeof createEncryptionRuntime>;
  /** Provider doubles of the runtime (deterministic, no cryptography). */
  stack: ReturnType<typeof stubEncryptionStack>;
  keyStore: YdbTekStore;
  keyService: YdbKeyServiceContract;
  jobStore: YdbJobStore;
  jobRunner: YdbJobRunner;
  verifier: YdbEnvelopeVerifier;
  manager: YdbEncryptionManager;
}

export function createManagerHarness(options: {
  db: ScriptedMockExecutor;
  entities?: readonly (typeof YdbBaseEntity)[];
  /** Optional table prefix of the harness ORM scope (#315). */
  prefix?: string;
  strategies?: YdbEncryptionRotationStrategies;
  keyService?: YdbKeyServiceContract;
  schemaInspector?: YdbEncryptionSchemaInspector;
  managerOptions?: YdbEncryptionManagerOptions;
  /** Additional registered master providers (old/new MEK rewrap tests). */
  additionalMasters?: readonly import('../../src/index.js').YdbMasterKeyProvider[];
}): ManagerHarness {
  const entities = options.entities ?? [ManagerDocument, ManagerLocalOrg];
  const scope = createOrmScope(
    `mgr-${Math.random().toString(36).slice(2, 10)}`,
    options.prefix !== undefined ? { prefix: options.prefix } : undefined,
  );
  const stack = stubEncryptionStack('mgr');
  const runtime = createEncryptionRuntime(scope, {
    mode: 'full',
    master: {
      readProviders: [stack.master, ...(options.additionalMasters ?? [])],
      writeProvider: stack.master,
    },
    data: {
      readProviders: [stack.data],
      writeProvider: stack.data,
    },
    blindIndex: {
      readProviders: [stack.blindIndex],
      writeProvider: stack.blindIndex,
    },
  });

  // Enrollment and effective config resolution read the attached runtime for
  // entities without an explicit @YdbEncryption decorator.
  for (const entity of entities) {
    getEntityRuntime(entity).encryption = {
      runtime,
      config: runtime.getEntityConfig(entity),
    };
  }

  let tekCounter = 0;
  const keyStore = new YdbTekStore({
    executor: options.db.executor,
    master: stack.master,
    data: stack.data,
    resolveDescriptor: (name) => runtime.getTenantDescriptor(name),
    auditTableName: runtime.auditTableName,
    keyCache: runtime.keyCache,
    now: () => NOW,
    generateId: () => `tek-${++tekCounter}`,
  });

  const keyService =
    options.keyService ??
    new YdbKeyService({
      scopeName: scope.name,
      store: keyStore,
      cache: runtime.keyCache,
      registry: runtime.registry,
    });

  const audit = new YdbAuditStore({
    executor: options.db.executor,
    tableName: runtime.auditTableName,
    now: () => NOW,
    generateId: () => 'audit-1',
  });
  let jobCounter = 0;
  const jobStore = new YdbJobStore({
    executor: options.db.executor,
    tableName: runtime.jobTableName,
    audit,
    now: () => NOW,
    generateId: () => `job-${++jobCounter}`,
  });
  const jobRunner = new YdbJobRunner({
    store: jobStore,
    timers: silentTimers,
    generateWorkerId: () => 'worker-1',
  });
  const verifier = new YdbEnvelopeVerifier({ executor: options.db.executor });

  const manager = new YdbEncryptionManager({
    executor: options.db.executor,
    runtime,
    entities,
    keyStore,
    keyService,
    jobStore,
    jobRunner,
    verifier,
    audit,
    ...(options.strategies !== undefined
      ? { strategies: options.strategies }
      : {}),
    ...(options.schemaInspector !== undefined
      ? { schemaInspector: options.schemaInspector }
      : {}),
    ...(options.managerOptions !== undefined
      ? { options: options.managerOptions }
      : {}),
  });

  return {
    runtime,
    stack,
    keyStore,
    keyService,
    jobStore,
    jobRunner,
    verifier,
    manager,
  };
}
