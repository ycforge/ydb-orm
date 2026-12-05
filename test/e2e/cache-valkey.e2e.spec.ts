import 'reflect-metadata';
import { beforeAll, afterAll, describe, it, expect } from '@jest/globals';
import * as net from 'node:net';
import {
  YdbBaseEntity,
  YdbEntity,
  YdbPrimaryColumn,
  YdbColumn,
  YdbCache,
  configureEntities,
  type YdbQueryCacheProvider,
  type YdbExecutor,
} from '../../src/index.js';
import {
  createE2eContext,
  hasYdbCredentials,
  createTableForEntity,
  dropTableForEntity,
  type E2eContext,
} from './setup.js';

const table = `cache_valkey_${Date.now()}`;

@YdbEntity(table)
@YdbCache(60_000)
class CachedEntry extends YdbBaseEntity {
  @YdbPrimaryColumn('Int32')
  declare id: number;

  @YdbColumn('Utf8')
  declare name: string;
}

/**
 * Minimal RESP2 client over a raw TCP socket (no third-party client library).
 * Implements only what the test provider needs: PING, GET, SET with PX,
 * DEL, SADD, SMEMBERS, SREM, EXPIRE.
 */
class RespConnection {
  private readonly socket: net.Socket;
  private buffer = Buffer.alloc(0);
  private readonly pending: Array<{
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
  }> = [];

  constructor(
    private readonly host: string,
    private readonly port: number,
  ) {
    this.socket = new net.Socket();
    this.socket.on('data', (chunk: Buffer) => this.onData(chunk));
    this.socket.on('error', (error) => this.failAll(error));
  }

  async connect(timeoutMs = 5000): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.socket.destroy();
        reject(new Error(`Valkey connect timeout ${this.host}:${this.port}`));
      }, timeoutMs);
      this.socket.connect(this.port, this.host, () => {
        clearTimeout(timer);
        resolve();
      });
      this.socket.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
  }

  close(): void {
    this.socket.destroy();
  }

  command(...args: Array<string | number>): Promise<unknown> {
    const payload =
      `*${args.length}\r\n` +
      args
        .map((arg) => {
          const text = String(arg);
          return `$${Buffer.byteLength(text)}\r\n${text}\r\n`;
        })
        .join('');
    return new Promise<unknown>((resolve, reject) => {
      this.pending.push({ resolve, reject });
      this.socket.write(payload, (error) => {
        if (error) reject(error);
      });
    });
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.pending.length) {
      const parsed = this.tryParse();
      if (!parsed.complete) break;
      const waiter = this.pending.shift();
      waiter?.resolve(parsed.value);
    }
  }

  private failAll(error: Error): void {
    while (this.pending.length) this.pending.shift()?.reject(error);
  }

  private tryParse(): { complete: boolean; value?: unknown } {
    if (!this.buffer.length) return { complete: false };
    const type = String.fromCharCode(this.buffer[0]);
    const eol = this.buffer.indexOf('\r\n');
    if (eol < 0) return { complete: false };
    const line = this.buffer.subarray(1, eol).toString('utf-8');
    if (type === '+') {
      this.buffer = this.buffer.subarray(eol + 2);
      return { complete: true, value: line };
    }
    if (type === '-') {
      this.buffer = this.buffer.subarray(eol + 2);
      return { complete: true, value: new Error(line) };
    }
    if (type === ':') {
      this.buffer = this.buffer.subarray(eol + 2);
      return { complete: true, value: Number(line) };
    }
    if (type === '$') {
      const length = Number(line);
      if (length < 0) {
        this.buffer = this.buffer.subarray(eol + 2);
        return { complete: true, value: null };
      }
      if (this.buffer.length < eol + 2 + length + 2) return { complete: false };
      const value = this.buffer
        .subarray(eol + 2, eol + 2 + length)
        .toString('utf-8');
      this.buffer = this.buffer.subarray(eol + 2 + length + 2);
      return { complete: true, value };
    }
    if (type === '*') {
      const count = Number(line);
      if (count < 0) {
        this.buffer = this.buffer.subarray(eol + 2);
        return { complete: true, value: null };
      }
      let rest = this.buffer.subarray(eol + 2);
      const items: unknown[] = [];
      for (let i = 0; i < count; i++) {
        const saved = this.buffer;
        this.buffer = rest;
        const item = this.tryParse();
        if (!item.complete) {
          this.buffer = saved;
          return { complete: false };
        }
        items.push(item.value);
        rest = this.buffer;
      }
      this.buffer = rest;
      return { complete: true, value: items };
    }
    throw new Error(`Unsupported RESP type: ${type}`);
  }
}

/** Test-double provider over Valkey: values as JSON, tags as SETs. */
class ValkeyCacheProvider implements YdbQueryCacheProvider {
  private hits = 0;
  private misses = 0;
  private evicts = 0;

  constructor(private readonly conn: RespConnection) {}

  async get(key: string): Promise<unknown> {
    const raw = (await this.conn.command('GET', key)) as string | null;
    if (raw === null || raw === undefined) {
      this.misses += 1;
      return undefined;
    }
    this.hits += 1;
    return JSON.parse(raw) as unknown;
  }

  async set(
    key: string,
    value: unknown,
    ttlMs: number,
    tags?: string[],
  ): Promise<void> {
    await this.conn.command(
      'SET',
      key,
      JSON.stringify(value),
      'PX',
      Math.floor(ttlMs),
    );
    if (tags?.length) {
      for (const tag of tags) {
        await this.conn.command('SADD', `tag:${tag}`, key);
        await this.conn.command('SADD', `keytags:${key}`, tag);
      }
      await this.conn.command('EXPIRE', `keytags:${key}`, 3600);
    }
  }

  async delByKeys(keys: string[]): Promise<void> {
    if (!keys.length) return;
    await this.conn.command('DEL', ...keys);
    this.evicts += keys.length;
  }

  async delByTags(tags: string[]): Promise<void> {
    for (const tag of tags) {
      const keys = (await this.conn.command(
        'SMEMBERS',
        `tag:${tag}`,
      )) as string[];
      if (keys?.length) {
        await this.conn.command('DEL', ...keys);
        this.evicts += keys.length;
      }
      await this.conn.command('DEL', `tag:${tag}`);
    }
  }

  clear(): Promise<void> {
    return Promise.reject(
      new Error('clear() is not supported over the shared test server'),
    );
  }

  stats(): { hits: number; misses: number; evicts: number } {
    return { hits: this.hits, misses: this.misses, evicts: this.evicts };
  }
}

function parseValkeyUrl(): { host: string; port: number } | undefined {
  const raw = process.env.VALKEY_URL?.trim();
  if (!raw) return undefined;
  const url = new URL(raw);
  return { host: url.hostname || '127.0.0.1', port: Number(url.port) || 6379 };
}

const suite =
  hasYdbCredentials() && parseValkeyUrl() ? describe : describe.skip;

suite('query cache over Valkey (e2e)', () => {
  let ctx: E2eContext;
  let conn: RespConnection;
  let provider: ValkeyCacheProvider;
  let ydbReads = 0;
  let countingExecutor: YdbExecutor;

  beforeAll(async () => {
    ctx = (await createE2eContext())!;
    const target = parseValkeyUrl()!;
    conn = new RespConnection(target.host, target.port);
    await conn.connect();
    await conn.command('PING');
    provider = new ValkeyCacheProvider(conn);
    // Counts YDB round trips so a cache hit can assert zero reads.
    const inner = ctx.executor as unknown as (
      strings: TemplateStringsArray,
      ...args: unknown[]
    ) => unknown;
    const counting = ((strings: TemplateStringsArray, ...args: unknown[]) => {
      ydbReads += 1;
      return inner(strings, ...args);
    }) as unknown as YdbExecutor;
    (counting as unknown as Record<string, unknown>).transaction = (
      ctx.executor as unknown as Record<string, unknown>
    ).transaction;
    countingExecutor = counting;
    configureEntities([CachedEntry], {
      executor: countingExecutor,
      cache: { provider },
    });
    await createTableForEntity(ctx.executor, CachedEntry);
  }, 30000);

  afterAll(async () => {
    await dropTableForEntity(ctx.executor, CachedEntry).catch(() => undefined);
    conn?.close();
    ctx?.driver.close();
  });

  it('write then read hits: the second read issues zero YDB reads', async () => {
    const entity = new CachedEntry();
    entity.id = 1;
    entity.name = 'one';
    await CachedEntry.insertMany([entity]);
    ydbReads = 0;
    const first = await CachedEntry.find(
      { id: 1 },
      { cache: { ttlMs: 60_000 } },
    );
    expect(first?.name).toBe('one');
    expect(ydbReads).toBeGreaterThan(0);
    ydbReads = 0;
    const second = await CachedEntry.find(
      { id: 1 },
      { cache: { ttlMs: 60_000 } },
    );
    expect(second?.name).toBe('one');
    expect(ydbReads).toBe(0);
  });

  it('save then read is fresh within TTL', async () => {
    const entity = new CachedEntry();
    entity.id = 2;
    entity.name = 'old';
    await CachedEntry.insertMany([entity]);
    expect(
      (await CachedEntry.find({ id: 2 }, { cache: { ttlMs: 60_000 } }))?.name,
    ).toBe('old');
    const updated = new CachedEntry();
    updated.id = 2;
    updated.name = 'new';
    await CachedEntry.save(updated);
    expect(
      (await CachedEntry.find({ id: 2 }, { cache: { ttlMs: 60_000 } }))?.name,
    ).toBe('new');
  });

  it('entries expire after TTL', async () => {
    const entity = new CachedEntry();
    entity.id = 3;
    entity.name = 'ephemeral';
    await CachedEntry.insertMany([entity]);
    expect(
      (await CachedEntry.find({ id: 3 }, { cache: { ttlMs: 400 } }))?.name,
    ).toBe('ephemeral');
    await new Promise((resolve) => setTimeout(resolve, 700));
    ydbReads = 0;
    expect(
      (await CachedEntry.find({ id: 3 }, { cache: { ttlMs: 400 } }))?.name,
    ).toBe('ephemeral');
    expect(ydbReads).toBeGreaterThan(0);
  }, 30000);
});
