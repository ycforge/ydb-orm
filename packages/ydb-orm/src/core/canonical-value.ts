import { toJs } from '@ydbjs/value';
import type { Value } from '@ydbjs/value';
import { toAadString } from '../encryption/aad.js';
import { mapToYdb } from './mapper.js';
import type { YdbPrimitive } from './types.js';

/**
 * Canonical string of a STORED value of the given YDB type.
 *
 * Uses the same SDK normalization as typed entity primary keys, so Uuid case,
 * Bytes contents, Date components, integers and enum storage values compare
 * consistently across hydration, writes and relation identities.
 */
export function canonicalStoredValue(
  type: YdbPrimitive,
  value: unknown,
): string {
  return toAadString(toJs(mapToYdb(type, value, undefined) as Value));
}
