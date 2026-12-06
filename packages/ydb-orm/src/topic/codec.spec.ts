import { describe, it, expect } from '@jest/globals';
import { jsonCodec, textCodec, bytesCodec } from './codec.js';

describe('topic codecs', () => {
  it('round-trips JSON', () => {
    const codec = jsonCodec<{ id: string; n: number }>();
    const bytes = codec.encode({ id: 'a', n: 1 });
    expect(new TextDecoder().decode(bytes)).toBe('{"id":"a","n":1}');
    expect(codec.decode(bytes)).toEqual({ id: 'a', n: 1 });
  });

  it('reports content types', () => {
    expect(jsonCodec<unknown>().contentType).toBe('application/json');
    expect(textCodec().contentType).toBe('text/plain; charset=utf-8');
    expect(bytesCodec().contentType).toBe('application/octet-stream');
  });

  it('round-trips text and bytes', () => {
    expect(textCodec().decode(textCodec().encode('привет'))).toBe('привет');
    const raw = new Uint8Array([1, 2, 3]);
    expect(bytesCodec().decode(bytesCodec().encode(raw))).toEqual(raw);
  });

  it('rejects values that JSON.stringify renders undefined', () => {
    const codec = jsonCodec<unknown>();
    expect(() => codec.encode(undefined)).toThrow(TypeError);
    expect(() => codec.encode(() => undefined)).toThrow(TypeError);
  });
});
