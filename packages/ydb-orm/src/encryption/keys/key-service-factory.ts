import type { YdbExecutor } from '../../core/interfaces.js';
import type { YdbEncryptionRuntime } from '../runtime/encryption-runtime.js';
import { YdbEncryptionError } from '../errors.js';
import { YdbKeyService } from './key-service.js';
import { YdbTekStore } from './tek-store.js';

/**
 * Creates the key service of one operation (contract F.1/F.2).
 *
 * The store shares the runtime key cache, so exact TEK material is cached per
 * ORM scope, while a caller-supplied transaction is honored for key reads.
 */
export function createEncryptionKeyService(
  executor: YdbExecutor,
  runtime: YdbEncryptionRuntime,
): YdbKeyService {
  const masterId = runtime.registry.masterWriteId;
  const dataId = runtime.registry.dataWriteId;
  const master = masterId ? runtime.registry.master.get(masterId) : undefined;
  const data = dataId ? runtime.registry.data.get(dataId) : undefined;
  if (!master || !data) {
    throw new YdbEncryptionError(
      'ENCRYPTION_MODE_INVALID',
      'envelope encryption requires registered master and data write providers',
      { scope: runtime.scopeName },
    );
  }
  const store = new YdbTekStore({
    executor,
    master,
    data,
    resolveDescriptor: (name) => runtime.getTenantDescriptor(name),
    auditTableName: runtime.auditTableName,
    keyCache: runtime.keyCache,
  });
  return new YdbKeyService({
    scopeName: runtime.scopeName,
    store,
    cache: runtime.keyCache,
    registry: runtime.registry,
  });
}
