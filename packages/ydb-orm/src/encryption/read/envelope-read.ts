import type { YdbBaseEntity } from '../../entity/base-entity.js';
import type {
  EncryptedFieldMeta,
  YdbEntityMetadata,
} from '../../metadata/entity-metadata.js';
import type { YdbEncryptionContext } from '../ydb-encryption-provider.interface.js';
import type { ResolvedEntityEncryptionConfig } from '../config/effective-config.js';
import { resolveTenantBinding } from '../metadata/tenant-binding.js';
import { readTenantBindingComponents } from '../metadata/tenant-binding.js';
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
import { decodeEnvelope } from '../envelope/codec.js';
import { encodeFieldBinding } from '../envelope/binding.js';
import {
  canonicalPkTuple,
  entityPkTuple,
  fieldBindingKey,
  rawTenantIdentity,
  type RawTenantIdentity,
} from '../envelope/identity.js';
import { canonicalStoredValue } from '../../core/canonical-value.js';
import {
  getPhysicalPrimaryKeys,
  getShadowJoinColumns,
} from '../../relations/relation-join-columns.js';
import type { YdbKeyService } from '../keys/key-service.js';
import type { YdbResolvedTek } from '../keys/key-service.js';
import type { YdbDataKeyRef } from '../providers/data-crypto-provider.interface.js';
import type { YdbTenantKeyReference } from '../envelope/references.js';
import { getStoredEnvelopeState } from './envelope-state.js';

export interface YdbEnvelopeReaderDeps {
  entityClass: typeof YdbBaseEntity;
  meta: YdbEntityMetadata;
  config: ResolvedEntityEncryptionConfig;
  keyService: YdbKeyService;
  /** Supplementary AAD (component 14) from a raw row or an instance. */
  supplementaryAad(
    source: Record<string, unknown>,
    field: EncryptedFieldMeta,
    storage: boolean,
  ): string;
  /** AAD field map for provider context. */
  aadFields(
    source: Record<string, unknown>,
    storage: boolean,
  ): Record<string, string>;
}

/** Identity components of a persisted field entry used by lazy guards. */
export function computeEnvelopeLazyFingerprint(input: {
  mode: string;
  format: string;
  entityPkValue: string;
  tenantPkValue?: string;
  fieldName: string;
  providerId: string;
  key: YdbEnvelopeFieldKey;
  supplementaryAad: string;
}): string {
  const key =
    input.key.kind === 'tek'
      ? ['tek', input.key.reference.tekId, input.key.reference.tekVersion]
      : ['eek', input.key.eekId, input.key.eekVersion];
  return JSON.stringify([
    'envelope-lazy',
    input.mode,
    input.format,
    input.entityPkValue,
    input.tenantPkValue ?? null,
    input.fieldName,
    input.providerId,
    ...key,
    input.supplementaryAad,
  ]);
}

/**
 * Canonical `pk:v1` tuple of a raw database row, using storage values (enum
 * ordinals, raw bytes, dates) instead of entity-facing labels. A cached or
 * freshly selected row must authenticate against the same tuple its writer
 * produced; `entityPkTuple` interprets enum PK columns as labels and cannot be
 * used before hydration.
 */
function rawEntityPkValue(
  entityClass: typeof YdbBaseEntity,
  meta: YdbEntityMetadata,
  row: Record<string, unknown>,
): string | undefined {
  const schema: Record<string, string> = { ...meta.schema };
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
      canonicalStoredValue(
        schema[field] as import('../../core/types.js').YdbPrimitive,
        row[field],
      ),
    ]),
  ]);
}

function invalid(detail: string): never {
  throw new YdbEncryptionError('ENCRYPTION_ENVELOPE_INVALID', detail);
}

function mismatch(entityName: string, category: string): never {
  throw new YdbEncryptionError(
    'ENCRYPTION_TENANT_BINDING_MISMATCH',
    `tenant binding mismatch for ${entityName} (${category})`,
    { entity: entityName },
  );
}

function zeroize(material: Uint8Array): void {
  try {
    material.fill(0);
  } catch {
    // Best effort.
  }
}

/**
 * Envelope read facade (contract G.2).
 *
 * Decrypts non-lazy fields of one raw row, resolves exact TEK/EEK generations
 * from persisted references and never trial-routes to another provider. Lazy
 * fields stay ciphertext; `decryptLazyField` uses the same binding rules.
 */
export class YdbEnvelopeReader {
  private readonly entityClass: typeof YdbBaseEntity;
  private readonly meta: YdbEntityMetadata;
  private readonly config: ResolvedEntityEncryptionConfig;
  private readonly keyService: YdbKeyService;
  private readonly buildSupplementaryAad: YdbEnvelopeReaderDeps['supplementaryAad'];
  private readonly buildAadFields: YdbEnvelopeReaderDeps['aadFields'];

  constructor(deps: YdbEnvelopeReaderDeps) {
    this.entityClass = deps.entityClass;
    this.meta = deps.meta;
    this.config = deps.config;
    this.keyService = deps.keyService;
    this.buildSupplementaryAad = (source, field, storage) =>
      deps.supplementaryAad(source, field, storage);
    this.buildAadFields = (source, storage) => deps.aadFields(source, storage);
  }

  private fieldMeta(name: string): EncryptedFieldMeta {
    const ef = this.meta.encryptedFields.find(
      (candidate) => candidate.propertyKey === name,
    );
    if (!ef) {
      return invalid(
        `envelope field "${name}" is not an encrypted field of ${this.entityClass.name}`,
      );
    }
    return ef;
  }

  private binding() {
    return this.config.tenantBinding ?? resolveTenantBinding(this.entityClass);
  }

  private decodeRowEnvelope(row: Record<string, unknown>): YdbEnvelopeV1 {
    const scheme = row[ENVELOPE_SCHEME_COLUMN];
    if (typeof scheme !== 'string' || scheme.length === 0) {
      return invalid(
        `row of ${this.entityClass.name} has no envelope scheme column`,
      );
    }
    const bytes = row[ENVELOPE_COLUMN];
    if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
      return invalid(`row of ${this.entityClass.name} has no envelope bytes`);
    }
    const required = this.meta.encryptedFields
      .filter(
        (ef) =>
          !ef.lazy &&
          row[ef.propertyKey] !== null &&
          row[ef.propertyKey] !== undefined,
      )
      .map((ef) => ef.propertyKey);
    const envelope = decodeEnvelope(bytes, {
      encryptedFields: this.meta.encryptedFields.map((ef) => ef.propertyKey),
      requiredFields: required,
    });
    if (envelope.mode !== scheme) {
      return invalid(
        `envelope mode "${envelope.mode}" does not match scheme column "${scheme}"`,
      );
    }
    return envelope;
  }

  private requireRawTenant(row: Record<string, unknown>): RawTenantIdentity {
    const binding = this.binding();
    if (!binding) {
      return invalid(
        `envelope row of ${this.entityClass.name} has no tenant binding in configuration`,
      );
    }
    const raw = rawTenantIdentity(binding, row);
    if (!raw) {
      return mismatch(this.entityClass.name, 'incomplete raw tenant tuple');
    }
    return raw;
  }

  private verifyEnvelopeTenant(
    envelope: YdbEnvelopeV1,
    raw: RawTenantIdentity,
  ): { name: string; primaryKeyValue: string } {
    if (!envelope.tenant) {
      return mismatch(this.entityClass.name, 'missing envelope tenant');
    }
    if (
      envelope.tenant.name !== raw.name ||
      envelope.tenant.primaryKeyValue !== raw.primaryKeyValue
    ) {
      return mismatch(this.entityClass.name, 'raw row does not match envelope');
    }
    return envelope.tenant;
  }

  private instanceTenant(
    instance: Record<string, unknown>,
  ): { name: string; primaryKeyValue: string } | undefined {
    const binding = this.binding();
    if (!binding) return undefined;
    const values = readTenantBindingComponents(this.entityClass, instance);
    if (!values) return undefined;
    return {
      name: binding.descriptor.name,
      primaryKeyValue: canonicalPkTuple(
        binding.columns.map((column) => ({
          property: column.property,
          type: column.type,
        })),
        values.stored,
      ),
    };
  }

  /** Decrypts every non-lazy encrypted field of a raw row in place. */
  async decryptRow(
    row: Record<string, unknown>,
    options?: { signal?: AbortSignal; includeLazy?: boolean },
  ): Promise<void> {
    const envelope = this.decodeRowEnvelope(row);

    // A projection may carry the envelope while omitting other ciphertext
    // columns. Only projected fields are decrypted; an envelope entry whose
    // column is present must still hold bytes in a DB-fidelity row.
    const projected: string[] = [];
    for (const name of Object.keys(envelope.fields)) {
      if (!Object.hasOwn(row, name)) continue;
      if (!(row[name] instanceof Uint8Array)) {
        return invalid(
          `envelope defines field "${name}" but the stored ciphertext is not bytes`,
        );
      }
      projected.push(name);
    }
    const decryptable = projected.filter(
      (name) => options?.includeLazy === true || !this.fieldMeta(name).lazy,
    );
    if (!projected.length) return;

    const pk =
      rawEntityPkValue(this.entityClass, this.meta, row) ??
      entityPkTuple(this.entityClass, row);
    if (!pk) {
      return invalid(
        `row of ${this.entityClass.name} has an incomplete primary key`,
      );
    }
    let tenant: { name: string; primaryKeyValue: string } | undefined;
    if (envelope.mode !== 'per-entity') {
      const raw = this.requireRawTenant(row);
      tenant = this.verifyEnvelopeTenant(envelope, raw);
    }
    if (!decryptable.length) return;

    const material = await this.resolveRowMaterial(
      row,
      envelope,
      projected,
      pk,
      tenant,
      options,
    );
    try {
      for (const name of decryptable) {
        row[name] = await this.decryptEntry({
          source: row,
          envelope,
          entry: envelope.fields[name],
          name,
          ciphertext: row[name] as Uint8Array,
          pk,
          tenant,
          material,
          storage: true,
          ...(options?.signal ? { signal: options.signal } : {}),
        });
      }
    } finally {
      zeroize(material.eek);
      for (const resolved of material.tek.values()) {
        zeroize(resolved.material);
      }
    }
  }

  /** Decrypts one pending lazy field on a hydrated instance. */
  async decryptLazyField(
    instance: Record<string, unknown>,
    field: EncryptedFieldMeta,
    ciphertext: Uint8Array,
    options?: { signal?: AbortSignal },
  ): Promise<string> {
    const state = getStoredEnvelopeState(instance);
    if (!state?.scheme || !state.envelope) {
      return invalid(
        `lazy field "${field.propertyKey}" of ${this.entityClass.name} has no stored envelope`,
      );
    }
    const envelope = state.envelope;
    if (envelope.mode !== state.scheme) {
      return invalid(
        `envelope mode "${envelope.mode}" does not match scheme column "${state.scheme}"`,
      );
    }
    const entry = envelope.fields[field.propertyKey];
    if (!entry) {
      return invalid(
        `envelope does not define lazy field "${field.propertyKey}"`,
      );
    }
    const pk = entityPkTuple(this.entityClass, instance) ?? state.entityPkValue;
    let tenant: { name: string; primaryKeyValue: string } | undefined;
    if (envelope.mode !== 'per-entity') {
      tenant = this.instanceTenant(instance);
      if (!tenant) {
        return mismatch(
          this.entityClass.name,
          `lazy field "${field.propertyKey}" lost its tenant tuple`,
        );
      }
      if (
        !envelope.tenant ||
        envelope.tenant.name !== tenant.name ||
        envelope.tenant.primaryKeyValue !== tenant.primaryKeyValue
      ) {
        return mismatch(
          this.entityClass.name,
          `lazy field "${field.propertyKey}" tenant tuple differs from the envelope`,
        );
      }
    }
    const material = await this.resolveRowMaterial(
      instance,
      envelope,
      [field.propertyKey],
      pk,
      tenant,
      options,
    );
    try {
      return await this.decryptEntry({
        source: instance,
        envelope,
        entry,
        name: field.propertyKey,
        ciphertext,
        pk,
        tenant,
        material,
        storage: false,
        ...(options?.signal ? { signal: options.signal } : {}),
      });
    } finally {
      zeroize(material.eek);
      for (const resolved of material.tek.values()) {
        zeroize(resolved.material);
      }
    }
  }

  private async resolveRowMaterial(
    source: Record<string, unknown>,
    envelope: YdbEnvelopeV1,
    names: readonly string[],
    pk: string,
    tenant: { name: string; primaryKeyValue: string } | undefined,
    options?: { signal?: AbortSignal },
  ): Promise<{
    eek: Uint8Array;
    tek: Map<string, YdbResolvedTek>;
  }> {
    const eek = new Uint8Array();
    const tek = new Map<string, YdbResolvedTek>();
    if (envelope.mode === 'per-entity') {
      const eekEntry = envelope.eek;
      if (!eekEntry) return invalid('per-entity envelope has no EEK');
      const first = names.length ? envelope.fields[names[0]] : undefined;
      const dataProviderId = first?.providerId;
      const unwrapped = await this.keyService.unwrapEek(
        eekEntry,
        {
          entityName: this.entityClass.name,
          tableName: this.meta.tableName,
          primaryKeyValue: pk,
          ...(dataProviderId !== undefined ? { dataProviderId } : {}),
        },
        {
          ...options,
          ...(this.config.master?.read !== undefined
            ? { masterProviders: this.config.master.read }
            : {}),
        },
      );
      return { eek: unwrapped, tek };
    }
    if (envelope.mode === 'full') {
      const eekEntry = envelope.eek;
      if (!eekEntry) return invalid('full envelope has no EEK');
      if (eekEntry.wrapping.kind !== 'tek') {
        return invalid('full envelope EEK must be wrapped by a TEK');
      }
      const parent = eekEntry.wrapping.reference;
      if (
        !tenant ||
        parent.tenantName !== tenant.name ||
        parent.tenantPrimaryKeyValue !== tenant.primaryKeyValue
      ) {
        return mismatch(
          this.entityClass.name,
          'EEK parent TEK tenant differs from the row tenant',
        );
      }
      const unwrapped = await this.keyService.unwrapEek(
        eekEntry,
        {
          entityName: this.entityClass.name,
          tableName: this.meta.tableName,
          primaryKeyValue: pk,
          ...(tenant !== undefined ? { tenant } : {}),
        },
        {
          ...options,
          ...(this.config.data?.read !== undefined
            ? { dataProviders: this.config.data.read }
            : {}),
        },
      );
      return { eek: unwrapped, tek };
    }
    // per-tenant: resolve each exact TEK generation once, lazily below.
    void source;
    return { eek, tek };
  }

  private async materialForEntry(
    envelope: YdbEnvelopeV1,
    entry: YdbEnvelopeFieldEntry,
    pk: string,
    tenant: { name: string; primaryKeyValue: string } | undefined,
    material: { eek: Uint8Array; tek: Map<string, YdbResolvedTek> },
    options?: { signal?: AbortSignal },
  ): Promise<{ keyMaterial: Uint8Array; key: YdbDataKeyRef }> {
    const provider = this.config.data?.read.find(
      (candidate) => candidate.providerId === entry.providerId,
    );
    if (!provider) {
      throw new YdbEncryptionError(
        'ENCRYPTION_PROVIDER_NOT_REGISTERED',
        `data provider "${entry.providerId}" referenced by ${this.entityClass.name} ` +
          `is not registered`,
        { providerId: entry.providerId },
      );
    }
    if (entry.key.kind === 'tek') {
      const reference: YdbTenantKeyReference = entry.key.reference;
      if (
        !tenant ||
        reference.tenantName !== tenant.name ||
        reference.tenantPrimaryKeyValue !== tenant.primaryKeyValue
      ) {
        return mismatch(
          this.entityClass.name,
          'field TEK reference tenant differs from the row tenant',
        );
      }
      const cacheKey = `${reference.tekId}:${reference.tekVersion}`;
      let resolved = material.tek.get(cacheKey);
      if (!resolved) {
        resolved = await this.keyService.resolveTekExact(reference, options);
        material.tek.set(cacheKey, resolved);
      }
      if (provider.keyFormatId !== resolved.row.keyFormatId) {
        throw new YdbEncryptionError(
          'ENCRYPTION_PROVIDER_INCOMPATIBLE',
          `data provider "${provider.providerId}" (${provider.keyFormatId}) cannot ` +
            `decrypt with TEK format "${resolved.row.keyFormatId}"`,
          { providerId: provider.providerId },
        );
      }
      return {
        keyMaterial: resolved.material,
        key: { kind: 'tek', tek: reference },
      };
    }

    const eek = envelope.eek;
    if (!eek)
      return invalid('field references an EEK but the envelope has none');
    if (entry.key.eekId !== eek.id || entry.key.eekVersion !== eek.version) {
      return invalid(
        `field key ${entry.key.eekId}:${entry.key.eekVersion} does not match ` +
          `envelope EEK ${eek.id}:${eek.version}`,
      );
    }
    if (provider.keyFormatId !== eek.keyFormatId) {
      throw new YdbEncryptionError(
        'ENCRYPTION_PROVIDER_INCOMPATIBLE',
        `data provider "${provider.providerId}" (${provider.keyFormatId}) cannot ` +
          `decrypt with EEK format "${eek.keyFormatId}"`,
        { providerId: provider.providerId },
      );
    }
    return {
      keyMaterial: material.eek,
      key: {
        kind: 'eek',
        eek: {
          providerId: provider.providerId,
          entityName: this.entityClass.name,
          tableName: this.meta.tableName,
          primaryKeyValue: pk,
          eekId: eek.id,
          eekVersion: eek.version,
        },
      },
    };
  }

  private async decryptEntry(input: {
    source: Record<string, unknown>;
    envelope: YdbEnvelopeV1;
    entry: YdbEnvelopeFieldEntry;
    name: string;
    ciphertext: Uint8Array;
    pk: string;
    tenant: { name: string; primaryKeyValue: string } | undefined;
    material: { eek: Uint8Array; tek: Map<string, YdbResolvedTek> };
    storage: boolean;
    signal?: AbortSignal;
  }): Promise<string> {
    const ef = this.fieldMeta(input.name);
    const provider = this.config.data?.read.find(
      (candidate) => candidate.providerId === input.entry.providerId,
    );
    if (!provider) {
      throw new YdbEncryptionError(
        'ENCRYPTION_PROVIDER_NOT_REGISTERED',
        `data provider "${input.entry.providerId}" referenced by ${this.entityClass.name} ` +
          `is not registered`,
        { providerId: input.entry.providerId },
      );
    }
    const keyMaterial = await this.materialForEntry(
      input.envelope,
      input.entry,
      input.pk,
      input.tenant,
      input.material,
      input.signal ? { signal: input.signal } : undefined,
    );
    const aad = encodeFieldBinding({
      format: ENVELOPE_FORMAT,
      mode: input.envelope.mode,
      entityName: this.entityClass.name,
      tableName: this.meta.tableName,
      primaryKeyValue: input.pk,
      fieldName: input.name,
      providerId: input.entry.providerId,
      key: fieldBindingKey(input.entry.key),
      ...(input.tenant !== undefined ? { tenant: input.tenant } : {}),
      supplementaryAad: this.buildSupplementaryAad(
        input.source,
        ef,
        input.storage,
      ),
    });
    const context: YdbEncryptionContext = {
      entityName: this.entityClass.name,
      tableName: this.meta.tableName,
      fieldName: input.name,
      primaryKeyValue: input.pk,
      aadFields: this.buildAadFields(input.source, input.storage),
    };
    return provider.decrypt({
      ciphertext: input.ciphertext,
      keyMaterial: keyMaterial.keyMaterial,
      key: keyMaterial.key,
      aad,
      context,
      ...(input.signal ? { signal: input.signal } : {}),
    });
  }
}
