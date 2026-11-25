import { describe, it, expect } from '@jest/globals';
import { acquireProducer } from './producer-registry.js';
import { ProducerOwnershipError } from './errors.js';

describe('producer registry', () => {
  it('grants once and releases idempotently', () => {
    const release = acquireProducer('default', 'p1');
    expect(() => acquireProducer('default', 'p1')).toThrow(
      ProducerOwnershipError,
    );
    release();
    release();
    const reacquired = acquireProducer('default', 'p1');
    release();
    expect(() => acquireProducer('default', 'p1')).toThrow(
      ProducerOwnershipError,
    );
    reacquired();
  });

  it('isolates connections', () => {
    const a = acquireProducer('a', 'p');
    const b = acquireProducer('b', 'p');
    a();
    b();
  });

  it('does not collide on delimiter-like names', () => {
    const releaseA = acquireProducer('a\u0000b', 'c');
    const releaseB = acquireProducer('a', 'b\u0000c');
    releaseA();
    releaseB();
  });
});
