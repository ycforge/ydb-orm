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
    expect(() => acquireProducer('default', 'p1')).not.toThrow();
  });

  it('isolates connections', () => {
    const a = acquireProducer('a', 'p');
    expect(() => acquireProducer('b', 'p')).not.toThrow();
    a();
  });
});
