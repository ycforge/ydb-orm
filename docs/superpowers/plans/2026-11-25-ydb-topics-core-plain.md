# YDB Topics: ядро и plain consumer — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Реализовать типизированный публикатор и нетранзакционный consumer топиков YDB поверх `@ydbjs/topic`, сохранив `topics.raw` как SDK escape hatch.

**Architecture:** Независимые модули: кодеки, дескриптор/схема, реестр producer'ов, типизированный writer/publisher, plain consumer и адаптер SDK-reader'а. `YdbTopics` — фасад; SDK-уровень (`createReader`/`createWriter`) живёт в `topics.raw`. Транзакционный consumer и `subscribe` — отдельные планы.

**Tech Stack:** TypeScript ESM (`nodenext`, `.js`-импорты), Node ≥ 22.18, Jest 30 (`--experimental-vm-modules`), `@ydbjs/topic@6.1.4`, `@standard-schema/spec@1.1.0` (type-only), YDB.

**Spec:** `docs/superpowers/specs/2026-11-25-ydb-topics-high-level-api-design.md`

## Global Constraints

- Node.js ≥ 22.18.0, ESM; относительные импорты только с `.js`.
- `yarn` v1; production-зависимости — точной версией.
- `@standard-schema/spec@1.1.0`, только типы (`import type`).
- Комментарии в коде — английский; документация — русский.
- Core NestJS-нейтрален: `@nestjs/*` не импортируется в `src/topic/*`.
- Публичный API — через `src/index.ts`.
- Каждая задача заканчивается тестами и коммитом.
- Не менять `@ydbjs/topic`, не добавлять fork/overrides.
- Транзакционная публикация/чтение в этом плане **не реализуются**: `trx` в опциях отсутствует, явная попытка — `TransactionNotSupportedError`. Guard от побега в активную транзакцию (`TransactionEscapeError`) и reject `started` при синхронной ошибке создания reader'а откладываются до tx/Nest планов и явно исключены здесь.

---

### Task 1: Кодеки

**Files:**

- Create: `src/topic/codec.ts`
- Test: `src/topic/codec.spec.ts`
- Modify: `package.json`, `yarn.lock`

**Interfaces:**

- Produces: `YdbTopicCodec<T>`, `jsonCodec<T>()`, `textCodec()`, `bytesCodec()`.

- [ ] **Step 1: Добавить зависимость**

```bash
yarn add -E @standard-schema/spec@1.1.0
```

- [ ] **Step 2: Падающий тест**

`src/topic/codec.spec.ts`:

```ts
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
});
```

- [ ] **Step 3: Тест падает**

Run: `yarn test --runTestsByPath src/topic/codec.spec.ts`
Expected: FAIL — module not found.

- [ ] **Step 4: Реализация**

`src/topic/codec.ts`:

```ts
/** Codec of a topic payload: bytes <-> typed value. */
export interface YdbTopicCodec<T> {
  readonly contentType: string;
  encode(value: T): Uint8Array;
  decode(bytes: Uint8Array): T;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function jsonCodec<T>(): YdbTopicCodec<T> {
  return {
    contentType: 'application/json',
    encode: (value) => encoder.encode(JSON.stringify(value)),
    decode: (bytes) => JSON.parse(decoder.decode(bytes)) as T,
  };
}

export function textCodec(): YdbTopicCodec<string> {
  return {
    contentType: 'text/plain; charset=utf-8',
    encode: (value) => encoder.encode(value),
    decode: (bytes) => decoder.decode(bytes),
  };
}

export function bytesCodec(): YdbTopicCodec<Uint8Array> {
  return {
    contentType: 'application/octet-stream',
    encode: (value) => value,
    decode: (bytes) => bytes,
  };
}
```

- [ ] **Step 5: Тест проходит**

Run: `yarn test --runTestsByPath src/topic/codec.spec.ts`
Expected: PASS, 3 tests.

- [ ] **Step 6: Коммит**

```bash
git add package.json yarn.lock src/topic/codec.ts src/topic/codec.spec.ts
git commit -m "feat(topics): add topic codecs"
```

---

### Task 2: Ошибки и дескриптор

**Files:**

- Create: `src/topic/errors.ts`
- Create: `src/topic/topic-definition.ts`
- Test: `src/topic/topic-definition.spec.ts`

**Interfaces:**

- Consumes: Task 1.
- Produces: ошибки + `YdbTopicDefinition<T>`, `defineTopic<T>()`, `validateTopicValue<T>()`.

- [ ] **Step 1: Падающий тест**

`src/topic/topic-definition.spec.ts`:

```ts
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
        validate: async (value) => ({ value: String(value) }),
      },
    };
    const topic = defineTopic({ path: '/t', schema: asyncSchema });
    expect(() => validateTopicValue(topic.schema!, 'x')).toThrow(
      AsynchronousSchemaError,
    );
  });
});
```

- [ ] **Step 2: Тест падает**

Run: `yarn test --runTestsByPath src/topic/topic-definition.spec.ts`
Expected: FAIL — modules not found.

- [ ] **Step 3: Ошибки**

`src/topic/errors.ts`:

```ts
export class AsynchronousSchemaError extends Error {
  constructor() {
    super(
      'Topic schema must validate synchronously; async validation is not supported.',
    );
    this.name = 'AsynchronousSchemaError';
  }
}

export class SchemaValidationError extends Error {
  constructor(readonly issues: readonly { message: string }[]) {
    super(
      `Topic schema validation failed: ${issues.map((i) => i.message).join('; ')}`,
    );
    this.name = 'SchemaValidationError';
  }
}

export class DuplicateSequenceNumberError extends Error {
  constructor(readonly seqNo: bigint) {
    super(
      `Sequence number ${seqNo} is already used by an outstanding publish.`,
    );
    this.name = 'DuplicateSequenceNumberError';
  }
}

export class MixedSequencingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MixedSequencingError';
  }
}

export class MissingSequenceNumberError extends Error {
  constructor() {
    super('Manual sequencing requires seqNo on every entry and write.');
    this.name = 'MissingSequenceNumberError';
  }
}

export class ProducerOwnershipError extends Error {
  constructor(readonly producer: string) {
    super(`Producer "${producer}" is already owned by another active writer.`);
    this.name = 'ProducerOwnershipError';
  }
}

export class TransactionNotSupportedError extends Error {
  constructor() {
    super(
      'Transactional topic operations are not part of the core/plain plan.',
    );
    this.name = 'TransactionNotSupportedError';
  }
}

export class PublishAcknowledgementError extends Error {
  constructor(
    message: string,
    readonly aggregate?: {
      acknowledged: number;
      skipped: number;
      indeterminate: number;
    },
    readonly results?: readonly { seqNo: bigint; status: string }[],
  ) {
    super(message);
    this.name = 'PublishAcknowledgementError';
  }
}
```

- [ ] **Step 4: Дескриптор**

`src/topic/topic-definition.ts`:

```ts
import type { StandardSchemaV1 } from '@standard-schema/spec';
import { jsonCodec, type YdbTopicCodec } from './codec.js';
import { AsynchronousSchemaError, SchemaValidationError } from './errors.js';

export interface YdbTopicDefinition<T> {
  readonly path: string;
  readonly codec: YdbTopicCodec<T>;
  readonly schema?: StandardSchemaV1<T>;
}

export function defineTopic<T>(options: {
  path: string;
  codec?: YdbTopicCodec<T>;
  schema?: StandardSchemaV1<T>;
}): YdbTopicDefinition<T> {
  if (!options.path.startsWith('/')) {
    throw new Error(
      `Topic path must be absolute (start with "/"), got: ${options.path}`,
    );
  }
  return Object.freeze({
    path: options.path,
    codec: options.codec ?? jsonCodec<T>(),
    ...(options.schema ? { schema: options.schema } : {}),
  });
}

export function validateTopicValue<T>(
  schema: StandardSchemaV1<T>,
  value: unknown,
): T {
  const result = schema['~standard'].validate(value);
  if (result instanceof Promise) {
    // Attach a rejection handler so a rejecting validator cannot become an
    // unhandled rejection (Node would terminate the process).
    void result.catch(() => undefined);
    throw new AsynchronousSchemaError();
  }
  if ('value' in result) return result.value;
  throw new SchemaValidationError(
    result.issues.map((issue) => ({ message: String(issue.message) })),
  );
}
```

- [ ] **Step 5: Тест проходит**

Run: `yarn test --runTestsByPath src/topic/topic-definition.spec.ts`
Expected: PASS.

- [ ] **Step 6: Коммит**

```bash
git add src/topic/errors.ts src/topic/topic-definition.ts src/topic/topic-definition.spec.ts
git commit -m "feat(topics): add topic definition and schema validation"
```

---

### Task 3: Реестр producer'ов

**Files:**

- Create: `src/topic/producer-registry.ts`
- Test: `src/topic/producer-registry.spec.ts`

**Interfaces:**

- Produces: `acquireProducer(connectionName, producer): () => void`.

- [ ] **Step 1: Падающий тест**

`src/topic/producer-registry.spec.ts`:

```ts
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
```

- [ ] **Step 2: Тест падает**

Run: `yarn test --runTestsByPath src/topic/producer-registry.spec.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Реализация**

`src/topic/producer-registry.ts`:

```ts
import { ProducerOwnershipError } from './errors.js';

// Nested map keeps connection and producer names unambiguous: no delimiter
// encoding can collide for arbitrary string inputs.
const owners = new Map<string, Map<string, symbol>>();

export function acquireProducer(
  connectionName: string,
  producer: string,
): () => void {
  let producers = owners.get(connectionName);
  if (producers === undefined) {
    producers = new Map<string, symbol>();
    owners.set(connectionName, producers);
  }
  if (producers.has(producer)) throw new ProducerOwnershipError(producer);
  const token = Symbol(producer);
  producers.set(producer, token);
  return () => {
    if (producers.get(producer) !== token) return;
    producers.delete(producer);
    if (producers.size === 0 && owners.get(connectionName) === producers) {
      owners.delete(connectionName);
    }
  };
}
```

- [ ] **Step 4: Тест проходит**

Run: `yarn test --runTestsByPath src/topic/producer-registry.spec.ts`
Expected: PASS.

- [ ] **Step 5: Коммит**

```bash
git add src/topic/producer-registry.ts src/topic/producer-registry.spec.ts
git commit -m "feat(topics): add in-process producer ownership registry"
```

---

### Task 4: Типизированный plain-writer

**Files:**

- Create: `src/topic/publisher.ts`
- Test: `src/topic/publisher.spec.ts`

**Interfaces:**

- Produces: `YdbSequencing`, `YdbPublishStatus`, `YdbPublishResult`, `YdbPublishAggregate`, `YdbWriteTicket`, `YdbWriteExtra`, `SdkWriterLike`, `SdkWriterFactory`, `PlainTopicWriter<T>`, `createPlainWriter()`.

Правила:

- Режим фиксируется при создании: `auto` (по умолчанию) или `manual`.
- В `manual` каждый `write` требует `seqNo`; в `auto` — запрещает.
- Владение producer'ом берётся в конструкторе и освобождается в `close()`.
- Дубликат `seqNo` в рамках одного producer, пока ack не получен, — `DuplicateSequenceNumberError` (общий реестр на процесс, ключ `connection\0producer`).
- `flush(signal?)`/`close(signal?)` проверяют сигнал и передают его в SDK, если тот поддерживает; публичная сигнатура стабильна.

- [ ] **Step 1: Падающий тест**

`src/topic/publisher.spec.ts`:

```ts
import { describe, it, expect, jest } from '@jest/globals';
import { defineTopic } from './topic-definition.js';
import { createPlainWriter, type SdkWriterFactory } from './publisher.js';
import {
  PublishAcknowledgementError,
  MissingSequenceNumberError,
  DuplicateSequenceNumberError,
  ProducerOwnershipError,
} from './errors.js';

type AckStatus = 'skipped' | 'written' | 'writtenInTx';

function fakeFactory(status: AckStatus = 'written', autoAck = true) {
  const writes: Array<{ seqNo: bigint; payload: Uint8Array }> = [];
  let ack: (seqNo: bigint, status?: AckStatus) => void = () => undefined;
  let next = 0n;
  let closed = false;
  const factory: SdkWriterFactory = (options) => {
    ack = options.onAck ?? (() => undefined);
    return {
      write(payload, extra) {
        const seqNo = extra?.seqNo ?? ++next;
        writes.push({ seqNo, payload });
        if (autoAck) queueMicrotask(() => ack(seqNo, status));
        return seqNo;
      },
      async flush() {
        return writes.at(-1)?.seqNo;
      },
      async close() {
        closed = true;
      },
    };
  };
  return { factory, writes, isClosed: () => closed };
}

const topic = defineTopic<{ id: string }>({ path: '/local/news' });

describe('plain typed writer', () => {
  it('encodes, tracks acks and returns a ticket', async () => {
    const db = fakeFactory();
    const writer = createPlainWriter(topic, 'default', db.factory, {});
    const ticket = writer.write({ id: '1' });
    expect(ticket.seqNo).toBe(1n);
    expect(JSON.parse(new TextDecoder().decode(db.writes[0]!.payload))).toEqual(
      { id: '1' },
    );
    expect(await writer.flush()).toEqual({
      acknowledged: 1,
      skipped: 0,
      indeterminate: 0,
    });
    await writer.close();
    expect(db.isClosed()).toBe(true);
  });

  it('manual mode requires seqNo and returns per-entry results', async () => {
    const db = fakeFactory();
    const writer = createPlainWriter(topic, 'default', db.factory, {
      sequencing: 'manual',
    });
    expect(() => writer.write({ id: '1' })).toThrow(MissingSequenceNumberError);
    writer.write({ id: '1' }, { seqNo: 7n });
    expect(await writer.flush()).toEqual([{ seqNo: 7n, status: 'written' }]);
  });

  it('missing ack is indeterminate and releases the seqNo claim on close', async () => {
    const db = fakeFactory('written', false);
    const writer = createPlainWriter(topic, 'default', db.factory, {
      sequencing: 'manual',
      producer: 'p1',
    });
    writer.write({ id: '1' }, { seqNo: 5n });
    await expect(writer.flush()).rejects.toBeInstanceOf(
      PublishAcknowledgementError,
    );
    await writer.close().catch(() => undefined);
    const retry = createPlainWriter(topic, 'default', db.factory, {
      sequencing: 'manual',
      producer: 'p1',
    });
    expect(() => retry.write({ id: '1' }, { seqNo: 5n })).not.toThrow();
    await retry.close().catch(() => undefined);
  });

  it('maps skipped in plain mode', async () => {
    const db = fakeFactory('skipped');
    const writer = createPlainWriter(topic, 'default', db.factory, {});
    writer.write({ id: '1' });
    expect(await writer.flush()).toEqual({
      acknowledged: 0,
      skipped: 1,
      indeterminate: 0,
    });
  });

  it('rejects a duplicate in-flight manual seqNo', async () => {
    const db = fakeFactory('written', false);
    const writer = createPlainWriter(topic, 'default', db.factory, {
      sequencing: 'manual',
      producer: 'p1',
    });
    writer.write({ id: '1' }, { seqNo: 5n });
    expect(() => writer.write({ id: '2' }, { seqNo: 5n })).toThrow(
      DuplicateSequenceNumberError,
    );
    await writer.close().catch(() => undefined); // missing acks make flush reject; ownership is still released
  });

  it('owns the producer until close', async () => {
    const db = fakeFactory();
    const writer = createPlainWriter(topic, 'default', db.factory, {
      producer: 'p1',
    });
    expect(() =>
      createPlainWriter(topic, 'default', db.factory, { producer: 'p1' }),
    ).toThrow(ProducerOwnershipError);
    await writer.close();
    const second = createPlainWriter(topic, 'default', db.factory, {
      producer: 'p1',
    });
    await second.close();
  });
});
```

- [ ] **Step 2: Тесты падают**

Run: `yarn test --runTestsByPath src/topic/publisher.spec.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Реализация**

`src/topic/publisher.ts`:

```ts
import type { YdbTopicDefinition } from './topic-definition.js';
import { validateTopicValue } from './topic-definition.js';
import { acquireProducer } from './producer-registry.js';
import {
  DuplicateSequenceNumberError,
  MissingSequenceNumberError,
  MixedSequencingError,
  PublishAcknowledgementError,
} from './errors.js';

export type YdbSequencing = 'auto' | 'manual';
export type YdbPublishStatus =
  'written' | 'skipped' | 'staged' | 'indeterminate';

export interface YdbPublishResult {
  readonly seqNo: bigint;
  readonly status: YdbPublishStatus;
}
export interface YdbPublishAggregate {
  readonly acknowledged: number;
  readonly skipped: number;
  readonly indeterminate: number;
}
export interface YdbWriteTicket {
  readonly seqNo: bigint;
}
export interface YdbWriteExtra {
  seqNo?: bigint;
  metadata?: Record<string, Uint8Array | string>;
  createdAt?: Date;
}
export interface YdbWriterOptionsBase {
  producer?: string;
  maxBufferBytes?: bigint;
  flushIntervalMs?: number;
  sequencing?: YdbSequencing;
}
export type YdbWriterOptionsPlain = YdbWriterOptionsBase & { trx?: never };

type AckStatus = 'skipped' | 'written' | 'writtenInTx';
export interface SdkWriterLike {
  write(
    payload: Uint8Array,
    extra?: {
      seqNo?: bigint;
      createdAt?: Date;
      metadataItems?: Record<string, Uint8Array>;
    },
  ): bigint;
  flush(): Promise<bigint | undefined>;
  close(): Promise<void>;
}
export type SdkWriterFactory = (options: {
  topic: string;
  producer?: string;
  maxBufferBytes?: bigint;
  flushIntervalMs?: number;
  onAck?: (seqNo: bigint, status?: AckStatus) => void;
}) => SdkWriterLike;

const outstandingSeqNos = new Map<string, Set<bigint>>();

function seqKey(
  connectionName: string,
  producer: string | undefined,
): string | undefined {
  return producer ? `${connectionName}\u0000${producer}` : undefined;
}

function toBytes(value: Uint8Array | string): Uint8Array {
  return typeof value === 'string' ? new TextEncoder().encode(value) : value;
}

export class PlainTopicWriter<T> implements AsyncDisposable {
  private readonly sdk: SdkWriterLike;
  private readonly mode: YdbSequencing;
  private readonly releaseOwnership?: () => void;
  private readonly seqKey?: string;
  private readonly pending = new Map<bigint, YdbPublishStatus | undefined>();
  private readonly claims = new Set<bigint>();
  private order: bigint[] = [];
  private closed = false;

  constructor(
    private readonly topic: YdbTopicDefinition<T>,
    connectionName: string,
    factory: SdkWriterFactory,
    options: YdbWriterOptionsPlain & { sequencing?: YdbSequencing },
  ) {
    this.mode = options.sequencing ?? 'auto';
    if (options.producer)
      this.releaseOwnership = acquireProducer(connectionName, options.producer);
    this.seqKey = seqKey(connectionName, options.producer);
    this.sdk = factory({
      topic: topic.path,
      ...(options.producer ? { producer: options.producer } : {}),
      ...(options.maxBufferBytes
        ? { maxBufferBytes: options.maxBufferBytes }
        : {}),
      ...(options.flushIntervalMs
        ? { flushIntervalMs: options.flushIntervalMs }
        : {}),
      onAck: (seqNo, status) => this.onAck(seqNo, status),
    });
  }

  write(value: T, extra?: YdbWriteExtra): YdbWriteTicket {
    if (this.closed) throw new Error('Writer is closed');
    if (this.mode === 'manual' && extra?.seqNo === undefined)
      throw new MissingSequenceNumberError();
    if (this.mode === 'auto' && extra?.seqNo !== undefined) {
      throw new MixedSequencingError(
        'seqNo is not allowed in auto sequencing mode.',
      );
    }
    if (extra?.seqNo !== undefined) {
      if (this.seqKey) {
        const claimed = outstandingSeqNos.get(this.seqKey) ?? new Set<bigint>();
        if (claimed.has(extra.seqNo))
          throw new DuplicateSequenceNumberError(extra.seqNo);
        claimed.add(extra.seqNo);
        outstandingSeqNos.set(this.seqKey, claimed);
      }
      this.claims.add(extra.seqNo);
    }
    try {
      const validated = this.topic.schema
        ? validateTopicValue(this.topic.schema, value)
        : value;
      const metadata: Record<string, Uint8Array> = {};
      for (const [key, raw] of Object.entries(extra?.metadata ?? {}))
        metadata[key] = toBytes(raw);
      if (!metadata['content-type']) {
        metadata['content-type'] = new TextEncoder().encode(
          this.topic.codec.contentType,
        );
      }
      const seqNo = this.sdk.write(this.topic.codec.encode(validated), {
        ...(extra?.seqNo !== undefined ? { seqNo: extra.seqNo } : {}),
        ...(extra?.createdAt ? { createdAt: extra.createdAt } : {}),
        ...(Object.keys(metadata).length ? { metadataItems: metadata } : {}),
      });
      this.pending.set(seqNo, undefined);
      this.order.push(seqNo);
      return { seqNo };
    } catch (error) {
      if (extra?.seqNo !== undefined) this.releaseSeqNo(extra.seqNo);
      throw error;
    }
  }

  async flush(
    signal?: AbortSignal,
  ): Promise<readonly YdbPublishResult[] | YdbPublishAggregate> {
    signal?.throwIfAborted();
    await this.sdk.flush();
    signal?.throwIfAborted();
    return this.collect();
  }

  async close(signal?: AbortSignal): Promise<void> {
    if (this.closed) return;
    try {
      await this.flush(signal);
    } finally {
      this.closed = true;
      try {
        await this.sdk.close();
      } finally {
        for (const seqNo of this.claims) this.releaseSeqNo(seqNo);
        this.claims.clear();
        this.order = [];
        this.pending.clear();
        this.releaseOwnership?.();
      }
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  private onAck(seqNo: bigint, status?: AckStatus): void {
    this.releaseSeqNo(seqNo);
    if (!this.pending.has(seqNo)) return;
    this.pending.set(
      seqNo,
      status === 'written'
        ? 'written'
        : status === 'writtenInTx'
          ? 'staged'
          : status === 'skipped'
            ? 'skipped'
            : 'indeterminate',
    );
  }

  private releaseSeqNo(seqNo: bigint): void {
    this.claims.delete(seqNo);
    if (!this.seqKey) return;
    outstandingSeqNos.get(this.seqKey)?.delete(seqNo);
  }

  private collect(): readonly YdbPublishResult[] | YdbPublishAggregate {
    const results: YdbPublishResult[] = this.order.map((seqNo) => ({
      seqNo,
      status: this.pending.get(seqNo) ?? 'indeterminate',
    }));
    const aggregate: YdbPublishAggregate = {
      acknowledged: results.filter(
        (r) => r.status === 'written' || r.status === 'staged',
      ).length,
      skipped: results.filter((r) => r.status === 'skipped').length,
      indeterminate: results.filter((r) => r.status === 'indeterminate').length,
    };
    this.order = [];
    this.pending.clear();
    if (aggregate.indeterminate > 0) {
      throw new PublishAcknowledgementError(
        `Publish was not acknowledged: ${aggregate.indeterminate} indeterminate.`,
        aggregate,
        results,
      );
    }
    return this.mode === 'manual' ? results : aggregate;
  }
}

export function createPlainWriter<T>(
  topic: YdbTopicDefinition<T>,
  connectionName: string,
  factory: SdkWriterFactory,
  options: YdbWriterOptionsPlain & { sequencing?: YdbSequencing },
): PlainTopicWriter<T> {
  return new PlainTopicWriter(topic, connectionName, factory, options);
}
```

- [ ] **Step 4: Тесты проходят**

Run: `yarn test --runTestsByPath src/topic/publisher.spec.ts`
Expected: PASS, 6 tests.

- [ ] **Step 5: Коммит**

```bash
git add src/topic/publisher.ts src/topic/publisher.spec.ts
git commit -m "feat(topics): add typed plain writer with ack tracking"
```

---

### Task 5: `publish` и `publishMany`

**Files:**

- Modify: `src/topic/publisher.ts`
- Test: `src/topic/publisher.spec.ts`

**Interfaces:**

- Consumes: Task 4 (владение — внутри writer).
- Produces: `YdbPublishOptionsBase`, `YdbAutoEntry<T>`, `YdbManualEntry<T>`, `publishTopic()`, `publishManyTopic()`.

- [ ] **Step 1: Дописать тесты**

Добавить в конец `publisher.spec.ts`:

```ts
import { publishTopic, publishManyTopic } from './publisher.js';
import { TransactionNotSupportedError } from './errors.js';

describe('publish and publishMany', () => {
  it('auto publish returns an aggregate', async () => {
    const db = fakeFactory();
    expect(
      await publishTopic(topic, 'default', db.factory, { id: '1' }),
    ).toEqual({
      acknowledged: 1,
      skipped: 0,
      indeterminate: 0,
    });
  });

  it('empty manual batch returns [] without I/O; empty auto returns zero aggregate', async () => {
    const db = fakeFactory();
    expect(
      await publishManyTopic(topic, 'default', db.factory, [], {
        sequencing: 'manual',
      }),
    ).toEqual([]);
    expect(
      await publishManyTopic(topic, 'default', db.factory, [], {}),
    ).toEqual({
      acknowledged: 0,
      skipped: 0,
      indeterminate: 0,
    });
    expect(db.writes).toHaveLength(0);
  });

  it('rejects mixed entries and mismatched mode', async () => {
    const db = fakeFactory();
    await expect(
      publishManyTopic(
        topic,
        'default',
        db.factory,
        [{ value: { id: '1' } }, { value: { id: '2' }, seqNo: 2n }] as never,
        {},
      ),
    ).rejects.toBeInstanceOf(MixedSequencingError);
    await expect(
      publishManyTopic(topic, 'default', db.factory, [{ value: { id: '1' } }], {
        sequencing: 'manual',
      }),
    ).rejects.toBeInstanceOf(MixedSequencingError);
  });

  it('rejects a second concurrent owner', async () => {
    const db = fakeFactory();
    const writer = createPlainWriter(topic, 'default', db.factory, {
      producer: 'p1',
    });
    await expect(
      publishTopic(
        topic,
        'default',
        db.factory,
        { id: '1' },
        { producer: 'p1' },
      ),
    ).rejects.toBeInstanceOf(ProducerOwnershipError);
    await writer.close();
  });

  it('rejects trx explicitly in the plain plan', async () => {
    const db = fakeFactory();
    await expect(
      publishTopic(
        topic,
        'default',
        db.factory,
        { id: '1' },
        { trx: {} as never },
      ),
    ).rejects.toBeInstanceOf(TransactionNotSupportedError);
  });
});
```

- [ ] **Step 2: Тесты падают**

Run: `yarn test --runTestsByPath src/topic/publisher.spec.ts`
Expected: FAIL — `publishTopic` not exported.

- [ ] **Step 3: Реализация**

Добавить в `publisher.ts`:

```ts
import { TransactionNotSupportedError } from './errors.js';

export interface YdbPublishOptionsBase {
  trx?: never;
  producer?: string;
  metadata?: Record<string, Uint8Array | string>;
  createdAt?: Date;
}
export interface YdbAutoEntry<T> {
  value: T;
  metadata?: Record<string, Uint8Array | string>;
  createdAt?: Date;
  seqNo?: never;
}
export interface YdbManualEntry<T> {
  value: T;
  seqNo: bigint;
  metadata?: Record<string, Uint8Array | string>;
  createdAt?: Date;
}

function assertNoTrx(options: { trx?: unknown }): void {
  if (options.trx !== undefined) throw new TransactionNotSupportedError();
}

export async function publishTopic<T>(
  topic: YdbTopicDefinition<T>,
  connectionName: string,
  factory: SdkWriterFactory,
  value: T,
  options: YdbPublishOptionsBase & { seqNo?: bigint } = {},
): Promise<YdbPublishResult | YdbPublishAggregate> {
  assertNoTrx(options);
  const manual = options.seqNo !== undefined;
  const writer = createPlainWriter(topic, connectionName, factory, {
    ...(options.producer ? { producer: options.producer } : {}),
    sequencing: manual ? 'manual' : 'auto',
  });
  try {
    writer.write(value, {
      ...(manual ? { seqNo: options.seqNo } : {}),
      ...(options.metadata ? { metadata: options.metadata } : {}),
      ...(options.createdAt ? { createdAt: options.createdAt } : {}),
    });
    return await writer.flush();
  } finally {
    await writer.close();
  }
}

export async function publishManyTopic<T>(
  topic: YdbTopicDefinition<T>,
  connectionName: string,
  factory: SdkWriterFactory,
  entries: readonly (YdbAutoEntry<T> | YdbManualEntry<T>)[],
  options: YdbPublishOptionsBase & { sequencing?: YdbSequencing } = {},
): Promise<readonly YdbPublishResult[] | YdbPublishAggregate> {
  assertNoTrx(options);
  const mode = options.sequencing ?? 'auto';
  if (entries.length === 0) {
    return mode === 'manual'
      ? []
      : { acknowledged: 0, skipped: 0, indeterminate: 0 };
  }
  const allManual = entries.every((e) => e.seqNo !== undefined);
  const allAuto = entries.every((e) => e.seqNo === undefined);
  if (!allManual && !allAuto) {
    throw new MixedSequencingError(
      'publishMany requires either all or none of the entries to have seqNo.',
    );
  }
  if ((mode === 'manual') !== allManual) {
    throw new MixedSequencingError(
      `Sequencing mode "${mode}" does not match the entries.`,
    );
  }
  const writer = createPlainWriter(topic, connectionName, factory, {
    ...(options.producer ? { producer: options.producer } : {}),
    sequencing: mode,
  });
  try {
    for (const entry of entries) {
      writer.write(entry.value, {
        ...(entry.seqNo !== undefined ? { seqNo: entry.seqNo } : {}),
        metadata: { ...(options.metadata ?? {}), ...(entry.metadata ?? {}) },
        ...((entry.createdAt ?? options.createdAt)
          ? { createdAt: entry.createdAt ?? options.createdAt }
          : {}),
      });
    }
    return await writer.flush();
  } finally {
    await writer.close();
  }
}
```

- [ ] **Step 4: Тесты проходят**

Run: `yarn test --runTestsByPath src/topic/publisher.spec.ts`
Expected: PASS, 11 tests.

- [ ] **Step 5: Коммит**

```bash
git add src/topic/publisher.ts src/topic/publisher.spec.ts
git commit -m "feat(topics): add publish and publishMany with sequencing modes"
```

---

### Task 6: Consumer (ядро)

**Files:**

- Create: `src/topic/consumer.ts`
- Test: `src/topic/consumer.spec.ts`

**Interfaces:**

- Produces: `YdbConsumedMessage<T>`, `YdbConsumeContext`, `YdbConsumeOptions`, `YdbConsumerFailure`, `YdbConsumerStats`, `YdbConsumerHandle`, `TopicConsumerError`, `SdkMessageLike`, `SdkReaderLike`, `startPlainConsumer()`.

На этом шаге — только валидные сообщения: цикл читает, декодирует, вызывает handler, коммитит по сессиям. `skip`, дедупликация и классификация исходов — Task 7.

- [ ] **Step 1: Падающий тест**

`src/topic/consumer.spec.ts`:

```ts
import { describe, it, expect, jest } from '@jest/globals';
import { defineTopic } from './topic-definition.js';
import {
  startPlainConsumer,
  type SdkReaderLike,
  type SdkMessageLike,
  type YdbConsumedMessage,
  type YdbConsumeContext,
} from './consumer.js';

type Handler = (
  b: readonly YdbConsumedMessage<{ id: string }>[],
  c: YdbConsumeContext,
) => Promise<void>;

function message(offset: bigint, partitionId = 1n): SdkMessageLike {
  return {
    partitionSession: new WeakRef({ partitionId, topicPath: '/local/news' }),
    offset,
    producer: 'p',
    seqNo: offset,
    payload: new TextEncoder().encode('{"id":"x"}'),
  };
}

function fakeReader(batches: SdkMessageLike[][]) {
  const commits: SdkMessageLike[][] = [];
  let closed = false;
  let markRead!: () => void;
  const firstRead = new Promise<void>((resolve) => {
    markRead = resolve;
  });
  const reader: SdkReaderLike = {
    async *read({ signal }) {
      for (const batch of batches) {
        markRead();
        yield batch;
      }
      await new Promise<void>((_, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('aborted')), {
          once: true,
        });
      });
    },
    async commit(messages) {
      commits.push([...messages]);
    },
    async close() {
      closed = true;
    },
  };
  return { reader, commits, isClosed: () => closed, firstRead };
}

const topic = defineTopic<{ id: string }>({ path: '/local/news' });

describe('plain consumer', () => {
  it('decodes, calls the handler once and commits per partition session', async () => {
    const db = fakeReader([[message(1n, 1n), message(2n, 2n)]]);
    let processed!: () => void;
    const done = new Promise<void>((resolve) => (processed = resolve));
    const handler = jest.fn<Handler>(async () => processed());
    const handle = startPlainConsumer(
      { reader: db.reader, connectionName: 'default' },
      topic,
      { consumer: 'c', batchSize: 10 },
      handler,
    );
    await handle.started;
    await done;
    await handle.stop({ mode: 'abort' });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0]![0].map((m) => m.value)).toEqual([
      { id: 'x' },
      { id: 'x' },
    ]);
    expect(db.commits).toHaveLength(2);
    expect(db.isClosed()).toBe(true);
  });

  it('treats an empty yield as idle and does not call the handler', async () => {
    const db = fakeReader([[]]);
    const handler = jest.fn<Handler>(async () => undefined);
    const handle = startPlainConsumer(
      { reader: db.reader, connectionName: 'default' },
      topic,
      { consumer: 'c' },
      handler,
    );
    await db.firstRead;
    await handle.stop({ mode: 'abort' });
    expect(handler).not.toHaveBeenCalled();
    expect(db.commits).toHaveLength(0);
  });
});
```

- [ ] **Step 2: Тест падает**

Run: `yarn test --runTestsByPath src/topic/consumer.spec.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Реализация**

`src/topic/consumer.ts` (полный код):

```ts
import type { YdbTopicDefinition } from './topic-definition.js';
import { validateTopicValue } from './topic-definition.js';

export interface YdbConsumedMessage<T> {
  readonly value: T;
  readonly topicPath: string;
  readonly partitionId: bigint;
  readonly offset: bigint;
  readonly producer: string;
  readonly seqNo: bigint;
  readonly createdAt?: Date;
  readonly metadata: Readonly<Record<string, Uint8Array>>;
  readonly messageId: string;
}

export interface YdbConsumeContext {
  connectionName: string;
  topicPath: string;
  consumer: string;
  attempt: number;
  signal: AbortSignal;
}

export interface YdbConsumeOptions {
  consumer: string;
  batchSize?: number;
  waitMs?: number;
  signal?: AbortSignal;
  onInvalidMessage?: 'throw' | 'skip';
  onError?: (failure: YdbConsumerFailure) => void;
  readerOptions?: {
    from?: Date | number;
    maxLag?: number;
    partitionIds?: bigint[];
  };
}

export interface YdbConsumerFailure {
  phase:
    | 'read'
    | 'decode'
    | 'validate'
    | 'handler'
    | 'offset-staging'
    | 'commit'
    | 'cleanup';
  error: unknown;
  connectionName: string;
  topicPath: string;
  consumer: string;
  attempt: number;
}

export interface YdbConsumerStats {
  state: 'starting' | 'running' | 'stopping' | 'stopped' | 'failed';
  batches: number;
  messages: number;
  deduplicated: number;
  skipped: number;
  observerErrors: number;
  failures: number;
  lastSuccessAt?: Date;
  lastFailure?: YdbConsumerFailure;
}

export interface YdbConsumerHandle {
  readonly started: Promise<void>;
  readonly done: Promise<void>;
  stop(options?: {
    mode?: 'drain' | 'abort';
    timeoutMs?: number;
  }): Promise<void>;
  readonly stats: Readonly<YdbConsumerStats>;
}

export class TopicConsumerError extends Error {
  constructor(
    readonly phase: YdbConsumerFailure['phase'],
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'TopicConsumerError';
  }
}

export interface SdkMessageLike {
  partitionSession: WeakRef<{ partitionId: bigint; topicPath: string }>;
  offset?: bigint;
  producer: string;
  seqNo: bigint;
  createdAt?: Date;
  metadataItems?: Record<string, Uint8Array>;
  payload: Uint8Array;
}

export interface SdkReaderLike {
  read(options: {
    limit?: number;
    waitMs?: number;
    signal?: AbortSignal;
  }): AsyncIterable<SdkMessageLike[]>;
  commit(messages: readonly SdkMessageLike[]): Promise<void>;
  close(): Promise<void>;
}

export function startPlainConsumer<T>(
  deps: { reader: SdkReaderLike; connectionName: string },
  topic: YdbTopicDefinition<T>,
  options: YdbConsumeOptions,
  handler: (
    batch: readonly YdbConsumedMessage<T>[],
    ctx: YdbConsumeContext,
  ) => void | Promise<void>,
): YdbConsumerHandle {
  const controller = new AbortController();
  const stats: YdbConsumerStats = {
    state: 'starting',
    batches: 0,
    messages: 0,
    deduplicated: 0,
    skipped: 0,
    observerErrors: 0,
    failures: 0,
  };
  const mergedSignal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  const ctx: YdbConsumeContext = {
    connectionName: deps.connectionName,
    topicPath: topic.path,
    consumer: options.consumer,
    attempt: 1,
    signal: mergedSignal,
  };
  let stopRequested = false;
  let busy = false;
  let stopping: Promise<void> | undefined;
  const started = Promise.resolve();
  let resolveDone!: () => void;
  let rejectDone!: (error: unknown) => void;
  const done = new Promise<void>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  stats.state = 'running';

  const notify = (failure: YdbConsumerFailure): void => {
    stats.failures++;
    stats.lastFailure = failure;
    if (!options.onError) return;
    try {
      options.onError(failure);
    } catch {
      stats.observerErrors++;
    }
  };

  const commitBySession = async (batch: SdkMessageLike[]): Promise<void> => {
    const groups = new Map<object, SdkMessageLike[]>();
    for (const message of batch) {
      const session = message.partitionSession.deref();
      if (!session)
        throw new TopicConsumerError(
          'read',
          'Dead partition session at commit.',
        );
      const group = groups.get(session);
      if (group) group.push(message);
      else groups.set(session, [message]);
    }
    for (const group of groups.values()) await deps.reader.commit(group);
  };

  // Errata (post-Task 9): `@ydbjs/topic` read() is bounded by `limit` or one
  // `waitMs` window, so a normal completion means "no more data right now",
  // not stream EOF. Restart the read; on a fruitless immediate completion
  // yield a macrotask first so stop()/timeout timers are not starved.
  void (async () => {
    try {
      outer: while (!stopRequested && !mergedSignal.aborted) {
        const iterator = deps.reader
          .read({
            limit: options.batchSize ?? 1,
            waitMs: options.waitMs ?? 1000,
            signal: mergedSignal,
          })
          [Symbol.asyncIterator]();
        let yieldedData = false;
        for (;;) {
          const step = await iterator.next();
          if (step.done) {
            if (!yieldedData)
              await new Promise<void>((resolve) => setImmediate(resolve));
            continue outer;
          }
          if (stopRequested || mergedSignal.aborted) break outer;
          const sdkBatch = step.value;
          if (sdkBatch.length === 0) continue;
          yieldedData = true;
          stats.batches++;
          const batch: YdbConsumedMessage<T>[] = [];
          for (const raw of sdkBatch) {
            const session = raw.partitionSession.deref();
            if (!session || raw.offset === undefined) {
              throw new TopicConsumerError(
                'read',
                'Message has no offset or partition session.',
              );
            }
            let value: T;
            try {
              const decoded = topic.codec.decode(raw.payload);
              value = topic.schema
                ? validateTopicValue(topic.schema, decoded)
                : decoded;
            } catch (error) {
              throw new TopicConsumerError(
                error instanceof Error && error.name === 'SchemaValidationError'
                  ? 'validate'
                  : 'decode',
                'Failed to decode or validate a topic message.',
                error,
              );
            }
            batch.push({
              value,
              topicPath: session.topicPath,
              partitionId: session.partitionId,
              offset: raw.offset,
              producer: raw.producer,
              seqNo: raw.seqNo,
              ...(raw.createdAt ? { createdAt: raw.createdAt } : {}),
              metadata: raw.metadataItems ?? {},
              messageId: `${session.topicPath}:${session.partitionId}:${raw.offset}`,
            });
          }
          busy = true;
          try {
            await handler(batch, ctx);
            stats.messages += batch.length;
            stats.lastSuccessAt = new Date();
            await commitBySession(sdkBatch);
          } finally {
            busy = false;
            if (stopRequested) controller.abort();
          }
        }
      }
      stats.state = 'stopped';
      resolveDone();
    } catch (error) {
      if (stopRequested || mergedSignal.aborted) {
        stats.state = 'stopped';
        resolveDone();
        return;
      }
      const phase = error instanceof TopicConsumerError ? error.phase : 'read';
      stats.state = 'failed';
      notify({
        phase,
        error,
        connectionName: ctx.connectionName,
        topicPath: ctx.topicPath,
        consumer: ctx.consumer,
        attempt: ctx.attempt,
      });
      rejectDone(error);
    } finally {
      stats.state = stats.state === 'failed' ? 'failed' : 'stopped';
      await deps.reader.close().catch(() => undefined);
    }
  })();

  return {
    started,
    done,
    stats,
    stop(stopOptions = {}) {
      if (stopping) return stopping;
      stopRequested = true;
      stats.state = 'stopping';
      if (stopOptions.mode === 'abort' || !busy) controller.abort();
      const timeoutMs = stopOptions.timeoutMs ?? 30_000;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<void>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(new Error(`Consumer stop timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
      });
      stopping = Promise.race([done.catch(() => undefined), timeout]).finally(
        () => {
          if (timer) clearTimeout(timer);
        },
      );
      return stopping;
    },
  };
}
```

- [ ] **Step 4: Тесты проходят**

Run: `yarn test --runTestsByPath src/topic/consumer.spec.ts`
Expected: PASS, 2 tests.

- [ ] **Step 5: Коммит**

```bash
git add src/topic/consumer.ts src/topic/consumer.spec.ts
git commit -m "feat(topics): add plain consumer loop"
```

---

### Task 7: Политики consumer'а

**Files:**

- Modify: `src/topic/consumer.ts`
- Test: `src/topic/consumer.spec.ts`

**Interfaces:**

- Consumes: Task 6.
- Produces: `onInvalidMessage`, in-batch dedup, per-session commit outcomes, `YdbConsumerFailure.offsets/commitCertainty`.

- [ ] **Step 1: Дописать тесты**

Добавить:

```ts
it('skip reports skips and still commits the original batch', async () => {
  const bad = message(1n);
  bad.payload = new Uint8Array([0xff]);
  const db = fakeReader([[bad, message(2n)]]);
  let processed!: () => void;
  const done = new Promise<void>((resolve) => (processed = resolve));
  const handler = jest.fn<Handler>(async () => processed());
  const handle = startPlainConsumer(
    { reader: db.reader, connectionName: 'default' },
    topic,
    { consumer: 'c', onInvalidMessage: 'skip' },
    handler,
  );
  await done;
  await handle.stop({ mode: 'abort' });
  expect(handler.mock.calls[0]![0]).toHaveLength(1);
  expect(db.commits[0]).toHaveLength(2);
  expect(handle.stats.skipped).toBe(1);
});

it('throw is the default for invalid messages', async () => {
  const bad = message(1n);
  bad.payload = new Uint8Array([0xff]);
  const db = fakeReader([[bad]]);
  const handle = startPlainConsumer(
    { reader: db.reader, connectionName: 'default' },
    topic,
    { consumer: 'c' },
    jest.fn<Handler>(async () => undefined),
  );
  await expect(handle.done).rejects.toThrow();
  expect(db.commits).toHaveLength(0);
});

it('deduplicates repeated offsets inside a batch', async () => {
  const db = fakeReader([[message(1n), message(1n)]]);
  let processed!: () => void;
  const done = new Promise<void>((resolve) => (processed = resolve));
  const handler = jest.fn<Handler>(async () => processed());
  const handle = startPlainConsumer(
    { reader: db.reader, connectionName: 'default' },
    topic,
    { consumer: 'c' },
    handler,
  );
  await done;
  await handle.stop({ mode: 'abort' });
  expect(handler.mock.calls[0]![0]).toHaveLength(1);
  expect(handle.stats.deduplicated).toBe(1);
});

it('reports commit outcomes: confirmed, unknown, not-applied', async () => {
  const db = fakeReader([[message(1n, 1n), message(2n, 2n)]]);
  db.reader.commit = jest.fn(async (messages: readonly SdkMessageLike[]) => {
    if (messages[0]!.partitionSession.deref()!.partitionId === 2n) {
      throw new Error('commit failed');
    }
  });
  const handle = startPlainConsumer(
    { reader: db.reader, connectionName: 'default' },
    topic,
    { consumer: 'c' },
    jest.fn<Handler>(async () => undefined),
  );
  await expect(handle.done).rejects.toThrow();
  expect(handle.stats.failures).toBe(1);
  expect(handle.stats.lastFailure?.commitCertainty).toBe('unknown');
  expect(handle.stats.lastFailure?.offsets).toEqual([
    { topicPath: '/local/news', partitionId: 2n, first: 2n, last: 2n },
  ]);
});
```

- [ ] **Step 2: Тесты падают**

Run: `yarn test --runTestsByPath src/topic/consumer.spec.ts`
Expected: FAIL на новых кейсах.

- [ ] **Step 3: Реализация**

- Вынести `decodeBatch` с политикой `skip` (bad → `stats.skipped++`, валидные — в batch).
- Контракт `commitBySession` (errata: commit groups are deduplicated by offset
  and the catch binds `error`; the implementation also wraps failures into
  `SessionCommitError`, a `TopicConsumerError` carrying confirmed outcomes):
  ```ts
  type CommitOutcome =
    | { partitionId: bigint; first: bigint; last: bigint; outcome: 'confirmed' }
    | { partitionId: bigint; first: bigint; last: bigint; outcome: 'unknown' };

  async function commitBySession(
    batch: readonly SdkMessageLike[],
  ): Promise<CommitOutcome[]> {
    // The real SDK rejects duplicate offsets, so the committed group is the
    // same deduped set the handler saw, keeping the original SDK objects.
    const groups = new Map<object, Map<bigint, SdkMessageLike>>();
    for (const message of batch) {
      const session = message.partitionSession.deref();
      if (!session || message.offset === undefined)
        throw new TopicConsumerError(
          'read',
          'Message has no offset or partition session at commit.',
        );
      let group = groups.get(session);
      if (!group) {
        group = new Map<bigint, SdkMessageLike>();
        groups.set(session, group);
      }
      if (!group.has(message.offset)) group.set(message.offset, message);
    }
    const outcomes: CommitOutcome[] = [];
    for (const [session, byOffset] of groups) {
      const group = [...byOffset.values()].sort((a, b) =>
        Number(a.offset! - b.offset!),
      );
      const coordinates = {
        partitionId: session.partitionId,
        first: group[0].offset!,
        last: group[group.length - 1].offset!,
      };
      try {
        await deps.reader.commit(group);
        outcomes.push({ ...coordinates, outcome: 'confirmed' });
      } catch (error) {
        outcomes.push({ ...coordinates, outcome: 'unknown' });
        throw new SessionCommitError(error, outcomes);
      }
    }
    return outcomes;
  }
  ```
  При ошибке handler'а — `TopicConsumerError('handler', ...)`, `commitCertainty: 'not-applied'`. При ошибке commit — фаза `'commit'`, `'unknown'`, в `failure.offsets` только группы из `cause.outcomes` с `outcome: 'unknown'` (подтверждённые не включаются).
- Дедупликация: `Set<string>` по `${partitionId}:${offset}`, `stats.deduplicated++`. Только в пределах одного батча; повторная доставка между батчами/reconnect не дедуплицируется — это осознанная семантика at-least-once.
- `commitBySession` возвращает `Array<{ partitionId; first; last; outcome: 'confirmed' | 'unknown' }>`; при ошибке сессии — исход `unknown`, прерывает цикл; несостоявшиеся группы — `not-applied` (в failure offsets не включать).
- Дедуплицировать сообщения каждой группы по offset и отсортировать по offset перед `reader.commit`: SDK отвергает повторный offset в одном commit.
- `YdbConsumerFailure` расширяется:
  ```ts
  offsets?: ReadonlyArray<{ topicPath: string; partitionId: bigint; first: bigint; last: bigint }>;
  commitCertainty?: 'not-applied' | 'applied' | 'unknown';
  ```
- При ошибке handler'а фаза `'handler'`, `commitCertainty: 'not-applied'`.
- При ошибке commit — фаза `'commit'`, `'unknown'`, offsets подтверждённых групп не включаются; в failure попадают координаты оставшихся.
- Пустой после skip batch: handler не вызывается, commit исходного батча выполняется.

- [ ] **Step 4: Тесты проходят**

Run: `yarn test --runTestsByPath src/topic/consumer.spec.ts`
Expected: PASS, 6 tests.

- [ ] **Step 5: Коммит**

```bash
git add src/topic/consumer.ts src/topic/consumer.spec.ts
git commit -m "feat(topics): add consumer skip, dedup and commit outcomes"
```

---

### Task 8: Фасад `YdbTopics`, `raw`, `consume` и экспорты

**Files:**

- Create: `src/topic/reader-adapter.ts`
- Create: `src/topic/sdk-facade.ts`
- Modify: `src/topic/ydb-topics.ts`
- Modify: `src/topic/routing.spec.ts`
- Modify: `src/topic/ydb-topics.spec.ts`
- Modify: `test/e2e/topics.e2e.spec.ts` (все `topics.createReader/createWriter` → `topics.raw.*`)
- Modify: `examples/12-topics/main.ts` (то же)
- Modify: `src/nest/ydb-core.module.ts`
- Modify: `src/index.ts`

**Interfaces:**

- Consumes: Tasks 4–7.
- Produces: `YdbTopicSdkFacade`, `topics.raw`, `YdbTopics.consume`, `publish`, `publishMany`, `writer`, экспорты.

- [ ] **Step 1: Адаптер SDK-reader'а**

`src/topic/reader-adapter.ts`:

```ts
import type { TopicMessage } from '@ydbjs/topic/message';
import type { YdbTopicReader } from './sdk-facade.js';
import type { SdkMessageLike, SdkReaderLike } from './consumer.js';

export function adaptPlainReader(reader: YdbTopicReader): SdkReaderLike {
  if (!('commit' in reader)) {
    throw new Error(
      'Transactional topic readers are not part of the plain consumer.',
    );
  }
  return {
    async *read(options) {
      for await (const batch of reader.read(options)) {
        yield batch.map((message: TopicMessage): SdkMessageLike => ({
          partitionSession: message.partitionSession,
          ...(message.offset !== undefined ? { offset: message.offset } : {}),
          producer: message.producer,
          seqNo: message.seqNo,
          ...(message.createdAt !== undefined
            ? { createdAt: new Date(message.createdAt) }
            : {}),
          ...(message.metadataItems
            ? { metadataItems: message.metadataItems }
            : {}),
          payload: message.payload,
        }));
      }
    },
    commit: (messages) => reader.commit(messages as unknown as TopicMessage[]),
    close: () => reader.close(),
  };
}
```

- [ ] **Step 2: SDK-фасад**

Создать `src/topic/sdk-facade.ts`, перенеся из `src/topic/ydb-topics.ts` поля `client/resources/closed/closing` и методы `createReader/createWriter/track/close/[Symbol.asyncDispose]/assertOpen/resolveTransaction`. Экспортировать из фасада типы `YdbTopicReader`, `YdbTopicWriter`, `YdbTopicTxReader`, `YdbTopicTxWriter`, `YdbTopicOperationOptions`, `YdbTopicWriterOptions` — `src/index.ts` должен импортировать их отсюда, а не из `ydb-topics.ts`.

- [ ] **Step 3: `YdbTopics`**

`src/topic/ydb-topics.ts`:

```ts
import type { Driver } from '@ydbjs/core';
import { YdbTopicSdkFacade } from './sdk-facade.js';
import { adaptPlainReader } from './reader-adapter.js';
import type { YdbTopicDefinition } from './topic-definition.js';
import {
  createPlainWriter,
  publishManyTopic,
  publishTopic,
  type PlainTopicWriter,
  type YdbAutoEntry,
  type YdbManualEntry,
  type YdbPublishAggregate,
  type YdbPublishOptionsBase,
  type YdbPublishResult,
  type YdbSequencing,
  type YdbWriterOptionsPlain,
} from './publisher.js';
import {
  startPlainConsumer,
  type YdbConsumeContext,
  type YdbConsumeOptions,
  type YdbConsumedMessage,
  type YdbConsumerHandle,
} from './consumer.js';
import type { YdbTransactionManager } from '../transaction/transaction.manager.js';

export class YdbTopics implements AsyncDisposable {
  readonly raw: YdbTopicSdkFacade;
  readonly connectionName: string;
  private readonly producer?: string;

  constructor(
    driver: Driver,
    options: {
      producer?: string;
      transactions?: YdbTransactionManager;
      connectionName?: string;
    } = {},
  ) {
    this.connectionName = options.connectionName ?? 'default';
    this.producer = options.producer;
    this.raw = new YdbTopicSdkFacade(driver, options.transactions);
  }

  publish<T>(
    topic: YdbTopicDefinition<T>,
    value: T,
    options: YdbPublishOptionsBase & { seqNo: bigint },
  ): Promise<YdbPublishResult>;
  publish<T>(
    topic: YdbTopicDefinition<T>,
    value: T,
    options?: YdbPublishOptionsBase & { seqNo?: never },
  ): Promise<YdbPublishAggregate>;
  publish<T>(
    topic: YdbTopicDefinition<T>,
    value: T,
    options: YdbPublishOptionsBase & { seqNo?: bigint } = {},
  ): Promise<YdbPublishResult | YdbPublishAggregate> {
    return publishTopic(
      topic,
      this.connectionName,
      (o) => this.raw.createWriter(o),
      value,
      {
        ...options,
        producer: options.producer ?? this.producer,
      },
    );
  }

  publishMany<T>(
    topic: YdbTopicDefinition<T>,
    entries: readonly YdbManualEntry<T>[],
    options: YdbPublishOptionsBase & { sequencing: 'manual' },
  ): Promise<readonly YdbPublishResult[]>;
  publishMany<T>(
    topic: YdbTopicDefinition<T>,
    entries: readonly YdbAutoEntry<T>[],
    options?: YdbPublishOptionsBase & { sequencing?: 'auto' },
  ): Promise<YdbPublishAggregate>;
  publishMany<T>(
    topic: YdbTopicDefinition<T>,
    entries: readonly (YdbAutoEntry<T> | YdbManualEntry<T>)[],
    options: YdbPublishOptionsBase & { sequencing?: YdbSequencing } = {},
  ): Promise<readonly YdbPublishResult[] | YdbPublishAggregate> {
    return publishManyTopic(
      topic,
      this.connectionName,
      (o) => this.raw.createWriter(o),
      entries,
      {
        ...options,
        producer: options.producer ?? this.producer,
      },
    );
  }

  writer<T>(
    topic: YdbTopicDefinition<T>,
    options?: YdbWriterOptionsPlain & { sequencing?: 'auto' },
  ): PlainTopicWriter<T>;
  writer<T>(
    topic: YdbTopicDefinition<T>,
    options: YdbWriterOptionsPlain & { sequencing: 'manual' },
  ): PlainTopicWriter<T>;
  writer<T>(
    topic: YdbTopicDefinition<T>,
    options: YdbWriterOptionsPlain & { sequencing?: YdbSequencing } = {},
  ): PlainTopicWriter<T> {
    return createPlainWriter(
      topic,
      this.connectionName,
      (o) => this.raw.createWriter(o),
      {
        ...options,
        producer: options.producer ?? this.producer,
      },
    );
  }

  consume<T>(
    topic: YdbTopicDefinition<T>,
    options: YdbConsumeOptions,
    handler: (
      batch: readonly YdbConsumedMessage<T>[],
      ctx: YdbConsumeContext,
    ) => void | Promise<void>,
  ): YdbConsumerHandle {
    const { from, ...readerOptions } = options.readerOptions ?? {};
    const reader = this.raw.createReader({
      topic: {
        path: topic.path,
        ...(from !== undefined ? { readFrom: from } : {}),
        ...readerOptions,
      },
      consumer: options.consumer,
    });
    return startPlainConsumer(
      { reader: adaptPlainReader(reader), connectionName: this.connectionName },
      topic,
      options,
      handler,
    );
  }

  close(): Promise<void> {
    return this.raw.close();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}
```

- [ ] **Step 4: Обновить вызовы и Nest**

- В `src/topic/routing.spec.ts`, `src/topic/ydb-topics.spec.ts`, `test/e2e/topics.e2e.spec.ts`, `examples/12-topics/main.ts` заменить `topics.createReader(` → `topics.raw.createReader(`, `topics.createWriter(` → `topics.raw.createWriter(`.
- В `src/nest/ydb-core.module.ts` при создании `YdbTopics` передать `{ connectionName: name }` (имя конфигурации; для default — `'default'`).
- В `src/index.ts`:
  - импорт/экспорт reader/writer типов из `./topic/sdk-facade.js`;
  - экспорт `defineTopic`, `validateTopicValue`, `YdbTopicDefinition`;
  - экспорт кодеков и их типа;
  - экспорт publish-типов и ошибок;
  - экспорт consumer-типов и `TopicConsumerError`.

- [ ] **Step 5: Проверки**

```bash
yarn test --runTestsByPath src/topic/codec.spec.ts src/topic/topic-definition.spec.ts src/topic/producer-registry.spec.ts src/topic/publisher.spec.ts src/topic/consumer.spec.ts src/topic/routing.spec.ts src/topic/ydb-topics.spec.ts
yarn lint
yarn build
```

Expected: PASS; lint 0 errors; build OK.

- [ ] **Step 6: Коммит**

```bash
git add src test examples
git commit -m "feat(topics): expose high-level publisher and plain consumer"
```

---

### Task 9: E2E

**Files:**

- Create: `test/e2e/topics-high-level.e2e.spec.ts`

- [ ] **Step 1: E2E**

По образцу `test/e2e/topics.e2e.spec.ts`:

- `provision` создаёт топик с consumer'ом через `TopicServiceDefinition`;
- публикация: `topics.publish(topic, { id: '1' })`;
- чтение: `handle = topics.consume(topic, { consumer: 'processor' }, handler)`; handler сохраняет сообщение, резолвит внешний `received`-промис и возвращает управление; тест делает `await received`, затем `await handle.stop()` (вызов `stop()` внутри handler'а привёл бы к deadlock: `stop()` ждёт `done`, а `done` ждёт возврата handler'а);
- проверка `message.value`, `message.offset`, `metadata['content-type']`;
- второй тест: записать битые байты через `topics.raw.createWriter({ topic })`, прочитать с `onInvalidMessage: 'skip'` и убедиться, что handler не получил битое, а commit прошёл;
- `afterAll` закрывает `topics` и дропает топики.

- [ ] **Step 2: Запуск на Docker YDB**

```bash
YDB_ENDPOINT=grpc://localhost:2136/local YDB_AUTH_TYPE=anonymous YDB_DISABLE_DISCOVERY=1 \
  yarn test:e2e --runInBand --runTestsByPath test/e2e/topics-high-level.e2e.spec.ts
```

Expected: PASS.

- [ ] **Step 3: Коммит**

```bash
git add test/e2e/topics-high-level.e2e.spec.ts
git commit -m "test(e2e): cover high-level topic publish and plain consume"
```

---

## Self-Review

- **Spec coverage (in scope):** §4.1 — Tasks 1–2; §4.2 plain publish/writer — Tasks 4–5, 8; §4.3 — Task 6; §4.4 plain consumer — Tasks 6–8; §5.1 — Tasks 6–7; §12 unit/scripted/e2e — Tasks 1–9.
- **Out of scope, separate plans:** §4.5 subscribe, §5.2 tx consumer, §6 Nest workers, §14 docs/migration.
- **Placeholders:** нет; все шаги содержат код или точную команду.
- **Type consistency:** `YdbPublishStatus/Aggregate/Ticket/Sequencing`, `PlainTopicWriter`, `SdkReaderLike`, `SdkMessageLike`, `YdbConsumerHandle` используются согласованно; `trx` в plain-опциях — `never`.
- **Known risk:** точные типы `TopicMessage.createdAt` (number) и `commit` (union) скрыты адаптером `reader-adapter.ts`; при изменении SDK правится один файл.
