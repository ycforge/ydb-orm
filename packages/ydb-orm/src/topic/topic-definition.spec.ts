import { describe, it, expect } from '@jest/globals';
import type { StandardSchemaV1 } from '@standard-schema/spec';
import { defineTopic, validateTopicValue } from './topic-definition.js';
import { AsynchronousSchemaError, SchemaValidationError } from './errors.js';

const stringSchema: StandardSchemaV1<string> = {
  '~standard': {
    version: 1,
    vendor: 'test',
    validate: (value) =>
      typeof value === 'string'
        ? { value }
        : { issues: [{ message: 'expected string' }] },
  },
};

describe('defineTopic', () => {
  it('defaults to JSON and requires an absolute path', () => {
    const topic = defineTopic<{ id: string }>({ path: '/local/news' });
    expect(topic.codec.contentType).toBe('application/json');
    expect(() => defineTopic({ path: 'local/news' })).toThrow(/absolute/);
  });

  it('applies a schema', () => {
    const topic = defineTopic({ path: '/t', schema: stringSchema });
    expect(validateTopicValue(topic.schema!, 'ok')).toBe('ok');
    expect(() => validateTopicValue(topic.schema!, 1)).toThrow(
      SchemaValidationError,
    );
  });

  it('rejects async validation', () => {
    const asyncSchema: StandardSchemaV1<string> = {
      '~standard': {
        version: 1,
        vendor: 'test',
        // Returning a Promise is what makes this validator asynchronous.
        validate: (value) => Promise.resolve({ value: String(value) }),
      },
    };
    const topic = defineTopic({ path: '/t', schema: asyncSchema });
    expect(() => validateTopicValue(topic.schema!, 'x')).toThrow(
      AsynchronousSchemaError,
    );
  });

  it('does not leave a rejected validation promise unhandled', async () => {
    const rejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => rejections.push(reason);
    process.on('unhandledRejection', onUnhandledRejection);
    try {
      const rejectingSchema: StandardSchemaV1<string> = {
        '~standard': {
          version: 1,
          vendor: 'test',
          validate: () => Promise.reject(new Error('async validation failed')),
        },
      };
      expect(() => validateTopicValue(rejectingSchema, 'x')).toThrow(
        AsynchronousSchemaError,
      );
      // Yield a macrotask so a missing rejection handler would surface here.
      await new Promise((resolve) => setImmediate(resolve));
      expect(rejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
    }
  });
});
