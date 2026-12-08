import type { YdbBaseEntity } from '../../entity/base-entity.js';
import type { YdbEncryptionContext } from '../ydb-encryption-provider.interface.js';
import type {
  EncryptedFieldMeta,
  YdbEntityMetadata,
} from '../../metadata/entity-metadata.js';
import type { ResolvedEntityEncryptionConfig } from '../config/effective-config.js';
import { YdbEncryptionError } from '../errors.js';
import {
  ENVELOPE_FORMAT,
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
import { blindIndexColumnName } from '../../decorators/encryption.decorator.js';
import { readTenantBindingComponents } from '../metadata/tenant-binding.js';
import { resolveTenantBinding } from '../metadata/tenant-binding.js';
import { canonicalPkTuple, fieldBindingKey } from '../envelope/identity.js';
import {
  encodeEntityDomainPreimage,
  encodeTenantDomainPreimage,
} from '../blind-index/domain.js';
import type { YdbKeyService } from '../keys/key-service.js';
import type { PreparedTenantKeyFamily } from '../keys/tek-store.js';
import { setStoredEnvelopeState } from '../read/envelope-state.js';

/** Immutable insert plan; retries reuse the same ciphertext (contract G.1). */
export interface YdbEnvelopeWritePlan {
  entityPkValue: string;
  tenantPkValue?: string;
  scheme: 'full' | 'per-tenant' | 'per-entity';
  envelope: YdbEnvelopeV1;
  envelopeBytes: Uint8Array;
  ciphertext: Record<string, Uint8Array | null>;
  blindIndex: Record<string, string | null>;
}

export interface YdbEnvelopeInsertOptions {
  /** Canonical complete entity PK (`pk:v1`) of the prepared row. */
  entityPkValue: string;
  /** Source used for AAD values (may differ from the SET snapshot). */
  aadSource?: Record<string, unknown>;
  /** Source that carries the tenant navigation/scalar values. */
  tenantSource?: Record<string, unknown>;
  signal?: AbortSignal;
}

export interface YdbEnvelopeWriterDeps {
  entityClass: typeof YdbBaseEntity;
  meta: YdbEntityMetadata;
  config: ResolvedEntityEncryptionConfig;
  keyService: YdbKeyService;
  /** Existing `buildAad` over entity-facing (not storage) values. */
  buildSupplementaryAad(
    source: Record<string, unknown>,
    field: EncryptedFieldMeta,
  ): string;
  /** AAD field map for the provider context. */
  buildAadFields(source: Record<string, unknown>): Record<string, string>;
}

interface PlanSecrets {
  eekMaterial?: Uint8Array;
  pendingTekMaterial?: Uint8Array;
}

interface PendingKeyFamily {
  prepared: PreparedTenantKeyFamily;
}

const planSecrets = new WeakMap<object, PlanSecrets>();
const planKeyFamilies = new WeakMap<object, PendingKeyFamily>();

function fail(
  code: YdbEncryptionError['code'],
  detail: string,
  context?: Record<string, string | number | boolean>,
): never {
  throw new YdbEncryptionError(code, detail, context);
}

function sameKeyReference(
  left: import('../providers/data-crypto-provider.interface.js').YdbDataKeyRef,
  right: import('../providers/data-crypto-provider.interface.js').YdbDataKeyRef,
): boolean {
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
 * Envelope write facade (contract G.1). Persistence only assembles SQL; all
 * key resolution, binding construction and field encryption live here.
 *
 * WS3a implements inserts for `full`, `per-tenant` and `per-entity`. Updates
 * and batch writes are rejected by persistence before reaching this facade.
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
    this.buildSupplementaryAad = (source, field) =>
      deps.buildSupplementaryAad(source, field);
    this.buildAadFields = (source) => deps.buildAadFields(source);
  }

  private binding() {
    return this.config.tenantBinding ?? resolveTenantBinding(this.entityClass);
  }

  /** Resolves the tenant tuple from the write instance (strict). */
  private readTenant(
    binding: NonNullable<ReturnType<YdbEnvelopeWriter['binding']>>,
    source: Record<string, unknown>,
  ) {
    const values = readTenantBindingComponents(this.entityClass, source);
    if (!values) {
      return fail(
        'ENCRYPTION_TENANT_REQUIRED',
        `mode "${this.config.mode}" on ${this.entityClass.name} requires a tenant binding`,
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
    };
  }

  async prepareInsert(
    instance: Record<string, unknown>,
    options: YdbEnvelopeInsertOptions,
  ): Promise<YdbEnvelopeWritePlan> {
    const mode = this.config.mode;
    if (mode !== 'full' && mode !== 'per-tenant' && mode !== 'per-entity') {
      return fail(
        'ENCRYPTION_MODE_INVALID',
        `insert plan requested for non-envelope mode "${mode}" on ${this.entityClass.name}`,
        { entity: this.entityClass.name, mode },
      );
    }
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
        ? this.readTenant(binding, options.tenantSource ?? instance)
        : undefined;

    const data = this.config.data?.write;
    if (!data) {
      return fail(
        'ENCRYPTION_MODE_INVALID',
        `mode "${mode}" on ${this.entityClass.name} requires a data write provider`,
        { entity: this.entityClass.name, mode },
      );
    }

    let tek:
      | {
          reference: import('../envelope/references.js').YdbTenantKeyReference;
          material: Uint8Array;
          keyFormatId: string;
        }
      | undefined;
    let pendingKeyFamily: PreparedTenantKeyFamily | undefined;
    if (mode !== 'per-entity') {
      if (!tenant || !binding) {
        return fail(
          'ENCRYPTION_TENANT_REQUIRED',
          `mode "${mode}" on ${this.entityClass.name} requires a complete tenant tuple`,
          { entity: this.entityClass.name, mode },
        );
      }
      const resolved = await this.keyService.prepareCurrentTekForWrite(
        binding.descriptor,
        { name: tenant.name, primaryKeyValue: tenant.primaryKeyValue },
        options.signal ? { signal: options.signal } : undefined,
      );
      tek = {
        reference: resolved.reference,
        material: resolved.material,
        keyFormatId: resolved.row.keyFormatId,
      };
      pendingKeyFamily = resolved.pending;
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
      let keyRef: import('../providers/data-crypto-provider.interface.js').YdbDataKeyRef;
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
      if (result.providerId !== data.providerId) {
        return fail(
          'ENCRYPTION_PROVIDER_INCOMPATIBLE',
          `data provider "${data.providerId}" returned providerId "${result.providerId}"`,
          { entity: this.entityClass.name, field: ef.propertyKey },
        );
      }
      if (!sameKeyReference(result.key, keyRef)) {
        return fail(
          'ENCRYPTION_PROVIDER_INCOMPATIBLE',
          `data provider "${data.providerId}" encrypted field "${ef.propertyKey}" ` +
            `with a different key reference than requested`,
          { entity: this.entityClass.name, field: ef.propertyKey },
        );
      }
      if (!(result.ciphertext instanceof Uint8Array)) {
        return fail(
          'ENCRYPTION_PROVIDER_INCOMPATIBLE',
          `data provider "${data.providerId}" returned non-binary ciphertext for ` +
            `field "${ef.propertyKey}"`,
          { entity: this.entityClass.name, field: ef.propertyKey },
        );
      }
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
          await this.hashBlindIndex(ef, plaintext, tenant, options);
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
    planSecrets.set(plan, {
      ...(eek !== undefined ? { eekMaterial: eek.material } : {}),
      ...(pendingKeyFamily !== undefined
        ? { pendingTekMaterial: pendingKeyFamily.material }
        : {}),
    });
    if (pendingKeyFamily !== undefined) {
      planKeyFamilies.set(plan, { prepared: pendingKeyFamily });
    }
    if (tenant !== undefined) {
      Object.defineProperty(plan, 'tenantValues', {
        value: tenant.values,
        enumerable: false,
      });
    }
    return plan;
  }

  private async hashBlindIndex(
    field: EncryptedFieldMeta,
    plaintext: string,
    tenant: { name: string; primaryKeyValue: string } | undefined,
    options: YdbEnvelopeInsertOptions,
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
      primaryKeyValue: options.entityPkValue,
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
    const tenantValues = (
      plan as unknown as { tenantValues?: Record<string, unknown> }
    ).tenantValues;
    setStoredEnvelopeState(instance, {
      scheme: plan.scheme,
      envelopeBytes: plan.envelopeBytes,
      envelope: plan.envelope,
      entityPkValue: plan.entityPkValue,
      ...(plan.tenantPkValue !== undefined
        ? { tenantPkValue: plan.tenantPkValue }
        : {}),
      ...(tenantValues !== undefined ? { tenantValues } : {}),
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

  /** Zeroizes plaintext key material held by the plan (best effort). */
  release(plan: YdbEnvelopeWritePlan): void {
    const secrets = planSecrets.get(plan);
    if (!secrets) return;
    zeroize(secrets.eekMaterial);
    zeroize(secrets.pendingTekMaterial);
    planSecrets.delete(plan);
    planKeyFamilies.delete(plan);
  }
}
