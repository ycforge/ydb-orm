import { beforeEach, describe, expect, it, jest } from '@jest/globals';

/**
 * GCM plaintext hygiene (review finding: `openAesGcm` must clear the
 * unauthenticated `update()` output on both success and failure).
 *
 * The real `node:crypto` decipher cannot be observed from outside, so this
 * suite replaces `createDecipheriv` with a deterministic fake that hands out
 * identifiable plaintext buffers. After `openAesGcm` returns or throws, those
 * buffers must be overwritten.
 */

const unauthenticated = Buffer.from(
  'unauthenticated-plaintext-before-tag-verification',
);
const verified = Buffer.from('-authenticated-tail');
const unauthenticatedSeed = Buffer.from(unauthenticated);
const verifiedSeed = Buffer.from(verified);

let finalBehavior: 'resolve' | 'reject' = 'resolve';

const fakeDecipher = {
  setAAD: jest.fn(),
  setAuthTag: jest.fn(),
  update: jest.fn(() => unauthenticated),
  final: jest.fn(() => {
    if (finalBehavior === 'reject') throw new Error('bad tag');
    return verified;
  }),
};

const actualCrypto = await import('node:crypto');
jest.unstable_mockModule('node:crypto', () => ({
  ...actualCrypto,
  createDecipheriv: jest.fn(() => fakeDecipher),
}));

const { openAesGcm } = await import('../src/crypto/aes-gcm.js');

const KEY = new Uint8Array(32).fill(7);
const SEALED = new Uint8Array(12 + 8 + 16);

function expectZeroed(buffer: Buffer): void {
  expect(buffer.some((byte) => byte !== 0)).toBe(false);
}

describe('openAesGcm plaintext hygiene', () => {
  beforeEach(() => {
    finalBehavior = 'resolve';
    unauthenticated.set(unauthenticatedSeed);
    verified.set(verifiedSeed);
  });

  it('returns the concatenated plaintext and clears both transient chunks on success', () => {
    const plaintext = openAesGcm(SEALED, KEY, 'aad', 'detail');

    expect(Buffer.from(plaintext).toString()).toBe(
      `${unauthenticatedSeed.toString()}${verifiedSeed.toString()}`,
    );
    expectZeroed(unauthenticated);
    expectZeroed(verified);
  });

  it('clears the unauthenticated chunk when tag verification fails', () => {
    finalBehavior = 'reject';

    let error: unknown;
    try {
      openAesGcm(SEALED, KEY, 'aad', 'detail');
    } catch (caught) {
      error = caught;
    }

    expect(error).toMatchObject({ code: 'CRYPTO_AUTHENTICATION_FAILED' });
    expectZeroed(unauthenticated);
  });
});
