import type { YdbBaseEntity } from '../../entity/base-entity.js';
import type { YdbPrimitive } from '../../core/types.js';
import type { YdbEncryptionContext } from '../ydb-encryption-provider.interface.js';
import type {
  EncryptedFieldMeta,
  YdbEntityMetadata,
} from '../../metadata/entity-metadata.js';
import type { ResolvedEntityEncryptionConfig } from '../config/effective-config.js';
import { YdbEncryptionError } from '../errors.js';
import {
  ENVELOPE_FORMAT,
  type YdbEnvelopeEek,
  type YdbEnvelopeFieldEntry,
  type YdbEnvelopeFieldKey,
  type YdbEnvelopeV1,
} from '../envelope/types.js';
import {
  ENVELOPE_COLUMN,
  ENVELOPE_SCHEME_COLUMN,
} from '../envelope/columns.js';
import { encodeEnvelope, encodeBase64 } from '../envelope/codec.js';
import { encodeFieldBinding } from '../envelope/binding.js';
import type { YdbTenantKeyReference } from '../envelope/references.js';
import { blindIndexColumnName } from '../../decorators/encryption.decorator.js';
import {
  readTenantBindingComponents,
  resolveTenantBinding,
} from '../metadata/tenant-binding.js';
import { canonicalPkTuple, fieldBindingKey } from '../envelope/identity.js';
import {
  encodeEntityDomainPreimage,
  encodeTenantDomainPreimage,
} from '../blind-index/domain.js';
import type {
  YdbKeyService,
  YdbPreparedWriteTek,
} from '../keys/key-service.js';
import type { PreparedTenantKeyFamily } from '../keys/tek-store.js';
import {
  setStoredEnvelopeState,
  type StoredEnvelopeState,
} from '../read/envelope-state.js';
import type { YdbDataKeyRef } from '../providers/data-crypto-provider.interface.js';
import type { YdbEncryptionMode } from '../config/ydb-encryption-options.js';

/** Immutable write plan; retries reuse the same ciphertext (contract G.1). */
export interface YdbEnvelopeWritePlan {
  entityPkValue: string;
  tenantPkValue?: string;
  scheme: 'full' | 'per-tenant' | 'per-entity';
  envelope: YdbEnvelopeV1;
  envelopeBytes: Uint8Array;
  /** Per encrypted property; `null` clears the column. */
  ciphertext: Record<string, Uint8Array | null>;
  /** Per `_bi` column; `null` clears it. */
  blindIndex: Record<string, string | null>;
  /** Descriptor PK properties of the row tenant (new tenant for a move). */
  tenantValues?: Record<string, unknown>;
  /** Physical tenant columns in descriptor PK order (written by a tenant move). */
  tenantColumns?: ReadonlyArray<{
    column: string;
    type: YdbPrimitive;
    value: unknown;
  }>;
}

/** Batch-scoped singleflight cache of resolved current TEKs. */
export type YdbTekLookupCache = Map<string, Promise<YdbPreparedWriteTek>>;

export interface YdbEnvelopeInsertOptions {
  /** Canonical complete entity PK (`pk:v1`) of the prepared row. */
  entityPkValue: string;
  /** Source used for AAD values (may differ from the SET snapshot). */
  aadSource?: Record<string, unknown>;
  /** Source that carries the tenant navigation/scalar values. */
  tenantSource?: Record<string, unknown>;
  /** Shared per-batch current-TEK lookup (insertMany singleflight). */
  tekCache?: YdbTekLookupCache;
  signal?: AbortSignal;
}

export interface YdbEnvelopeUpdateOptions {
  /** Canonical complete entity PK (`pk:v1`) of the prepared row. */
  entityPkValue: string;
  /** Source used for AAD values (may differ from the SET snapshot). */
  aadSource?: Record<string, unknown>;
  /** Source that carries the tenant navigation/scalar values. */
  tenantSource?: Record<string, unknown>;
  /** Envelope state of the current row (from hydration or a full reload). */
  stored?: StoredEnvelopeState;
  /** Encrypted fields whose instance value is still pending lazy ciphertext. */
  lazyPending?: ReadonlySet<string>;
  /**
   * Plaintext of every encrypted field after a full reload of the current row
   * (`null` = stored null). Presence marks a full-reload update.
   */
  fullPlaintext?: Record<string, string | null>;
  /** Shared per-batch current-TEK lookup (insertMany singleflight). */
  tekCache?: YdbTekLookupCache;
  signal?: AbortSignal;
}

export interface YdbEnvelopeWriterDeps {
  entityClass: typeof YdbBaseEntity;
  meta: YdbEntityMetadata;
  config: ResolvedEntityEncryptionConfig;
  keyService: YdbKeyService;
  /**
   * Existing `buildAad` over entity-facing values. `storage` selects the
   * storage-canonical reading used when re-encrypting a raw database row
   * during rotation (enums stay ordinal, native JSON stays decoded).
   */
  buildSupplementaryAad(
    source: Record<string, unknown>,
    field: EncryptedFieldMeta,
    storage?: boolean,
  ): string;
  /** AAD field map for the provider context (`storage` as above). */
  buildAadFields(
    source: Record<string, unknown>,
    storage?: boolean,
  ): Record<string, string>;
}

/** Tenant tuple of a rotation plan (no column writes are ever planned). */
export interface YdbEnvelopeRotationTenant {
  name: string;
  primaryKeyValue: string;
}

/**
 * One-row rotation request (spec §16.4 / §16.6, contract I.6).
 *
 * The caller supplies a raw database row plus its decrypted plaintext, so the
 * plan is assembled with the same binding/AAD rules as an ordinary write.
 */
export interface YdbEnvelopeRotationOptions {
  /** Canonical complete entity PK (`pk:v1`) of the row. */
  entityPkValue: string;
  strategy: 'rewrap-eek' | 'reencrypt-data';
  /** Raw storage row: AAD values are read storage-canonically. */
  source: Record<string, unknown>;
  /** Required for `full`/`per-tenant`. The tenant never changes on rotation. */
  tenant?: YdbEnvelopeRotationTenant;
  /** Stored envelope/scheme of the row; required (legacy rows are outside). */
  stored: StoredEnvelopeState;
  /** Plaintext of every encrypted field; required for `reencrypt-data`. */
  fullPlaintext?: Record<string, string | null>;
  /**
   * Pre-created EEK (`rotateEek`): its identity is already persisted in the
   * job target, so the retry of the same job reuses the exact generation.
   */
  eek?: { entry: YdbEnvelopeEek; material: Uint8Array };
  /**
   * Exact persisted TEK generation the plan must bind (job target). Rotation
   * never follows the current pointer: a switch after registration would bind
   * ciphertext to another generation than the job's verification target.
   */
  tek?: YdbTenantKeyReference;
  signal?: AbortSignal;
}

interface PendingKeyFamily {
  prepared: PreparedTenantKeyFamily;
}

interface ResolvedTenant {
  name: string;
  primaryKeyValue: string;
  values: Record<string, unknown>;
  columns: ReadonlyArray<{
    column: string;
    type: YdbPrimitive;
    value: unknown;
  }>;
}

interface ResolvedTek {
  reference: import('../envelope/references.js').YdbTenantKeyReference;
  material: Uint8Array;
  keyFormatId: string;
  pending?: PreparedTenantKeyFamily;
}

const planKeyFamilies = new WeakMap<object, PendingKeyFamily>();

function fail(
  code: YdbEncryptionError['code'],
  detail: string,
  context?: Record<string, string | number | boolean>,
): never {
  throw new YdbEncryptionError(code, detail, context);
}

function sameTenantReference(
  left: import('../envelope/references.js').YdbTenantKeyReference,
  right: import('../envelope/references.js').YdbTenantKeyReference,
): boolean {
  return (
    left.providerId === right.providerId &&
    left.tenantName === right.tenantName &&
    left.tenantPrimaryKeyValue === right.tenantPrimaryKeyValue &&
    left.tekId === right.tekId &&
    left.tekVersion === right.tekVersion
  );
}

function sameKeyReference(left: YdbDataKeyRef, right: YdbDataKeyRef): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === 'tek') {
    return (
      left.tek?.providerId === right.tek?.providerId &&
      left.tek?.tenantName === right.tek?.tenantName &&
      left.tek?.tenantPrimaryKeyValue === right.tek?.tenantPrimaryKeyValue &&
      left.tek?.tekId === right.tek?.tekId &&
      left.tek?.tekVersion === right.tek?.tekVersion
    );
  }
  return (
    left.eek?.providerId === right.eek?.providerId &&
    left.eek?.entityName === right.eek?.entityName &&
    left.eek?.tableName === right.eek?.tableName &&
    left.eek?.primaryKeyValue === right.eek?.primaryKeyValue &&
    left.eek?.eekId === right.eek?.eekId &&
    left.eek?.eekVersion === right.eek?.eekVersion
  );
}

function zeroize(material: Uint8Array | undefined): void {
  if (material === undefined) return;
  try {
    material.fill(0);
  } catch {
    // Best effort.
  }
}

/** Encrypted values are scalars; objects must never stringify to `[object Object]`. */
function plaintextOf(value: unknown, field: string, entity: string): string {
  switch (typeof value) {
    case 'string':
      return value;
    case 'number':
    case 'bigint':
    case 'boolean':
      return String(value);
    default:
      return fail(
        'ENCRYPTION_MODE_INVALID',
        `encrypted field "${field}" of ${entity} must be a string/number/boolean scalar`,
        { entity, field },
      );
  }
}

/**
 * Envelope write facade (contract G.1).
 *
 * Persistence only assembles SQL; all key resolution, binding construction and
 * field encryption live here. Insert and update share the same plan shape so a
 * query retry reuses identical ciphertext and key identities.
 */
export class YdbEnvelopeWriter {
  private readonly entityClass: typeof YdbBaseEntity;
  private readonly meta: YdbEntityMetadata;
  private readonly config: ResolvedEntityEncryptionConfig;
  private readonly keyService: YdbKeyService;
  private readonly buildSupplementaryAad: YdbEnvelopeWriterDeps['buildSupplementaryAad'];
  private readonly buildAadFields: YdbEnvelopeWriterDeps['buildAadFields'];

  constructor(deps: YdbEnvelopeWriterDeps) {
    this.entityClass = deps.entityClass;
    this.meta = deps.meta;
    this.config = deps.config;
    this.keyService = deps.keyService;
    this.buildSupplementaryAad = (source, field, storage) =>
      deps.buildSupplementaryAad(source, field, storage);
    this.buildAadFields = (source, storage) =>
      deps.buildAadFields(source, storage);
  }

  private mode(): 'full' | 'per-tenant' | 'per-entity' {
    const mode = this.config.mode;
    if (mode !== 'full' && mode !== 'per-tenant' && mode !== 'per-entity') {
      return fail(
        'ENCRYPTION_MODE_INVALID',
        `envelope write plan requested for non-envelope mode "${mode}" on ${this.entityClass.name}`,
        { entity: this.entityClass.name, mode },
      );
    }
    return mode;
  }

  private binding() {
    return this.config.tenantBinding ?? resolveTenantBinding(this.entityClass);
  }

  /** Resolves the tenant tuple from a prepared source (strict). */
  private readTenant(
    binding: NonNullable<ReturnType<YdbEnvelopeWriter['binding']>>,
    source: Record<string, unknown>,
    mode: YdbEncryptionMode,
  ): ResolvedTenant {
    const values = readTenantBindingComponents(this.entityClass, source);
    if (!values) {
      return fail(
        'ENCRYPTION_TENANT_REQUIRED',
        `mode "${mode}" on ${this.entityClass.name} requires a tenant binding`,
        { entity: this.entityClass.name },
      );
    }
    const primaryKeyValue = canonicalPkTuple(
      binding.columns.map((column) => ({
        property: column.property,
        type: column.type,
      })),
      values.stored,
    );
    const named: Record<string, unknown> = {};
    binding.columns.forEach((column, index) => {
      named[column.property] = values.values[index];
    });
    return {
      name: binding.descriptor.name,
      primaryKeyValue,
      values: named,
      columns: binding.columns.map((column, index) => ({
        column: column.column,
        type: column.type,
        value: values.stored[index],
      })),
    };
  }

  /**
   * Tenant resolution for an update: the prepared instance wins (so a tenant
   * change is detected), otherwise the captured stored tenant is reused. A
   * navigation-bound tenant FK is a shadow column and is not present on a
   * hydrated instance, so the stored tuple is the only source for a plain save.
   */
  private readTenantForUpdate(
    binding: NonNullable<ReturnType<YdbEnvelopeWriter['binding']>>,
    source: Record<string, unknown>,
    stored: StoredEnvelopeState | undefined,
    mode: YdbEncryptionMode,
  ): ResolvedTenant {
    try {
      return this.readTenant(binding, source, mode);
    } catch (error) {
      if (
        !(error instanceof YdbEncryptionError) ||
        error.code !== 'ENCRYPTION_TENANT_REQUIRED'
      ) {
        throw error;
      }
      const fallback = this.tenantFromStored(binding, stored);
      if (fallback !== undefined) return fallback;
      throw error;
    }
  }

  /** Rebuilds the row tenant tuple from the captured stored state. */
  private tenantFromStored(
    binding: NonNullable<ReturnType<YdbEnvelopeWriter['binding']>>,
    stored: StoredEnvelopeState | undefined,
  ): ResolvedTenant | undefined {
    if (!stored?.tenantPkValue || !stored.tenantValues) return undefined;
    const values: Record<string, unknown> = { ...stored.tenantValues };
    const columns: Array<{
      column: string;
      type: YdbPrimitive;
      value: unknown;
    }> = [];
    for (const column of binding.columns) {
      const value = values[column.property];
      if (value === undefined || value === null) return undefined;
      columns.push({ column: column.column, type: column.type, value });
    }
    return {
      name: binding.descriptor.name,
      primaryKeyValue: stored.tenantPkValue,
      values,
      columns,
    };
  }

  /**
   * True when an update cannot reuse the stored ciphertext/envelope in place
   * and must reload the complete row first (spec §11.4, contract H.1).
   *
   * Required for: a row without captured envelope state, a Legacy row on an
   * enrolled entity, a mode change, a tenant change, `per-write` EEK lifetime,
   * and a per-entity EEK whose field provider no longer matches the write
   * provider (the MEK wrap AAD embeds that provider).
   */
  requiresFullReload(
    stored: StoredEnvelopeState | undefined,
    instance: Record<string, unknown>,
  ): boolean {
    const mode = this.mode();
    if (!stored) return true;
    if (stored.scheme === null || stored.scheme === undefined) return true;
    if (!stored.envelope) return true;
    if (stored.scheme !== mode) return true;
    if (this.config.eekLifetime === 'per-write') return true;
    if (mode === 'per-entity') {
      const write = this.config.data?.write;
      if (!write) return true;
      if (
        Object.values(stored.envelope.fields).some(
          (entry) => entry.providerId !== write.providerId,
        )
      ) {
        return true;
      }
      if (Object.keys(stored.envelope.fields).length === 0) return true;
      return false;
    }
    const binding = this.binding();
    if (!binding) return false;
    if (stored.tenantPkValue === undefined) return true;
    let current: string | undefined;
    try {
      const values = readTenantBindingComponents(this.entityClass, instance);
      if (values) {
        current = canonicalPkTuple(
          binding.columns.map((column) => ({
            property: column.property,
            type: column.type,
          })),
          values.stored,
        );
      }
    } catch {
      current = undefined;
    }
    return current !== undefined && current !== stored.tenantPkValue;
  }

  /**
   * Resolves the current TEK through the optional batch cache. The returned
   * material is owned by the cache (caller zeroizes it via `releaseTekCache`)
   * or by `owned` for a single-shot plan (zeroized after preparation).
   */
  private async lookupTek(
    binding: NonNullable<ReturnType<YdbEnvelopeWriter['binding']>>,
    tenant: Pick<ResolvedTenant, 'name' | 'primaryKeyValue'>,
    options: { tekCache?: YdbTekLookupCache; signal?: AbortSignal },
    owned: Uint8Array[],
  ): Promise<ResolvedTek> {
    const descriptor = binding.descriptor;
    const identity = {
      name: tenant.name,
      primaryKeyValue: tenant.primaryKeyValue,
    };
    const signal = options.signal;
    let resolved: YdbPreparedWriteTek;
    if (options.tekCache) {
      const key = `${identity.name}\u0000${identity.primaryKeyValue}`;
      let pending = options.tekCache.get(key);
      if (!pending) {
        pending = this.keyService.prepareCurrentTekForWrite(
          descriptor,
          identity,
          signal ? { signal } : undefined,
        );
        options.tekCache.set(key, pending);
      }
      resolved = await pending;
    } else {
      resolved = await this.keyService.prepareCurrentTekForWrite(
        descriptor,
        identity,
        signal ? { signal } : undefined,
      );
      owned.push(resolved.material);
    }
    return {
      reference: resolved.reference,
      material: resolved.material,
      keyFormatId: resolved.row.keyFormatId,
      ...(resolved.pending !== undefined ? { pending: resolved.pending } : {}),
    };
  }

  async prepareInsert(
    instance: Record<string, unknown>,
    options: YdbEnvelopeInsertOptions,
  ): Promise<YdbEnvelopeWritePlan> {
    const owned: Uint8Array[] = [];
    try {
      return await this.buildInsertPlan(instance, options, owned);
    } finally {
      for (const material of owned) zeroize(material);
    }
  }

  private async buildInsertPlan(
    instance: Record<string, unknown>,
    options: YdbEnvelopeInsertOptions,
    owned: Uint8Array[],
  ): Promise<YdbEnvelopeWritePlan> {
    const mode = this.mode();
    if (!options.entityPkValue) {
      return fail(
        'ENCRYPTION_MODE_INVALID',
        `insert of ${this.entityClass.name} requires the complete entity primary key`,
        { entity: this.entityClass.name },
      );
    }

    const binding = this.binding();
    const tenantRequired = mode === 'full' || mode === 'per-tenant';
    if (tenantRequired && !binding) {
      return fail(
        'ENCRYPTION_TENANT_REQUIRED',
        `mode "${mode}" on ${this.entityClass.name} requires exactly one tenant binding`,
        { entity: this.entityClass.name, mode },
      );
    }
    const tenant =
      binding && mode !== 'per-entity'
        ? this.readTenant(binding, options.tenantSource ?? instance, mode)
        : undefined;

    const data = this.config.data?.write;
    if (!data) {
      return fail(
        'ENCRYPTION_MODE_INVALID',
        `mode "${mode}" on ${this.entityClass.name} requires a data write provider`,
        { entity: this.entityClass.name, mode },
      );
    }

    let tek: ResolvedTek | undefined;
    if (mode !== 'per-entity') {
      if (!tenant || !binding) {
        return fail(
          'ENCRYPTION_TENANT_REQUIRED',
          `mode "${mode}" on ${this.entityClass.name} requires a complete tenant tuple`,
          { entity: this.entityClass.name, mode },
        );
      }
      tek = await this.lookupTek(binding, tenant, options, owned);
    }

    let eek:
      Awaited<ReturnType<YdbKeyService['createEekForWrite']>> | undefined;
    if (mode === 'full' || mode === 'per-entity') {
      eek = await this.keyService.createEekForWrite({
        config: this.config,
        entityName: this.entityClass.name,
        tableName: this.meta.tableName,
        entityPk: options.entityPkValue,
        ...(tenant !== undefined
          ? {
              tenant: {
                name: tenant.name,
                primaryKeyValue: tenant.primaryKeyValue,
              },
            }
          : {}),
        ...(tek !== undefined
          ? {
              tek: {
                reference: tek.reference,
                material: tek.material,
                keyFormatId: tek.keyFormatId,
              },
            }
          : {}),
        eekLifetime: this.config.eekLifetime,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (tek && eek.keyFormatId !== tek.keyFormatId) {
        return fail(
          'ENCRYPTION_PROVIDER_INCOMPATIBLE',
          `data provider "${data.providerId}" cannot combine EEK format ` +
            `"${eek.keyFormatId}" with TEK format "${tek.keyFormatId}"`,
          { entity: this.entityClass.name },
        );
      }
      owned.push(eek.material);
    }

    const aadSource = options.aadSource ?? instance;
    const aadFields = this.buildAadFields(aadSource);
    const ciphertext: Record<string, Uint8Array | null> = {};
    const blindIndex: Record<string, string | null> = {};
    const fields: Record<string, YdbEnvelopeFieldEntry> = {};

    for (const ef of this.meta.encryptedFields) {
      const value = instance[ef.propertyKey];
      if (value === undefined) continue;
      if (value === null) {
        ciphertext[ef.propertyKey] = null;
        if (ef.blindIndex) {
          blindIndex[blindIndexColumnName(ef.propertyKey)] = null;
        }
        continue;
      }
      const plaintext = plaintextOf(
        value,
        ef.propertyKey,
        this.entityClass.name,
      );

      let material: Uint8Array;
      let keyRef: YdbDataKeyRef;
      let fieldKey: YdbEnvelopeFieldKey;
      if (eek) {
        material = eek.material;
        keyRef = { kind: 'eek', eek: eek.reference };
        fieldKey = {
          kind: 'eek',
          eekId: eek.reference.eekId,
          eekVersion: eek.reference.eekVersion,
        };
        if (eek.keyFormatId !== data.keyFormatId) {
          return fail(
            'ENCRYPTION_PROVIDER_INCOMPATIBLE',
            `data provider "${data.providerId}" cannot encrypt with EEK format ` +
              `"${eek.keyFormatId}"`,
            { entity: this.entityClass.name, field: ef.propertyKey },
          );
        }
      } else {
        if (!tek) {
          return fail(
            'ENCRYPTION_MODE_INVALID',
            `mode "${mode}" on ${this.entityClass.name} has no TEK for field "${ef.propertyKey}"`,
            { entity: this.entityClass.name, field: ef.propertyKey },
          );
        }
        if (tek.keyFormatId !== data.keyFormatId) {
          return fail(
            'ENCRYPTION_PROVIDER_INCOMPATIBLE',
            `data provider "${data.providerId}" (${data.keyFormatId}) cannot encrypt with ` +
              `TEK format "${tek.keyFormatId}"`,
            { entity: this.entityClass.name, field: ef.propertyKey },
          );
        }
        material = tek.material;
        keyRef = { kind: 'tek', tek: tek.reference };
        fieldKey = { kind: 'tek', reference: tek.reference };
      }

      const aad = encodeFieldBinding({
        format: ENVELOPE_FORMAT,
        mode,
        entityName: this.entityClass.name,
        tableName: this.meta.tableName,
        primaryKeyValue: options.entityPkValue,
        fieldName: ef.propertyKey,
        providerId: data.providerId,
        key: fieldBindingKey(fieldKey),
        ...(tenant !== undefined
          ? {
              tenant: {
                name: tenant.name,
                primaryKeyValue: tenant.primaryKeyValue,
              },
            }
          : {}),
        supplementaryAad: this.buildSupplementaryAad(aadSource, ef),
      });
      const context: YdbEncryptionContext = {
        entityName: this.entityClass.name,
        tableName: this.meta.tableName,
        fieldName: ef.propertyKey,
        primaryKeyValue: options.entityPkValue,
        aadFields,
      };
      const result = await data.encrypt({
        plaintext,
        keyMaterial: material,
        key: keyRef,
        aad,
        context,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      this.assertEncryptResult(result, data.providerId, keyRef, ef);
      ciphertext[ef.propertyKey] = result.ciphertext;
      fields[ef.propertyKey] = {
        providerId: data.providerId,
        ...(result.algorithmId !== undefined
          ? { algorithmId: result.algorithmId }
          : {}),
        key: fieldKey,
      };

      if (ef.blindIndex) {
        blindIndex[blindIndexColumnName(ef.propertyKey)] =
          await this.hashBlindIndex(
            ef,
            plaintext,
            tenant,
            options.entityPkValue,
          );
      }
    }

    const envelope: YdbEnvelopeV1 = {
      format: ENVELOPE_FORMAT,
      mode,
      ...(tenant !== undefined
        ? {
            tenant: {
              name: tenant.name,
              primaryKeyValue: tenant.primaryKeyValue,
            },
          }
        : {}),
      ...(eek !== undefined
        ? {
            eek: {
              id: eek.reference.eekId,
              version: eek.reference.eekVersion,
              keyFormatId: eek.keyFormatId,
              wrappedKey: encodeBase64(eek.wrappedKey),
              wrapping: eek.wrapping,
            },
          }
        : {}),
      fields,
    };
    const envelopeBytes = encodeEnvelope(envelope);

    const plan: YdbEnvelopeWritePlan = {
      entityPkValue: options.entityPkValue,
      ...(tenant !== undefined
        ? { tenantPkValue: tenant.primaryKeyValue }
        : {}),
      scheme: mode,
      envelope,
      envelopeBytes,
      ciphertext,
      blindIndex,
    };
    this.decoratePlan(plan, tenant, tek?.pending);
    return plan;
  }

  async prepareUpdate(
    instance: Record<string, unknown>,
    options: YdbEnvelopeUpdateOptions,
  ): Promise<YdbEnvelopeWritePlan> {
    const owned: Uint8Array[] = [];
    try {
      return await this.buildUpdatePlan(instance, options, owned);
    } finally {
      for (const material of owned) zeroize(material);
    }
  }

  private async buildUpdatePlan(
    instance: Record<string, unknown>,
    options: YdbEnvelopeUpdateOptions,
    owned: Uint8Array[],
  ): Promise<YdbEnvelopeWritePlan> {
    const mode = this.mode();
    if (!options.entityPkValue) {
      return fail(
        'ENCRYPTION_MODE_INVALID',
        `update of ${this.entityClass.name} requires the complete entity primary key`,
        { entity: this.entityClass.name },
      );
    }

    const binding = this.binding();
    const tenantRequired = mode === 'full' || mode === 'per-tenant';
    if (tenantRequired && !binding) {
      return fail(
        'ENCRYPTION_TENANT_REQUIRED',
        `mode "${mode}" on ${this.entityClass.name} requires exactly one tenant binding`,
        { entity: this.entityClass.name, mode },
      );
    }
    const stored = options.stored;
    const storedEnvelope =
      stored?.envelope !== null && stored?.envelope !== undefined
        ? stored.envelope
        : null;
    const storedScheme = stored?.scheme ?? null;
    const legacyRow = stored !== undefined && storedScheme === null;
    const modeChanged =
      storedScheme !== null &&
      storedScheme !== undefined &&
      storedScheme !== mode;
    const fullReload = options.fullPlaintext !== undefined;

    const tenantSource = options.tenantSource ?? instance;
    const tenant =
      binding && mode !== 'per-entity'
        ? this.readTenantForUpdate(binding, tenantSource, stored, mode)
        : undefined;

    const data = this.config.data?.write;
    if (!data) {
      return fail(
        'ENCRYPTION_MODE_INVALID',
        `mode "${mode}" on ${this.entityClass.name} requires a data write provider`,
        { entity: this.entityClass.name, mode },
      );
    }

    const tenantMoved =
      tenant !== undefined &&
      stored?.tenantPkValue !== undefined &&
      stored.tenantPkValue !== tenant.primaryKeyValue;
    const providerDrift =
      mode === 'per-entity' &&
      storedEnvelope !== null &&
      Object.values(storedEnvelope.fields).some(
        (entry) => entry.providerId !== data.providerId,
      );
    const storedFieldCount =
      storedEnvelope !== null ? Object.keys(storedEnvelope.fields).length : 0;
    const freshEek =
      mode === 'full' || mode === 'per-entity'
        ? legacyRow ||
          modeChanged ||
          tenantMoved ||
          providerDrift ||
          // A per-entity EEK with no fields has no recorded creating provider:
          // its wrap AAD cannot be rebuilt under a possibly different writer.
          (mode === 'per-entity' &&
            storedEnvelope !== null &&
            storedFieldCount === 0) ||
          this.config.eekLifetime === 'per-write' ||
          storedEnvelope?.eek === undefined
        : false;
    if (
      freshEek &&
      !fullReload &&
      storedEnvelope !== null &&
      Object.keys(storedEnvelope.fields).length > 0
    ) {
      return fail(
        'ENCRYPTION_MODE_INVALID',
        `update of ${this.entityClass.name} requires a full encrypted-row reload ` +
          `before creating a new EEK generation`,
        { entity: this.entityClass.name, mode },
      );
    }

    let tek: ResolvedTek | undefined;
    if (mode !== 'per-entity') {
      if (!tenant || !binding) {
        return fail(
          'ENCRYPTION_TENANT_REQUIRED',
          `mode "${mode}" on ${this.entityClass.name} requires a complete tenant tuple`,
          { entity: this.entityClass.name, mode },
        );
      }
      tek = await this.lookupTek(binding, tenant, options, owned);
    }

    const values = this.collectUpdateValues(instance, options, fullReload);

    let eekEntry: YdbEnvelopeEek | undefined;
    let eekMaterial: Uint8Array | undefined;
    if (mode === 'full' || mode === 'per-entity') {
      if (freshEek) {
        const created = await this.keyService.createEekForWrite({
          config: this.config,
          entityName: this.entityClass.name,
          tableName: this.meta.tableName,
          entityPk: options.entityPkValue,
          ...(tenant !== undefined
            ? {
                tenant: {
                  name: tenant.name,
                  primaryKeyValue: tenant.primaryKeyValue,
                },
              }
            : {}),
          ...(tek !== undefined
            ? {
                tek: {
                  reference: tek.reference,
                  material: tek.material,
                  keyFormatId: tek.keyFormatId,
                },
              }
            : {}),
          eekLifetime: this.config.eekLifetime,
          ...(options.signal ? { signal: options.signal } : {}),
        });
        owned.push(created.material);
        eekEntry = {
          id: created.reference.eekId,
          version: created.reference.eekVersion,
          keyFormatId: created.keyFormatId,
          wrappedKey: encodeBase64(created.wrappedKey),
          wrapping: created.wrapping,
        };
        eekMaterial = created.material;
        if (tek && created.keyFormatId !== tek.keyFormatId) {
          return fail(
            'ENCRYPTION_PROVIDER_INCOMPATIBLE',
            `data provider "${data.providerId}" cannot combine EEK format ` +
              `"${created.keyFormatId}" with TEK format "${tek.keyFormatId}"`,
            { entity: this.entityClass.name },
          );
        }
      } else {
        eekEntry = storedEnvelope?.eek;
        if (!eekEntry) {
          return fail(
            'ENCRYPTION_ENVELOPE_INVALID',
            `stored envelope of ${this.entityClass.name} has no EEK to reuse`,
            { entity: this.entityClass.name },
          );
        }
        if (mode === 'full') {
          if (eekEntry.wrapping.kind !== 'tek') {
            return fail(
              'ENCRYPTION_ENVELOPE_INVALID',
              `stored full-mode EEK of ${this.entityClass.name} is not wrapped by a TEK`,
              { entity: this.entityClass.name },
            );
          }
          if (!tek) {
            return fail(
              'ENCRYPTION_MODE_INVALID',
              `full-mode update of ${this.entityClass.name} has no current TEK`,
              { entity: this.entityClass.name },
            );
          }
          if (
            !sameTenantReference(eekEntry.wrapping.reference, tek.reference)
          ) {
            if (
              !tenant ||
              eekEntry.wrapping.reference.tenantPrimaryKeyValue !==
                tenant.primaryKeyValue
            ) {
              return fail(
                'ENCRYPTION_TENANT_BINDING_MISMATCH',
                `stored EEK parent TEK of ${this.entityClass.name} belongs to a different tenant`,
                { entity: this.entityClass.name },
              );
            }
            const rewrapped = await this.keyService.rewrapEekForWrite({
              eek: eekEntry,
              rowContext: {
                entityName: this.entityClass.name,
                tableName: this.meta.tableName,
                primaryKeyValue: options.entityPkValue,
                tenant: {
                  name: tenant.name,
                  primaryKeyValue: tenant.primaryKeyValue,
                },
              },
              tek: {
                reference: tek.reference,
                material: tek.material,
                keyFormatId: tek.keyFormatId,
              },
              tenant: {
                name: tenant.name,
                primaryKeyValue: tenant.primaryKeyValue,
              },
              ...(this.config.data?.read !== undefined
                ? { dataProviders: this.config.data.read }
                : {}),
              ...(options.signal ? { signal: options.signal } : {}),
            });
            eekEntry = {
              ...eekEntry,
              wrappedKey: encodeBase64(rewrapped.wrappedKey),
              wrapping: rewrapped.wrapping,
            };
          }
        } else if (eekEntry.wrapping.kind !== 'mek') {
          return fail(
            'ENCRYPTION_ENVELOPE_INVALID',
            `stored per-entity EEK of ${this.entityClass.name} is not wrapped by a MEK`,
            { entity: this.entityClass.name },
          );
        }
        if (eekEntry.keyFormatId !== data.keyFormatId) {
          return fail(
            'ENCRYPTION_PROVIDER_MIGRATION_INCOMPLETE',
            `stored EEK format "${eekEntry.keyFormatId}" of ${this.entityClass.name} ` +
              `is not compatible with the write data provider "${data.providerId}" ` +
              `(${data.keyFormatId}); rotate the EEK before migrating providers`,
            { entity: this.entityClass.name },
          );
        }
        if (values.length > 0) {
          eekMaterial = await this.keyService.unwrapEek(
            eekEntry,
            {
              entityName: this.entityClass.name,
              tableName: this.meta.tableName,
              primaryKeyValue: options.entityPkValue,
              ...(tenant !== undefined
                ? {
                    tenant: {
                      name: tenant.name,
                      primaryKeyValue: tenant.primaryKeyValue,
                    },
                  }
                : {}),
              ...(mode === 'per-entity'
                ? { dataProviderId: data.providerId }
                : {}),
            },
            {
              ...(options.signal ? { signal: options.signal } : {}),
              ...(this.config.data?.read !== undefined
                ? { dataProviders: this.config.data.read }
                : {}),
              ...(this.config.master?.read !== undefined
                ? { masterProviders: this.config.master.read }
                : {}),
            },
          );
          owned.push(eekMaterial);
        }
      }
    }

    if (tek && tek.keyFormatId !== data.keyFormatId) {
      return fail(
        'ENCRYPTION_PROVIDER_INCOMPATIBLE',
        `data provider "${data.providerId}" (${data.keyFormatId}) cannot encrypt with ` +
          `TEK format "${tek.keyFormatId}"`,
        { entity: this.entityClass.name },
      );
    }

    const aadSource = options.aadSource ?? instance;
    const aadFields = this.buildAadFields(aadSource);
    const ciphertext: Record<string, Uint8Array | null> = {};
    const blindIndex: Record<string, string | null> = {};
    const fields: Record<string, YdbEnvelopeFieldEntry> = fullReload
      ? {}
      : { ...(storedEnvelope?.fields ?? {}) };

    for (const { ef, value } of values) {
      if (value === null) {
        ciphertext[ef.propertyKey] = null;
        delete fields[ef.propertyKey];
        if (ef.blindIndex) {
          blindIndex[blindIndexColumnName(ef.propertyKey)] = null;
        }
        continue;
      }

      let material: Uint8Array;
      let keyRef: YdbDataKeyRef;
      let fieldKey: YdbEnvelopeFieldKey;
      if (mode === 'per-tenant') {
        if (!tek) {
          return fail(
            'ENCRYPTION_MODE_INVALID',
            `per-tenant update of ${this.entityClass.name} has no current TEK`,
            { entity: this.entityClass.name, field: ef.propertyKey },
          );
        }
        material = tek.material;
        keyRef = { kind: 'tek', tek: tek.reference };
        fieldKey = { kind: 'tek', reference: tek.reference };
      } else {
        if (!eekEntry || !eekMaterial) {
          return fail(
            'ENCRYPTION_MODE_INVALID',
            `mode "${mode}" on ${this.entityClass.name} has no EEK material for field ` +
              `"${ef.propertyKey}"`,
            { entity: this.entityClass.name, field: ef.propertyKey },
          );
        }
        material = eekMaterial;
        keyRef = {
          kind: 'eek',
          eek: {
            providerId: data.providerId,
            entityName: this.entityClass.name,
            tableName: this.meta.tableName,
            primaryKeyValue: options.entityPkValue,
            eekId: eekEntry.id,
            eekVersion: eekEntry.version,
          },
        };
        fieldKey = {
          kind: 'eek',
          eekId: eekEntry.id,
          eekVersion: eekEntry.version,
        };
      }

      const aad = encodeFieldBinding({
        format: ENVELOPE_FORMAT,
        mode,
        entityName: this.entityClass.name,
        tableName: this.meta.tableName,
        primaryKeyValue: options.entityPkValue,
        fieldName: ef.propertyKey,
        providerId: data.providerId,
        key: fieldBindingKey(fieldKey),
        ...(tenant !== undefined
          ? {
              tenant: {
                name: tenant.name,
                primaryKeyValue: tenant.primaryKeyValue,
              },
            }
          : {}),
        supplementaryAad: this.buildSupplementaryAad(aadSource, ef),
      });
      const context: YdbEncryptionContext = {
        entityName: this.entityClass.name,
        tableName: this.meta.tableName,
        fieldName: ef.propertyKey,
        primaryKeyValue: options.entityPkValue,
        aadFields,
      };
      const result = await data.encrypt({
        plaintext: value,
        keyMaterial: material,
        key: keyRef,
        aad,
        context,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      this.assertEncryptResult(result, data.providerId, keyRef, ef);
      ciphertext[ef.propertyKey] = result.ciphertext;
      fields[ef.propertyKey] = {
        providerId: data.providerId,
        ...(result.algorithmId !== undefined
          ? { algorithmId: result.algorithmId }
          : {}),
        key: fieldKey,
      };
      if (ef.blindIndex) {
        blindIndex[blindIndexColumnName(ef.propertyKey)] =
          await this.hashBlindIndex(ef, value, tenant, options.entityPkValue);
      }
    }

    const envelope: YdbEnvelopeV1 = {
      format: ENVELOPE_FORMAT,
      mode,
      ...(tenant !== undefined
        ? {
            tenant: {
              name: tenant.name,
              primaryKeyValue: tenant.primaryKeyValue,
            },
          }
        : {}),
      ...(eekEntry !== undefined ? { eek: eekEntry } : {}),
      fields,
    };
    const envelopeBytes = encodeEnvelope(envelope);

    const plan: YdbEnvelopeWritePlan = {
      entityPkValue: options.entityPkValue,
      ...(tenant !== undefined
        ? { tenantPkValue: tenant.primaryKeyValue }
        : {}),
      scheme: mode,
      envelope,
      envelopeBytes,
      ciphertext,
      blindIndex,
    };
    this.decoratePlan(plan, tenant, tek?.pending);
    return plan;
  }

  /**
   * Builds the plan of one rotation (spec §16.4 / §16.6, contract I.6).
   *
   * `rewrap-eek` keeps the EEK identity, material and every field ciphertext;
   * only the wrapped EEK bytes and their parent reference are replaced.
   * `reencrypt-data` (also used by an explicit EEK rotation) creates or reuses
   * an EEK and re-encrypts every field from the supplied plaintext. Blind
   * indexes are untouched: rotation never changes the tenant or plaintext they
   * bind, and the contract explicitly forbids recomputing them here.
   */
  async prepareRotation(
    options: YdbEnvelopeRotationOptions,
  ): Promise<YdbEnvelopeWritePlan> {
    const owned: Uint8Array[] = [];
    try {
      return await this.buildRotationPlan(options, owned);
    } finally {
      for (const material of owned) zeroize(material);
    }
  }

  private async buildRotationPlan(
    options: YdbEnvelopeRotationOptions,
    owned: Uint8Array[],
  ): Promise<YdbEnvelopeWritePlan> {
    const mode = this.mode();
    const storedEnvelope = options.stored.envelope;
    if (storedEnvelope === null || storedEnvelope === undefined) {
      return fail(
        'ENCRYPTION_ENVELOPE_INVALID',
        `${options.strategy} rotation of ${this.entityClass.name} requires a stored envelope; ` +
          'legacy rows are outside the envelope rotation proof',
        { entity: this.entityClass.name },
      );
    }
    if (options.stored.scheme !== mode) {
      return fail(
        'ENCRYPTION_ENVELOPE_INVALID',
        `stored scheme "${String(options.stored.scheme)}" of ${this.entityClass.name} ` +
          `does not match the configured mode "${mode}"`,
        { entity: this.entityClass.name },
      );
    }
    if (mode === 'full' || mode === 'per-tenant') {
      if (options.tenant === undefined) {
        return fail(
          'ENCRYPTION_TENANT_REQUIRED',
          `mode "${mode}" rotation of ${this.entityClass.name} requires the row tenant tuple`,
          { entity: this.entityClass.name, mode },
        );
      }
    }
    const data = this.config.data?.write;
    if (!data) {
      return fail(
        'ENCRYPTION_MODE_INVALID',
        `mode "${mode}" on ${this.entityClass.name} requires a data write provider`,
        { entity: this.entityClass.name, mode },
      );
    }

    if (options.strategy === 'rewrap-eek') {
      return this.buildEekRewrapPlan(options, mode, storedEnvelope, owned);
    }
    return this.buildReencryptPlan(options, mode, owned);
  }

  /**
   * Resolves the exact persisted TEK generation supplied by the caller. The
   * pending initial family is never used: rotation rewrap/re-encryption must
   * bind the generation the job target names and verifies.
   */
  private async resolveRotationTek(
    options: YdbEnvelopeRotationOptions,
    owned: Uint8Array[],
  ): Promise<ResolvedTek> {
    const reference = options.tek;
    if (reference === undefined) {
      return fail(
        'ENCRYPTION_MODE_INVALID',
        `rotation of ${this.entityClass.name} requires the persisted target TEK reference`,
        { entity: this.entityClass.name },
      );
    }
    const resolved = await this.keyService.resolveTekExact(reference, {
      ...(options.signal ? { signal: options.signal } : {}),
    });
    owned.push(resolved.material);
    return {
      reference: resolved.reference,
      material: resolved.material,
      keyFormatId: resolved.row.keyFormatId,
    };
  }

  /** `rewrap-eek`: same EEK identity/material, new parent TEK wrap only. */
  private async buildEekRewrapPlan(
    options: YdbEnvelopeRotationOptions,
    mode: 'full' | 'per-tenant' | 'per-entity',
    storedEnvelope: YdbEnvelopeV1,
    owned: Uint8Array[],
  ): Promise<YdbEnvelopeWritePlan> {
    if (mode !== 'full') {
      return fail(
        'ENCRYPTION_MODE_INVALID',
        `rewrap-eek is only valid for mode "full"; "${mode}" on ` +
          `${this.entityClass.name} rotates with reencrypt-data`,
        { entity: this.entityClass.name, mode },
      );
    }
    const tenant = options.tenant!;
    const binding = this.binding();
    if (!binding) {
      return fail(
        'ENCRYPTION_TENANT_REQUIRED',
        `rewrap-eek of ${this.entityClass.name} requires exactly one tenant binding`,
        { entity: this.entityClass.name },
      );
    }
    const eek = storedEnvelope.eek;
    if (!eek || eek.wrapping.kind !== 'tek') {
      return fail(
        'ENCRYPTION_ENVELOPE_INVALID',
        `full-mode row of ${this.entityClass.name} has no TEK-wrapped EEK to rewrap`,
        { entity: this.entityClass.name },
      );
    }
    const tek = await this.resolveRotationTek(options, owned);
    try {
      const rewrapped = await this.keyService.rewrapEekForWrite({
        eek,
        rowContext: {
          entityName: this.entityClass.name,
          tableName: this.meta.tableName,
          primaryKeyValue: options.entityPkValue,
          tenant,
        },
        tek: {
          reference: tek.reference,
          material: tek.material,
          keyFormatId: tek.keyFormatId,
        },
        tenant,
        ...(this.config.data?.read !== undefined
          ? { dataProviders: this.config.data.read }
          : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      const envelope: YdbEnvelopeV1 = {
        ...storedEnvelope,
        eek: {
          ...eek,
          wrappedKey: encodeBase64(rewrapped.wrappedKey),
          wrapping: rewrapped.wrapping,
        },
      };
      return {
        entityPkValue: options.entityPkValue,
        tenantPkValue: tenant.primaryKeyValue,
        scheme: mode,
        envelope,
        envelopeBytes: encodeEnvelope(envelope),
        ciphertext: {},
        blindIndex: {},
      };
    } finally {
      zeroize(tek.material);
    }
  }

  /** `reencrypt-data` / explicit EEK rotation: new key generation, all fields. */
  private async buildReencryptPlan(
    options: YdbEnvelopeRotationOptions,
    mode: 'full' | 'per-tenant' | 'per-entity',
    owned: Uint8Array[],
  ): Promise<YdbEnvelopeWritePlan> {
    const tenant = options.tenant;
    const binding = this.binding();
    const data = this.config.data!.write;
    const plaintext = options.fullPlaintext;
    if (plaintext === undefined) {
      return fail(
        'ENCRYPTION_MODE_INVALID',
        `reencrypt-data rotation of ${this.entityClass.name} requires the plaintext ` +
          'of every encrypted field',
        { entity: this.entityClass.name },
      );
    }

    let tek: ResolvedTek | undefined;
    if (mode !== 'per-entity') {
      if (!binding || !tenant) {
        return fail(
          'ENCRYPTION_TENANT_REQUIRED',
          `mode "${mode}" rotation of ${this.entityClass.name} requires a tenant binding`,
          { entity: this.entityClass.name, mode },
        );
      }
      tek = await this.resolveRotationTek(options, owned);
    }

    let eekEntry: YdbEnvelopeEek | undefined;
    let eekMaterial: Uint8Array | undefined;
    if (mode === 'full' || mode === 'per-entity') {
      if (options.eek !== undefined) {
        eekEntry = options.eek.entry;
        eekMaterial = options.eek.material;
        if (eekEntry.keyFormatId !== data.keyFormatId) {
          return fail(
            'ENCRYPTION_PROVIDER_MIGRATION_INCOMPLETE',
            `prepared EEK format "${eekEntry.keyFormatId}" of ${this.entityClass.name} ` +
              `is not compatible with the write data provider "${data.providerId}" ` +
              `(${data.keyFormatId})`,
            { entity: this.entityClass.name },
          );
        }
        const expectedKind = mode === 'full' ? 'tek' : 'mek';
        if (eekEntry.wrapping.kind !== expectedKind) {
          return fail(
            'ENCRYPTION_ENVELOPE_INVALID',
            `prepared ${mode} EEK of ${this.entityClass.name} is not ${expectedKind}-wrapped`,
            { entity: this.entityClass.name },
          );
        }
      } else {
        const created = await this.keyService.createEekForWrite({
          config: this.config,
          entityName: this.entityClass.name,
          tableName: this.meta.tableName,
          entityPk: options.entityPkValue,
          ...(tenant !== undefined ? { tenant } : {}),
          ...(tek !== undefined
            ? {
                tek: {
                  reference: tek.reference,
                  material: tek.material,
                  keyFormatId: tek.keyFormatId,
                },
              }
            : {}),
          eekLifetime: this.config.eekLifetime,
          ...(options.signal ? { signal: options.signal } : {}),
        });
        owned.push(created.material);
        eekEntry = {
          id: created.reference.eekId,
          version: created.reference.eekVersion,
          keyFormatId: created.keyFormatId,
          wrappedKey: encodeBase64(created.wrappedKey),
          wrapping: created.wrapping,
        };
        eekMaterial = created.material;
        if (tek && created.keyFormatId !== tek.keyFormatId) {
          return fail(
            'ENCRYPTION_PROVIDER_INCOMPATIBLE',
            `data provider "${data.providerId}" cannot combine EEK format ` +
              `"${created.keyFormatId}" with TEK format "${tek.keyFormatId}"`,
            { entity: this.entityClass.name },
          );
        }
      }
    }

    const aadFields = this.buildAadFields(options.source, true);
    const ciphertext: Record<string, Uint8Array | null> = {};
    const fields: Record<string, YdbEnvelopeFieldEntry> = {};

    for (const ef of this.meta.encryptedFields) {
      const value = plaintext[ef.propertyKey] ?? null;
      if (value === null) {
        ciphertext[ef.propertyKey] = null;
        continue;
      }

      let material: Uint8Array;
      let keyRef: YdbDataKeyRef;
      let fieldKey: YdbEnvelopeFieldKey;
      if (mode === 'per-tenant') {
        if (!tek) {
          return fail(
            'ENCRYPTION_MODE_INVALID',
            `per-tenant rotation of ${this.entityClass.name} has no current TEK`,
            { entity: this.entityClass.name, field: ef.propertyKey },
          );
        }
        if (tek.keyFormatId !== data.keyFormatId) {
          return fail(
            'ENCRYPTION_PROVIDER_INCOMPATIBLE',
            `data provider "${data.providerId}" (${data.keyFormatId}) cannot encrypt with ` +
              `TEK format "${tek.keyFormatId}"`,
            { entity: this.entityClass.name, field: ef.propertyKey },
          );
        }
        material = tek.material;
        keyRef = { kind: 'tek', tek: tek.reference };
        fieldKey = { kind: 'tek', reference: tek.reference };
      } else {
        if (!eekEntry || !eekMaterial) {
          return fail(
            'ENCRYPTION_MODE_INVALID',
            `mode "${mode}" rotation of ${this.entityClass.name} has no EEK material for ` +
              `field "${ef.propertyKey}"`,
            { entity: this.entityClass.name, field: ef.propertyKey },
          );
        }
        material = eekMaterial;
        keyRef = {
          kind: 'eek',
          eek: {
            providerId: data.providerId,
            entityName: this.entityClass.name,
            tableName: this.meta.tableName,
            primaryKeyValue: options.entityPkValue,
            eekId: eekEntry.id,
            eekVersion: eekEntry.version,
          },
        };
        fieldKey = {
          kind: 'eek',
          eekId: eekEntry.id,
          eekVersion: eekEntry.version,
        };
      }

      const aad = encodeFieldBinding({
        format: ENVELOPE_FORMAT,
        mode,
        entityName: this.entityClass.name,
        tableName: this.meta.tableName,
        primaryKeyValue: options.entityPkValue,
        fieldName: ef.propertyKey,
        providerId: data.providerId,
        key: fieldBindingKey(fieldKey),
        ...(tenant !== undefined ? { tenant } : {}),
        supplementaryAad: this.buildSupplementaryAad(options.source, ef, true),
      });
      const context: YdbEncryptionContext = {
        entityName: this.entityClass.name,
        tableName: this.meta.tableName,
        fieldName: ef.propertyKey,
        primaryKeyValue: options.entityPkValue,
        aadFields,
      };
      const result = await data.encrypt({
        plaintext: value,
        keyMaterial: material,
        key: keyRef,
        aad,
        context,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      this.assertEncryptResult(result, data.providerId, keyRef, ef);
      ciphertext[ef.propertyKey] = result.ciphertext;
      fields[ef.propertyKey] = {
        providerId: data.providerId,
        ...(result.algorithmId !== undefined
          ? { algorithmId: result.algorithmId }
          : {}),
        key: fieldKey,
      };
    }

    const envelope: YdbEnvelopeV1 = {
      format: ENVELOPE_FORMAT,
      mode,
      ...(tenant !== undefined
        ? {
            tenant: {
              name: tenant.name,
              primaryKeyValue: tenant.primaryKeyValue,
            },
          }
        : {}),
      ...(eekEntry !== undefined ? { eek: eekEntry } : {}),
      fields,
    };
    return {
      entityPkValue: options.entityPkValue,
      ...(tenant !== undefined
        ? { tenantPkValue: tenant.primaryKeyValue }
        : {}),
      scheme: mode,
      envelope,
      envelopeBytes: encodeEnvelope(envelope),
      ciphertext,
      blindIndex: {},
    };
  }

  /**
   * Selects the encrypted values an update must rewrite. A full reload supplies
   * the plaintext of every field; the instance still wins for scalar values so
   * uncommitted user changes are not lost, while pending lazy ciphertext is
   * replaced by the freshly decrypted value.
   */
  private collectUpdateValues(
    instance: Record<string, unknown>,
    options: YdbEnvelopeUpdateOptions,
    fullReload: boolean,
  ): Array<{ ef: EncryptedFieldMeta; value: string | null }> {
    const pending = options.lazyPending ?? new Set<string>();
    const values: Array<{ ef: EncryptedFieldMeta; value: string | null }> = [];
    for (const ef of this.meta.encryptedFields) {
      const has = Object.hasOwn(instance, ef.propertyKey);
      const rawValue = has ? instance[ef.propertyKey] : undefined;
      if (rawValue === undefined) {
        if (!fullReload) continue;
        const reloaded = options.fullPlaintext?.[ef.propertyKey];
        values.push({ ef, value: reloaded ?? null });
        continue;
      }
      if (rawValue === null) {
        values.push({ ef, value: null });
        continue;
      }
      if (pending.has(ef.propertyKey)) {
        if (!fullReload) continue;
        const reloaded = options.fullPlaintext?.[ef.propertyKey];
        values.push({ ef, value: reloaded ?? null });
        continue;
      }
      values.push({
        ef,
        value: plaintextOf(rawValue, ef.propertyKey, this.entityClass.name),
      });
    }
    return values;
  }

  private assertEncryptResult(
    result: {
      providerId: string;
      key: YdbDataKeyRef;
      ciphertext: Uint8Array;
    },
    providerId: string,
    keyRef: YdbDataKeyRef,
    ef: EncryptedFieldMeta,
  ): void {
    if (result.providerId !== providerId) {
      return fail(
        'ENCRYPTION_PROVIDER_INCOMPATIBLE',
        `data provider "${providerId}" returned providerId "${result.providerId}"`,
        { entity: this.entityClass.name, field: ef.propertyKey },
      );
    }
    if (!sameKeyReference(result.key, keyRef)) {
      return fail(
        'ENCRYPTION_PROVIDER_INCOMPATIBLE',
        `data provider "${providerId}" encrypted field "${ef.propertyKey}" ` +
          `with a different key reference than requested`,
        { entity: this.entityClass.name, field: ef.propertyKey },
      );
    }
    if (!(result.ciphertext instanceof Uint8Array)) {
      return fail(
        'ENCRYPTION_PROVIDER_INCOMPATIBLE',
        `data provider "${providerId}" returned non-binary ciphertext for ` +
          `field "${ef.propertyKey}"`,
        { entity: this.entityClass.name, field: ef.propertyKey },
      );
    }
  }

  private decoratePlan(
    plan: YdbEnvelopeWritePlan,
    tenant: ResolvedTenant | undefined,
    pending: PreparedTenantKeyFamily | undefined,
  ): void {
    if (pending !== undefined) {
      planKeyFamilies.set(plan, { prepared: pending });
    }
    if (tenant !== undefined) {
      Object.defineProperty(plan, 'tenantValues', {
        value: tenant.values,
        enumerable: false,
      });
      Object.defineProperty(plan, 'tenantColumns', {
        value: tenant.columns,
        enumerable: false,
      });
    }
  }

  private async hashBlindIndex(
    field: EncryptedFieldMeta,
    plaintext: string,
    tenant: { name: string; primaryKeyValue: string } | undefined,
    entityPkValue: string,
  ): Promise<string> {
    const provider =
      this.config.blindIndex?.write ?? this.config.legacy.blindIndexProvider;
    if (!provider) {
      return fail(
        'ENCRYPTION_MODE_INVALID',
        `blind index for "${field.propertyKey}" on ${this.entityClass.name} requires an ` +
          `envelope or legacy blind-index provider`,
        { entity: this.entityClass.name, field: field.propertyKey },
      );
    }
    const mode = this.config.mode;
    let preimage: string;
    if (mode === 'per-entity') {
      preimage = encodeEntityDomainPreimage(this.meta.tableName, plaintext);
    } else {
      if (!tenant) {
        return fail(
          'ENCRYPTION_TENANT_REQUIRED',
          `tenant-domain blind index for "${field.propertyKey}" requires a tenant tuple`,
          { entity: this.entityClass.name, field: field.propertyKey },
        );
      }
      preimage = encodeTenantDomainPreimage(
        tenant.name,
        tenant.primaryKeyValue,
        plaintext,
      );
    }
    return provider.hash(preimage, {
      entityName: this.entityClass.name,
      tableName: this.meta.tableName,
      fieldName: field.propertyKey,
      primaryKeyValue: entityPkValue,
      aadFields: {},
    });
  }

  /** Writes the plan's ciphertext/scheme/envelope/blind-index values to a row. */
  applyToRow(plan: YdbEnvelopeWritePlan, row: Record<string, unknown>): void {
    row[ENVELOPE_SCHEME_COLUMN] = plan.scheme;
    row[ENVELOPE_COLUMN] = plan.envelopeBytes;
    for (const [field, value] of Object.entries(plan.ciphertext)) {
      row[field] = value;
    }
    for (const [column, value] of Object.entries(plan.blindIndex)) {
      row[column] = value;
    }
  }

  /** Captures the stored envelope state on the written instance. */
  afterWrite(instance: object, plan: YdbEnvelopeWritePlan): void {
    setStoredEnvelopeState(instance, {
      scheme: plan.scheme,
      envelopeBytes: plan.envelopeBytes,
      envelope: plan.envelope,
      entityPkValue: plan.entityPkValue,
      ...(plan.tenantPkValue !== undefined
        ? { tenantPkValue: plan.tenantPkValue }
        : {}),
      ...(plan.tenantValues !== undefined
        ? { tenantValues: plan.tenantValues }
        : {}),
    });
  }

  /** True when the plan must create the tenant state + first TEK. */
  hasPendingKeyFamily(plan: YdbEnvelopeWritePlan): boolean {
    return planKeyFamilies.has(plan);
  }

  /** Inserts candidate key rows on the caller-supplied transaction/executor. */
  async insertPendingKeyFamily(
    plan: YdbEnvelopeWritePlan,
    executor: import('../../core/interfaces.js').YdbExecutor,
  ): Promise<void> {
    const pending = planKeyFamilies.get(plan);
    if (!pending) return;
    await this.keyService.insertPreparedKeyFamily(pending.prepared, executor);
  }

  /**
   * Inserts the pending key family of each distinct plan exactly once. A batch
   * shares one prepared family across rows of the same tenant (singleflight).
   */
  async insertPendingKeyFamilies(
    plans: readonly YdbEnvelopeWritePlan[],
    executor: import('../../core/interfaces.js').YdbExecutor,
  ): Promise<void> {
    const seen = new Set<PreparedTenantKeyFamily>();
    for (const plan of plans) {
      const pending = planKeyFamilies.get(plan);
      if (!pending || seen.has(pending.prepared)) continue;
      seen.add(pending.prepared);
      await this.keyService.insertPreparedKeyFamily(pending.prepared, executor);
    }
  }

  /** True when any plan in the batch must create key state. */
  hasAnyPendingKeyFamily(plans: readonly YdbEnvelopeWritePlan[]): boolean {
    return plans.some((plan) => planKeyFamilies.has(plan));
  }

  /** Releases the plan's pending key-family reference. */
  release(plan: YdbEnvelopeWritePlan): void {
    planKeyFamilies.delete(plan);
  }

  /**
   * Releases every batch-cached TEK material. The cache shares one resolved
   * TEK across rows, so it owns zeroization instead of each plan.
   */
  async releaseTekCache(cache: YdbTekLookupCache): Promise<void> {
    for (const pending of cache.values()) {
      try {
        const resolved = await pending;
        zeroize(resolved.material);
      } catch {
        // A failed lookup owns no material.
      }
    }
    cache.clear();
  }
}
