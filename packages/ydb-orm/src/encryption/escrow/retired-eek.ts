import type {
  YdbMasterKeyReference,
  YdbTenantKeyReference,
} from '../envelope/references.js';
import type { YdbEnvelopeFieldKeyEek } from '../envelope/types.js';

/** Versioned retired-EEK export format (spec §17.1, contract A.16). */
export const RETIRED_EEK_FORMAT = 'ycforge.ydb-orm.retired-eek/v1';

/**
 * One retired EEK export record. Plaintext EEK material is never emitted: the
 * record carries only the wrapped bytes and the exact original parent (or the
 * archival recipient) reference.
 */
export interface YdbRetiredEekRecord {
  format: typeof RETIRED_EEK_FORMAT;
  /** Deterministic, consumer-deduplicable identifier (spec §17.1). */
  exportId: string;
  tenant?: { name: string; primaryKeyValue: string };
  entity: { entityName: string; tableName: string; primaryKeyValue: string };
  eek: { id: string; version: string; keyFormatId: string };
  /** Standard padded base64 of the retired EEK wrap bytes. */
  wrappedKey: string;
  wrapping:
    | { kind: 'tek'; reference: YdbTenantKeyReference; algorithmId?: string }
    | { kind: 'mek'; reference: YdbMasterKeyReference; algorithmId?: string }
    | {
        kind: 'recipient';
        reference: YdbMasterKeyReference;
        algorithmId?: string;
      };
  fields: Record<string, { providerId: string; key: YdbEnvelopeFieldKeyEek }>;
  /** ISO 8601 UTC timestamp. */
  exportedAt: string;
}

/**
 * Streaming retired-EEK sink. The job writes and flushes the sink BEFORE the
 * corresponding batch commits (at-least-once export); consumers deduplicate by
 * `exportId`.
 */
export interface YdbRetiredEekSink {
  write(record: YdbRetiredEekRecord): Promise<void>;
  flush(): Promise<void>;
  close(): Promise<void>;
}
