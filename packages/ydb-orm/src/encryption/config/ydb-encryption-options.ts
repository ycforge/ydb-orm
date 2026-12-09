import type {
  YdbBlindIndexProvider,
  YdbEncryptionProvider,
} from '../ydb-encryption-provider.interface.js';
import type { YdbMasterKeyProvider } from '../providers/master-key-provider.interface.js';
import type { YdbDataCryptoProvider } from '../providers/data-crypto-provider.interface.js';
import type { YdbEnvelopeBlindIndexProvider } from '../providers/blind-index-provider.interface.js';

/**
 * Envelope key-hierarchy mode (spec §1).
 *
 * - `legacy` — the existing single-provider field encryption;
 * - `full` — MEK → TEK → EEK → Data;
 * - `per-tenant` — MEK → TEK → Data;
 * - `per-entity` — MEK → EEK → Data.
 */
export type YdbEncryptionMode = 'legacy' | 'full' | 'per-tenant' | 'per-entity';

/** EEK generation lifetime (spec §11.3). */
export type YdbEekLifetime = 'persistent' | 'per-write';

/** Default job table name (contract E.2). */
export const DEFAULT_ENCRYPTION_JOB_TABLE = 'ydb_encryption_jobs';

/** Default audit table name (contract E.3, AD-14). */
export const DEFAULT_ENCRYPTION_AUDIT_TABLE = 'ydb_encryption_audit';

/** Default TEK key-cache TTL in milliseconds (spec §14.1). */
export const DEFAULT_ENCRYPTION_KEY_CACHE_TTL_MS = 300_000;

/** Default TEK key-cache entry bound per ORM scope (spec §14.1). */
export const DEFAULT_ENCRYPTION_KEY_CACHE_MAX_ENTRIES = 1000;

/** Default job batch size in rows (spec §16.3). */
export const DEFAULT_ENCRYPTION_JOB_BATCH_SIZE = 100;

/** Default job lease duration in milliseconds (spec §16.2). */
export const DEFAULT_ENCRYPTION_JOB_LEASE_MS = 120_000;

/** Default job heartbeat interval in milliseconds (spec §16.2). */
export const DEFAULT_ENCRYPTION_JOB_HEARTBEAT_MS = 30_000;

/** Modes that use the new envelope scheme. */
export const ENVELOPE_MODES: readonly YdbEncryptionMode[] = [
  'full',
  'per-tenant',
  'per-entity',
];

/** True when the mode uses the new envelope scheme. */
export function isEnvelopeMode(mode: YdbEncryptionMode): boolean {
  return mode !== 'legacy';
}

/**
 * Connection-level envelope encryption configuration (contract A.2).
 *
 * Presence of this object requires an explicit `mode`; absence of the object
 * means `mode: 'legacy'` and the top-level legacy options apply unchanged.
 */
export interface YdbEncryptionOptions {
  /** Required whenever this object is present; absence of the object ⇒ 'legacy'. */
  mode: YdbEncryptionMode;

  master: {
    readProviders: readonly YdbMasterKeyProvider[];
    writeProvider: YdbMasterKeyProvider;
  };

  data: {
    readProviders: readonly YdbDataCryptoProvider[];
    writeProvider: YdbDataCryptoProvider;
  };

  blindIndex?: {
    readProviders: readonly YdbEnvelopeBlindIndexProvider[];
    writeProvider: YdbEnvelopeBlindIndexProvider;
  };

  legacy?: {
    /** Legacy field crypto provider; defaults to the top-level `encryptionProvider`. */
    encryptionProvider?: YdbEncryptionProvider;
    blindIndexProvider?: YdbBlindIndexProvider;
    /**
     * Default false. Gates BOTH legacy decryption of `NULL`-scheme rows in
     * enrolled entities AND dual legacy blind-index candidates in search.
     * `true` without a resolvable legacy encryption provider ⇒ bootstrap error
     * ENCRYPTION_LEGACY_PROVIDER_MISSING.
     */
    readFallback?: boolean;
  };

  /** Default 'persistent'. */
  eekLifetime?: YdbEekLifetime;

  keyCache?: {
    /** Default true. */
    enabled?: boolean;
    /** Default 300_000 ms. */
    ttlMs?: number;
    /** Default 1000 entries per ORM scope. */
    maxEntries?: number;
  };

  jobs?: {
    /** Default 100. Validated integer 1..10000 (the CLI --batch-size shares the bound). */
    batchSize?: number;
    /** Default 120_000 ms. */
    leaseMs?: number;
    /** Default 30_000 ms; must be < leaseMs. */
    heartbeatMs?: number;
    /** Default DEFAULT_ENCRYPTION_JOB_TABLE. */
    tableName?: string;
  };

  /** Sanitized audit table (AD-14). */
  audit?: {
    /** Default DEFAULT_ENCRYPTION_AUDIT_TABLE. */
    tableName?: string;
  };
}

/**
 * Per-entity override accepted by `@YdbEncryption` (contract A.3).
 *
 * Provider IDs only — never instances or secrets. Every field is optional: an
 * absent field inherits the connection configuration.
 */
export interface YdbEntityEncryptionOptions {
  mode?: YdbEncryptionMode;
  eekLifetime?: YdbEekLifetime;
  providers?: {
    master?: { read?: readonly string[]; write?: string };
    data?: { read?: readonly string[]; write?: string };
    blindIndex?: { read?: readonly string[]; write?: string };
  };
  legacy?: { readFallback?: boolean };
}
