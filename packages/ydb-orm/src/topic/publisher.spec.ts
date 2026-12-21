import { describe, it, expect } from '@jest/globals';
import type { StandardSchemaV1 } from '@standard-schema/spec';
import { defineTopic } from './topic-definition.js';
import {
  createPlainWriter,
  publishManyTopic,
  publishManyTopicTrx,
  publishTopic,
  publishTopicTrx,
  type PlainTopicWriter,
  type SdkTxWriterFactory,
  type SdkWriterFactory,
} from './publisher.js';
import {
  PublishAcknowledgementError,
  MissingSequenceNumberError,
  DuplicateSequenceNumberError,
  ProducerOwnershipError,
  SchemaValidationError,
  MixedSequencingError,
} from './errors.js';
import {
  TOPIC_MESSAGE_GROUP_MAX_LENGTH,
  TopicMessageGroupError,
} from './message-group.js';

type AckStatus = 'skipped' | 'written' | 'writtenInTx';

function fakeFactory(status: AckStatus = 'written', autoAck = true) {
  const writes: Array<{ seqNo: bigint; payload: Uint8Array }> = [];
  const flushSignals: Array<AbortSignal | undefined> = [];
  const closeSignals: Array<AbortSignal | undefined> = [];
  const options: Array<Parameters<SdkWriterFactory>[0]> = [];
  let ack: (seqNo: bigint, status?: AckStatus) => void = () => undefined;
  let next = 0n;
  let closed = false;
  const factory: SdkWriterFactory = (writerOptions) => {
    options.push(writerOptions);
    ack = writerOptions.onAck ?? (() => undefined);
    return {
      write(payload, extra) {
        const seqNo = extra?.seqNo ?? ++next;
        writes.push({ seqNo, payload });
        if (autoAck) queueMicrotask(() => ack(seqNo, status));
        return seqNo;
      },
      flush(signal?: AbortSignal) {
        flushSignals.push(signal);
        return Promise.resolve(writes.at(-1)?.seqNo);
      },
      close(signal?: AbortSignal) {
        closeSignals.push(signal);
        closed = true;
        return Promise.resolve();
      },
    };
  };
  return {
    factory,
    writes,
    flushSignals,
    closeSignals,
    options,
    ack: (seqNo: bigint, status: AckStatus = 'written') => ack(seqNo, status),
    isClosed: () => closed,
  };
}

function fakeTxFactory(returnSeqNo: boolean = true) {
  const writes: Array<{
    payload: Uint8Array;
    extra?: {
      seqNo?: bigint;
      createdAt?: Date;
      metadataItems?: Record<string, Uint8Array>;
    };
  }> = [];
  const flushes: number[] = [];
  const options: Array<Parameters<SdkTxWriterFactory>[0]> = [];
  let next = 0n;
  const factory: SdkTxWriterFactory = (writerOptions) => {
    options.push(writerOptions);
    return {
      write(payload, extra) {
        writes.push({ payload, extra });
        const seqNo = extra?.seqNo ?? ++next;
        // A real SDK reports a bigint; the no-seqNo writer models one that does
        // not, so the staged result must omit the field.
        return (returnSeqNo ? seqNo : undefined) as unknown as bigint;
      },
      flush() {
        flushes.push(writes.length);
        return Promise.resolve(undefined);
      },
    };
  };
  return { factory, writes, flushes, options };
}

const topic = defineTopic<{ id: string }>({ path: '/local/news' });

const validatedTopic = defineTopic<{ id: string }>({
  path: '/local/validated',
  schema: {
    '~standard': {
      version: 1,
      vendor: 'test',
      validate: (value) =>
        typeof value === 'object' &&
        value !== null &&
        (value as { id?: unknown }).id !== 'bad'
          ? { value: value as { id: string } }
          : { issues: [{ message: 'invalid' }] },
    },
  } satisfies StandardSchemaV1<{ id: string }>,
});

describe('plain typed writer', () => {
  it('encodes, tracks acks and returns a ticket', async () => {
    const db = fakeFactory();
    const writer = createPlainWriter(topic, 'default', db.factory, {});
    const ticket = writer.write({ id: '1' });
    expect(ticket.seqNo).toBe(1n);
    expect(JSON.parse(new TextDecoder().decode(db.writes[0].payload))).toEqual({
      id: '1',
    });
    expect(await writer.flush()).toEqual({
      status: 'aggregate',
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
      status: 'aggregate',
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

  it('keeps claim namespaces separate for ambiguous connection/producer pairs', async () => {
    const db = fakeFactory('written', false);
    const first = createPlainWriter(topic, 'conn', db.factory, {
      sequencing: 'manual',
      producer: 'x\u0000y',
    });
    first.write({ id: '1' }, { seqNo: 5n });
    // Same delimiter-joined key ("conn\0x\0y") but a different nested pair.
    const second = createPlainWriter(topic, 'conn\u0000x', db.factory, {
      sequencing: 'manual',
      producer: 'y',
    });
    expect(() => second.write({ id: '2' }, { seqNo: 5n })).not.toThrow();
    await first.close().catch(() => undefined);
    await second.close().catch(() => undefined);
  });

  it('drain flushes without collecting pending results', async () => {
    const db = fakeFactory('written', false);
    const writer = createPlainWriter(topic, 'default', db.factory, {
      sequencing: 'manual',
      producer: 'p1',
    });
    writer.write({ id: '1' }, { seqNo: 5n });
    db.ack(5n, 'written');
    expect(writer.outstanding).toBe(1);

    await expect(writer.drain()).resolves.toBeUndefined();
    expect(db.flushSignals).toHaveLength(1);

    // The owner still observes its own result after the shutdown drain.
    expect(writer.outstanding).toBe(1);
    await expect(writer.flush()).resolves.toEqual([
      { seqNo: 5n, status: 'written' },
    ]);
    expect(writer.outstanding).toBe(0);
    await writer.close();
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

  it('releases producer ownership when the SDK factory throws', async () => {
    const failing: SdkWriterFactory = () => {
      throw new Error('factory failed');
    };
    expect(() =>
      createPlainWriter(topic, 'default', failing, { producer: 'p1' }),
    ).toThrow('factory failed');
    const db = fakeFactory();
    const writer = createPlainWriter(topic, 'default', db.factory, {
      producer: 'p1',
    });
    await writer.close();
  });

  it('does not let a late ACK from a closed writer release the successor claim', async () => {
    const acks: Array<(seqNo: bigint, status?: AckStatus) => void> = [];
    const factory: SdkWriterFactory = (options) => {
      acks.push((seqNo, status) => options.onAck?.(seqNo, status));
      return {
        write(_payload, extra) {
          return extra?.seqNo ?? 1n;
        },
        flush() {
          return Promise.resolve(undefined);
        },
        close() {
          return Promise.resolve();
        },
      };
    };
    const first = createPlainWriter(topic, 'default', factory, {
      sequencing: 'manual',
      producer: 'p1',
    });
    first.write({ id: '1' }, { seqNo: 5n });
    await first.close().catch(() => undefined);
    const second = createPlainWriter(topic, 'default', factory, {
      sequencing: 'manual',
      producer: 'p1',
    });
    second.write({ id: '2' }, { seqNo: 5n });
    acks[0](5n, 'written'); // late ACK from the closed writer
    expect(() => second.write({ id: '3' }, { seqNo: 5n })).toThrow(
      DuplicateSequenceNumberError,
    );
    await second.close().catch(() => undefined);
  });

  it('keeps distinct results when a seqNo is reused after its ACK', async () => {
    const db = fakeFactory('written', false);
    const writer = createPlainWriter(topic, 'default', db.factory, {
      sequencing: 'manual',
      producer: 'p1',
    });
    writer.write({ id: '1' }, { seqNo: 5n });
    db.ack(5n, 'written');
    writer.write({ id: '2' }, { seqNo: 5n });
    db.ack(5n, 'skipped');
    expect(await writer.flush()).toEqual([
      { seqNo: 5n, status: 'written' },
      { seqNo: 5n, status: 'skipped' },
    ]);
    await writer.close();
  });

  it('rejects a duplicate in-flight seqNo without a producer', async () => {
    const db = fakeFactory('written', false);
    const writer = createPlainWriter(topic, 'default', db.factory, {
      sequencing: 'manual',
    });
    writer.write({ id: '1' }, { seqNo: 5n });
    expect(() => writer.write({ id: '2' }, { seqNo: 5n })).toThrow(
      DuplicateSequenceNumberError,
    );
    await writer.close().catch(() => undefined);
  });

  it('records an ACK delivered synchronously by sdk.write()', async () => {
    const factory: SdkWriterFactory = (options) => ({
      write(_payload, extra) {
        const seqNo = extra?.seqNo ?? 1n;
        options.onAck?.(seqNo, 'written');
        return seqNo;
      },
      flush() {
        return Promise.resolve(undefined);
      },
      close() {
        return Promise.resolve();
      },
    });
    const writer = createPlainWriter(topic, 'default', factory, {
      sequencing: 'manual',
    });
    writer.write({ id: '1' }, { seqNo: 3n });
    expect(await writer.flush()).toEqual([{ seqNo: 3n, status: 'written' }]);
    await writer.close();
  });

  it('tears down once and returns the same close promise', async () => {
    const db = fakeFactory();
    const writer = createPlainWriter(topic, 'default', db.factory, {});
    const first = writer.close();
    expect(() => writer.write({ id: '1' })).toThrow(/closing/);
    const second = writer.close();
    expect(second).toBe(first);
    await Promise.all([first, second]);
    expect(db.closeSignals).toHaveLength(1);
  });

  it('forwards the exact signal to SDK flush and close', async () => {
    const db = fakeFactory();
    const writer = createPlainWriter(topic, 'default', db.factory, {});
    const controller = new AbortController();
    writer.write({ id: '1' });
    await writer.flush(controller.signal);
    expect(db.flushSignals.at(-1)).toBe(controller.signal);
    await writer.close(controller.signal);
    expect(db.closeSignals.at(-1)).toBe(controller.signal);
  });

  it('releases ownership when close is aborted', async () => {
    const db = fakeFactory();
    const writer = createPlainWriter(topic, 'default', db.factory, {
      producer: 'p1',
    });
    const controller = new AbortController();
    controller.abort();
    await expect(writer.close(controller.signal)).rejects.toThrow();
    expect(db.closeSignals).toHaveLength(1); // SDK close still ran
    const retry = createPlainWriter(topic, 'default', db.factory, {
      producer: 'p1',
    });
    await retry.close();
  });

  it('releases producer ownership even when sdk.close() throws', async () => {
    const factory: SdkWriterFactory = () => ({
      write(_payload, extra) {
        return extra?.seqNo ?? 1n;
      },
      flush() {
        return Promise.resolve(undefined);
      },
      close() {
        return Promise.reject(new Error('close failed'));
      },
    });
    const writer = createPlainWriter(topic, 'default', factory, {
      producer: 'p1',
    });
    await expect(writer.close()).rejects.toThrow('close failed');
    const db = fakeFactory();
    const retry = createPlainWriter(topic, 'default', db.factory, {
      producer: 'p1',
    });
    await retry.close();
  });

  it('rejects reusing an unacknowledged seqNo without a producer', async () => {
    const db = fakeFactory('written', false);
    const writer = createPlainWriter(topic, 'default', db.factory, {
      sequencing: 'manual',
    });
    writer.write({ id: '1' }, { seqNo: 5n });
    await expect(writer.flush()).rejects.toBeInstanceOf(
      PublishAcknowledgementError,
    );
    expect(() => writer.write({ id: '2' }, { seqNo: 5n })).toThrow(
      DuplicateSequenceNumberError,
    );
    db.ack(5n);
    writer.write({ id: '3' }, { seqNo: 5n });
    db.ack(5n, 'skipped');
    expect(await writer.flush()).toEqual([{ seqNo: 5n, status: 'skipped' }]);
    await writer.close();
  });

  it('keeps the closing state when SDK flush reenters close() and write()', async () => {
    const holder: { writer?: PlainTopicWriter<{ id: string }> } = {};
    let reentrantClose: Promise<void> | undefined;
    let writeError: unknown;
    const factory: SdkWriterFactory = (_options) => ({
      write(_payload, extra) {
        return extra?.seqNo ?? 1n;
      },
      flush() {
        reentrantClose = holder.writer?.close();
        try {
          holder.writer?.write({ id: 'x' });
        } catch (error) {
          writeError = error;
        }
        return Promise.resolve(undefined);
      },
      close() {
        return Promise.resolve();
      },
    });
    const writer = createPlainWriter(topic, 'default', factory, {});
    holder.writer = writer;
    const closing = writer.close();
    await closing;
    expect(reentrantClose).toBe(closing);
    expect(writeError).toBeInstanceOf(Error);
    expect((writeError as Error).message).toMatch(/closing/);
  });

  it.each(['before', 'after'])(
    'does not reuse an ACK delivered %s sdk.write() throws',
    async (ackTiming) => {
      let failNext = true;
      const factory: SdkWriterFactory = (options) => ({
        write(_payload, extra) {
          const seqNo = extra?.seqNo ?? 1n;
          if (!failNext) return seqNo;
          failNext = false;
          const ack = () => options.onAck?.(seqNo, 'written');
          if (ackTiming === 'before') ack();
          else queueMicrotask(ack);
          throw new Error('write failed');
        },
        flush() {
          return Promise.resolve(undefined);
        },
        close() {
          return Promise.resolve();
        },
      });
      const writer = createPlainWriter(topic, 'default', factory, {
        sequencing: 'manual',
      });
      expect(() => writer.write({ id: '1' }, { seqNo: 5n })).toThrow(
        'write failed',
      );
      await Promise.resolve();
      writer.write({ id: '2' }, { seqNo: 5n });
      await expect(writer.flush()).rejects.toBeInstanceOf(
        PublishAcknowledgementError,
      );
      await writer.close().catch(() => undefined);
    },
  );

  it('keeps the outer ACK when a nested write fails validation', async () => {
    const holder: { writer?: PlainTopicWriter<{ id: string }> } = {};
    let innerError: unknown;
    const factory: SdkWriterFactory = (options) => ({
      write(_payload, extra) {
        const seqNo = extra?.seqNo ?? 1n;
        options.onAck?.(seqNo, 'written');
        try {
          holder.writer?.write({ id: 'bad' });
        } catch (error) {
          innerError = error;
        }
        return seqNo;
      },
      flush() {
        return Promise.resolve(undefined);
      },
      close() {
        return Promise.resolve();
      },
    });
    const writer = createPlainWriter(validatedTopic, 'default', factory, {});
    holder.writer = writer;
    expect(writer.write({ id: 'ok' })).toEqual({ seqNo: 1n });
    expect(innerError).toBeInstanceOf(SchemaValidationError);
    expect(await writer.flush()).toEqual({
      status: 'aggregate',
      acknowledged: 1,
      skipped: 0,
      indeterminate: 0,
    });
    await writer.close();
  });

  it.each([false, true])(
    'routes an outer ACK delivered during a nested SDK write (nested write throws: %s)',
    async (nestedThrows) => {
      const factory: SdkWriterFactory = (options) => ({
        write(_payload, extra) {
          if (extra?.seqNo === 1n) {
            const writeNested = () =>
              writer.write({ id: 'nested' }, { seqNo: 2n });
            if (nestedThrows) {
              expect(writeNested).toThrow('nested write failed');
            } else {
              expect(writeNested()).toEqual({ seqNo: 2n });
            }
            return 1n;
          }
          options.onAck?.(1n, 'written');
          options.onAck?.(2n, 'skipped');
          if (nestedThrows) throw new Error('nested write failed');
          return 2n;
        },
        flush() {
          return Promise.resolve(undefined);
        },
        close() {
          return Promise.resolve();
        },
      });
      const writer = createPlainWriter(topic, 'default', factory, {
        sequencing: 'manual',
      });
      expect(writer.write({ id: 'outer' }, { seqNo: 1n })).toEqual({
        seqNo: 1n,
      });
      await expect(writer.flush()).resolves.toEqual(
        nestedThrows
          ? [{ seqNo: 1n, status: 'written' }]
          : [
              { seqNo: 2n, status: 'skipped' },
              { seqNo: 1n, status: 'written' },
            ],
      );
      await writer.close();
    },
  );
});

describe('publish and publishMany', () => {
  it('auto publish returns an aggregate', async () => {
    const db = fakeFactory();
    expect(
      await publishTopic(topic, 'default', db.factory, { id: '1' }),
    ).toEqual({
      status: 'aggregate',
      acknowledged: 1,
      skipped: 0,
      indeterminate: 0,
    });
  });

  it('manual publish returns the single entry result', async () => {
    const db = fakeFactory();
    expect(
      await publishTopic(
        topic,
        'default',
        db.factory,
        { id: '1' },
        { seqNo: 3n },
      ),
    ).toEqual({ seqNo: 3n, status: 'written' });
  });

  it('empty manual batch returns [] without I/O; empty auto returns zero aggregate', async () => {
    const db = fakeFactory();
    let factoryCalls = 0;
    const factory: SdkWriterFactory = (options) => {
      factoryCalls++;
      return db.factory(options);
    };
    expect(
      await publishManyTopic(topic, 'default', factory, [], {
        sequencing: 'manual',
      }),
    ).toEqual([]);
    expect(await publishManyTopic(topic, 'default', factory, [], {})).toEqual({
      status: 'aggregate',
      acknowledged: 0,
      skipped: 0,
      indeterminate: 0,
    });
    expect(db.writes).toHaveLength(0);
    expect(factoryCalls).toBe(0);
  });

  it('matches late acks by write order when auto write() returns the pre-init guess', async () => {
    let releaseFlush!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFlush = resolve;
    });
    let ack: ((seqNo: bigint, status?: AckStatus) => void) | undefined;
    const factory: SdkWriterFactory = (options) => {
      ack = (seqNo, status) => options.onAck?.(seqNo, status);
      return {
        write() {
          // Both writes happen before the session is initialized: the SDK
          // returns the placeholder 1n for each.
          return 1n;
        },
        async flush() {
          ack?.(1n, 'written');
          ack?.(2n, 'written');
          await gate;
          return 2n;
        },
        close() {
          return Promise.resolve();
        },
      };
    };
    const writer = createPlainWriter(topic, 'default', factory, {});
    writer.write({ id: '1' });
    writer.write({ id: '2' });
    const flushing = writer.flush();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const entries = (
      writer as unknown as {
        entries: Array<{ seqNo: bigint; status?: string }>;
      }
    ).entries;
    expect(entries.map((entry) => entry.seqNo)).toEqual([1n, 2n]);
    expect(entries.map((entry) => entry.status)).toEqual([
      'written',
      'written',
    ]);
    releaseFlush();
    await expect(flushing).resolves.toEqual({
      status: 'aggregate',
      acknowledged: 2,
      skipped: 0,
      indeterminate: 0,
    });
  });

  it('matches a batch of acks delivered during the next write', async () => {
    let writes = 0;
    const factory: SdkWriterFactory = (options) => ({
      write() {
        writes++;
        if (writes === 2) {
          // The SDK emits the in-flight prefix in message order, all at once.
          options.onAck?.(1n, 'written');
          options.onAck?.(2n, 'skipped');
        }
        return 1n;
      },
      flush() {
        return Promise.resolve(2n);
      },
      close() {
        return Promise.resolve();
      },
    });
    const writer = createPlainWriter(topic, 'default', factory, {});
    writer.write({ id: '1' });
    writer.write({ id: '2' });
    const entries = (
      writer as unknown as {
        entries: Array<{ seqNo: bigint; status?: string }>;
      }
    ).entries;
    expect(entries.map((entry) => entry.seqNo)).toEqual([1n, 2n]);
    expect(entries.map((entry) => entry.status)).toEqual([
      'written',
      'skipped',
    ]);
    await expect(writer.flush()).resolves.toEqual({
      status: 'aggregate',
      acknowledged: 1,
      skipped: 1,
      indeterminate: 0,
    });
  });

  it('does not register guessed auto seqNos as producer claims', async () => {
    const factory: SdkWriterFactory = (options) => ({
      write() {
        return 1n;
      },
      flush() {
        options.onAck?.(1n, 'written');
        options.onAck?.(2n, 'written');
        return Promise.resolve(2n);
      },
      close() {
        return Promise.resolve();
      },
    });
    for (let run = 0; run < 2; run += 1) {
      await expect(
        publishManyTopic(
          topic,
          'default',
          factory,
          [{ value: { id: '1' } }, { value: { id: '2' } }],
          { producer: 'p1' },
        ),
      ).resolves.toEqual({
        status: 'aggregate',
        acknowledged: 2,
        skipped: 0,
        indeterminate: 0,
      });
    }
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

  it('stages a single value in a transaction writer and flushes once', async () => {
    const db = fakeTxFactory();
    await expect(
      publishTopicTrx(topic, db.factory, { id: '1' }),
    ).resolves.toEqual({ status: 'staged' });
    expect(db.writes).toHaveLength(1);
    expect(JSON.parse(new TextDecoder().decode(db.writes[0].payload))).toEqual({
      id: '1',
    });
    expect(db.flushes).toEqual([1]);
  });

  it('omits seqNo when the transaction writer does not report one', async () => {
    const db = fakeTxFactory(false);
    await expect(
      publishTopicTrx(topic, db.factory, { id: '1' }),
    ).resolves.toEqual({ status: 'staged' });
  });

  it('stages a batch in order with one flush at the end', async () => {
    const db = fakeTxFactory();
    await expect(
      publishManyTopicTrx(topic, db.factory, [
        { value: { id: '1' } },
        { value: { id: '2' } },
      ]),
    ).resolves.toEqual([{ status: 'staged' }, { status: 'staged' }]);
    expect(db.flushes).toEqual([2]);
  });

  it('stages a manual batch and validates all-or-none sequencing', async () => {
    const db = fakeTxFactory();
    await expect(
      publishManyTopicTrx(
        topic,
        db.factory,
        [
          { value: { id: '1' }, seqNo: 5n },
          { value: { id: '2' }, seqNo: 6n },
        ],
        { sequencing: 'manual' },
      ),
    ).resolves.toEqual([
      { seqNo: 5n, status: 'staged' },
      { seqNo: 6n, status: 'staged' },
    ]);
    expect(db.writes.map((write) => write.extra?.seqNo)).toEqual([5n, 6n]);

    await expect(
      publishManyTopicTrx(
        topic,
        db.factory,
        [{ value: { id: '1' } }, { value: { id: '2' }, seqNo: 2n }] as never,
        {},
      ),
    ).rejects.toBeInstanceOf(MixedSequencingError);
  });

  it('returns an empty staged batch without creating a writer', async () => {
    let factoryCalls = 0;
    const factory: SdkTxWriterFactory = () => {
      factoryCalls++;
      return fakeTxFactory().factory({ topic: topic.path });
    };
    await expect(publishManyTopicTrx(topic, factory, [])).resolves.toEqual([]);
    expect(factoryCalls).toBe(0);
  });

  it('validates a staged value before creating the transaction writer', async () => {
    let factoryCalls = 0;
    const factory: SdkTxWriterFactory = () => {
      factoryCalls++;
      return fakeTxFactory().factory({ topic: topic.path });
    };
    await expect(
      publishTopicTrx(validatedTopic, factory, { id: 'bad' }),
    ).rejects.toBeInstanceOf(SchemaValidationError);
    expect(factoryCalls).toBe(0);
  });

  it('validates a publish value before creating the SDK writer', async () => {
    let factoryCalls = 0;
    const factory: SdkWriterFactory = (options) => {
      factoryCalls++;
      return fakeFactory().factory(options);
    };
    await expect(
      publishTopic(validatedTopic, 'default', factory, { id: 'bad' }),
    ).rejects.toBeInstanceOf(SchemaValidationError);
    expect(factoryCalls).toBe(0);
  });

  it('validates every batch entry before creating the SDK writer', async () => {
    let factoryCalls = 0;
    const factory: SdkWriterFactory = (options) => {
      factoryCalls++;
      return fakeFactory().factory(options);
    };
    await expect(
      publishManyTopic(validatedTopic, 'default', factory, [
        { value: { id: 'ok' } },
        { value: { id: 'bad' } },
      ]),
    ).rejects.toBeInstanceOf(SchemaValidationError);
    expect(factoryCalls).toBe(0);
  });

  it('releases producer ownership after a successful publish', async () => {
    const db = fakeFactory();
    await publishTopic(
      topic,
      'default',
      db.factory,
      { id: '1' },
      { producer: 'p1' },
    );
    await expect(
      publishTopic(
        topic,
        'default',
        db.factory,
        { id: '2' },
        { producer: 'p1' },
      ),
    ).resolves.toEqual({
      status: 'aggregate',
      acknowledged: 1,
      skipped: 0,
      indeterminate: 0,
    });
  });

  it('publishes a non-empty auto batch in order as an aggregate', async () => {
    const db = fakeFactory();
    const result = await publishManyTopic(
      topic,
      'default',
      db.factory,
      [{ value: { id: '1' } }, { value: { id: '2' } }],
      {},
    );
    expect(result).toEqual({
      status: 'aggregate',
      acknowledged: 2,
      skipped: 0,
      indeterminate: 0,
    });
    expect(db.writes.map((write) => write.seqNo)).toEqual([1n, 2n]);
    expect(
      db.writes.map((write) =>
        JSON.parse(new TextDecoder().decode(write.payload)),
      ),
    ).toEqual([{ id: '1' }, { id: '2' }]);
  });

  it('publishes a non-empty manual batch in order as per-entry results', async () => {
    const db = fakeFactory();
    const result = await publishManyTopic(
      topic,
      'default',
      db.factory,
      [
        { value: { id: '1' }, seqNo: 4n },
        { value: { id: '2' }, seqNo: 9n },
      ],
      { sequencing: 'manual' },
    );
    expect(result).toEqual([
      { seqNo: 4n, status: 'written' },
      { seqNo: 9n, status: 'written' },
    ]);
    expect(db.writes.map((write) => write.seqNo)).toEqual([4n, 9n]);
  });

  it('merges metadata and lets per-entry createdAt and metadata win over options', async () => {
    const batchCreatedAt = new Date('2026-01-01T00:00:00.000Z');
    const entryCreatedAt = new Date('2026-02-02T00:00:00.000Z');
    const captured: Array<{
      seqNo: bigint;
      createdAt?: Date;
      metadataItems?: Record<string, Uint8Array>;
    }> = [];
    const factory: SdkWriterFactory = (options) => {
      let next = 0n;
      return {
        write(_payload, extra) {
          const seqNo = extra?.seqNo ?? ++next;
          captured.push({
            seqNo,
            createdAt: extra?.createdAt,
            metadataItems: extra?.metadataItems,
          });
          queueMicrotask(() => options.onAck?.(seqNo, 'written'));
          return seqNo;
        },
        flush() {
          return Promise.resolve(undefined);
        },
        close() {
          return Promise.resolve();
        },
      };
    };
    await publishManyTopic(
      topic,
      'default',
      factory,
      [
        { value: { id: '1' }, metadata: { 'x-entry': 'entry-1' } },
        { value: { id: '2' }, createdAt: entryCreatedAt },
      ],
      {
        metadata: { 'x-batch': 'batch', 'x-entry': 'batch' },
        createdAt: batchCreatedAt,
      },
    );
    const text = (bytes: Uint8Array | undefined) =>
      bytes === undefined ? undefined : new TextDecoder().decode(bytes);
    expect(captured[0].createdAt).toBe(batchCreatedAt);
    expect(text(captured[0].metadataItems?.['x-batch'])).toBe('batch');
    expect(text(captured[0].metadataItems?.['x-entry'])).toBe('entry-1');
    expect(text(captured[0].metadataItems?.['content-type'])).toBe(
      'application/json',
    );
    expect(captured[1].createdAt).toBe(entryCreatedAt);
    expect(text(captured[1].metadataItems?.['x-batch'])).toBe('batch');
    // Batch metadata applies to every entry; only the colliding key is overridden.
    expect(text(captured[1].metadataItems?.['x-entry'])).toBe('batch');
  });

  it('preserves the publish error when cleanup also fails and releases the producer', async () => {
    const publishError = new Error('flush failed');
    const cleanupError = new Error('close failed');
    const factory: SdkWriterFactory = () => ({
      write(_payload, extra) {
        return extra?.seqNo ?? 1n;
      },
      flush() {
        return Promise.reject(publishError);
      },
      close() {
        return Promise.reject(cleanupError);
      },
    });
    const publishing = publishTopic(
      topic,
      'default',
      factory,
      { id: '1' },
      { producer: 'p1' },
    );
    await expect(publishing).rejects.toBe(publishError);
    await expect(publishing).rejects.toMatchObject({ cause: cleanupError });
    const retry = createPlainWriter(topic, 'default', fakeFactory().factory, {
      producer: 'p1',
    });
    await retry.close();
  });

  it('keeps the primary error when its cause getter throws and cleanup also fails', async () => {
    const publishError = new Error('flush failed');
    Object.defineProperty(publishError, 'cause', {
      get() {
        throw new Error('cause getter failed');
      },
      configurable: true,
    });
    const cleanupError = new Error('close failed');
    const factory: SdkWriterFactory = () => ({
      write(_payload, extra) {
        return extra?.seqNo ?? 1n;
      },
      flush() {
        return Promise.reject(publishError);
      },
      close() {
        return Promise.reject(cleanupError);
      },
    });
    const publishing = publishTopic(
      topic,
      'default',
      factory,
      { id: '1' },
      { producer: 'p1' },
    );
    await expect(publishing).rejects.toBe(publishError);
    const retry = createPlainWriter(topic, 'default', fakeFactory().factory, {
      producer: 'p1',
    });
    await retry.close();
  });

  it('flushes the accepted prefix when a later entry fails (a batch is not atomic)', async () => {
    const writeError = new Error('second write failed');
    const writes: bigint[] = [];
    let flushes = 0;
    let closes = 0;
    const factory: SdkWriterFactory = (options) => ({
      write(_payload, extra) {
        if (writes.length === 1) throw writeError;
        const seqNo = extra?.seqNo ?? 1n;
        writes.push(seqNo);
        queueMicrotask(() => options.onAck?.(seqNo, 'written'));
        return seqNo;
      },
      flush() {
        flushes++;
        return Promise.resolve(writes.at(-1));
      },
      close() {
        closes++;
        return Promise.resolve();
      },
    });
    await expect(
      publishManyTopic(
        topic,
        'default',
        factory,
        [{ value: { id: '1' } }, { value: { id: '2' } }],
        { producer: 'p1' },
      ),
    ).rejects.toBe(writeError);
    expect(writes).toEqual([1n]);
    expect(flushes).toBe(1);
    expect(closes).toBe(1);
    const retry = createPlainWriter(topic, 'default', fakeFactory().factory, {
      producer: 'p1',
    });
    await retry.close();
  });
});

describe('messageGroupId', () => {
  it('defaults the writer producer to the group', async () => {
    const db = fakeFactory();
    const writer = createPlainWriter(topic, 'default', db.factory, {
      messageGroupId: 'group-writer',
    });
    expect(db.options).toHaveLength(1);
    expect(db.options[0]).toMatchObject({
      producer: 'group-writer',
      messageGroupId: 'group-writer',
    });
    await writer.close();
  });

  it('defaults the producer of a one-shot publish', async () => {
    const db = fakeFactory();
    await publishTopic(
      topic,
      'default',
      db.factory,
      { id: '1' },
      {
        messageGroupId: 'group-publish',
      },
    );
    expect(db.options).toHaveLength(1);
    expect(db.options[0]).toMatchObject({
      producer: 'group-publish',
      messageGroupId: 'group-publish',
    });
  });

  it('defaults the producer once per publishMany writer, not per message', async () => {
    const db = fakeFactory();
    await publishManyTopic(
      topic,
      'default',
      db.factory,
      [{ value: { id: '1' } }, { value: { id: '2' } }, { value: { id: '3' } }],
      { messageGroupId: 'group-batch' },
    );
    expect(db.options).toHaveLength(1);
    expect(db.options[0]).toMatchObject({
      producer: 'group-batch',
      messageGroupId: 'group-batch',
    });
    expect(db.writes).toHaveLength(3);
  });

  it('defaults the producer of a staged publish and publishMany', async () => {
    const single = fakeTxFactory();
    await publishTopicTrx(
      topic,
      single.factory,
      { id: '1' },
      {
        messageGroupId: 'group-trx-single',
      },
    );
    expect(single.options).toHaveLength(1);
    expect(single.options[0]).toMatchObject({
      producer: 'group-trx-single',
      messageGroupId: 'group-trx-single',
    });

    const batch = fakeTxFactory();
    await publishManyTopicTrx(
      topic,
      batch.factory,
      [{ value: { id: '1' } }, { value: { id: '2' } }],
      { messageGroupId: 'group-trx-batch' },
    );
    expect(batch.options).toHaveLength(1);
    expect(batch.options[0]).toMatchObject({
      producer: 'group-trx-batch',
      messageGroupId: 'group-trx-batch',
    });
  });

  it('accepts an explicit producer equal to the group', async () => {
    const db = fakeFactory();
    await publishTopic(
      topic,
      'default',
      db.factory,
      { id: '1' },
      {
        producer: 'group-equal',
        messageGroupId: 'group-equal',
      },
    );
    expect(db.options[0]).toMatchObject({
      producer: 'group-equal',
      messageGroupId: 'group-equal',
    });
  });

  it('rejects a producer that differs from the group before any side effect', async () => {
    let factoryCalls = 0;
    const factory: SdkWriterFactory = (options) => {
      factoryCalls++;
      return fakeFactory().factory(options);
    };
    await expect(
      publishTopic(
        topic,
        'default',
        factory,
        { id: '1' },
        {
          producer: 'p1',
          messageGroupId: 'group-mismatch',
        },
      ),
    ).rejects.toMatchObject({
      name: 'TopicMessageGroupError',
      code: 'TOPIC_MESSAGE_GROUP_CONFLICT',
    });
    expect(factoryCalls).toBe(0);
    // No producer claim was taken before the conflict.
    const writer = createPlainWriter(topic, 'default', fakeFactory().factory, {
      producer: 'p1',
    });
    await writer.close();
  });

  it('rejects a mismatched staged pair before the transaction writer', async () => {
    let factoryCalls = 0;
    const factory: SdkTxWriterFactory = () => {
      factoryCalls++;
      return fakeTxFactory().factory({ topic: topic.path });
    };
    await expect(
      publishTopicTrx(
        topic,
        factory,
        { id: '1' },
        {
          producer: 'p1',
          messageGroupId: 'group-trx-mismatch',
        },
      ),
    ).rejects.toBeInstanceOf(TopicMessageGroupError);
    await expect(
      publishManyTopicTrx(topic, factory, [{ value: { id: '1' } }], {
        producer: 'p1',
        messageGroupId: 'group-trx-mismatch',
      }),
    ).rejects.toBeInstanceOf(TopicMessageGroupError);
    expect(factoryCalls).toBe(0);
  });

  it('keys producer claims by the resolved producer', async () => {
    const first = createPlainWriter(topic, 'default', fakeFactory().factory, {
      messageGroupId: 'group-claim-a',
    });
    const second = createPlainWriter(topic, 'default', fakeFactory().factory, {
      messageGroupId: 'group-claim-b',
    });
    // The same group is the same producer claim: a second writer conflicts.
    expect(() =>
      createPlainWriter(topic, 'default', fakeFactory().factory, {
        messageGroupId: 'group-claim-a',
      }),
    ).toThrow(ProducerOwnershipError);
    await first.close();
    await second.close();
  });

  it('releases the group producer after a one-shot publish so it can be reused', async () => {
    const db = fakeFactory();
    await publishTopic(
      topic,
      'default',
      db.factory,
      { id: '1' },
      {
        messageGroupId: 'group-reuse',
      },
    );
    await publishTopic(
      topic,
      'default',
      db.factory,
      { id: '2' },
      {
        messageGroupId: 'group-reuse',
      },
    );
    expect(db.options.map((options) => options.producer)).toEqual([
      'group-reuse',
      'group-reuse',
    ]);
  });

  it('omits both keys when the group is not provided', async () => {
    const plain = fakeFactory();
    const writer = createPlainWriter(topic, 'default', plain.factory, {});
    expect('messageGroupId' in plain.options[0]).toBe(false);
    expect('producer' in plain.options[0]).toBe(false);
    await writer.close();

    const tx = fakeTxFactory();
    await publishTopicTrx(topic, tx.factory, { id: '1' });
    expect('messageGroupId' in tx.options[0]).toBe(false);
    expect('producer' in tx.options[0]).toBe(false);
  });

  it('rejects an empty and a whitespace-only group before the SDK writer exists', async () => {
    for (const messageGroupId of ['', '   ']) {
      let factoryCalls = 0;
      const factory: SdkWriterFactory = (options) => {
        factoryCalls++;
        return fakeFactory().factory(options);
      };
      await expect(
        publishTopic(
          topic,
          'default',
          factory,
          { id: '1' },
          { messageGroupId },
        ),
      ).rejects.toMatchObject({
        name: 'TopicMessageGroupError',
        code: 'TOPIC_MESSAGE_GROUP_INVALID',
      });
      expect(factoryCalls).toBe(0);
    }
  });

  it('rejects a non-string group', async () => {
    let factoryCalls = 0;
    const factory: SdkWriterFactory = (options) => {
      factoryCalls++;
      return fakeFactory().factory(options);
    };
    await expect(
      publishTopic(
        topic,
        'default',
        factory,
        { id: '1' },
        { messageGroupId: 42 as unknown as string },
      ),
    ).rejects.toThrow('messageGroupId must be a string, got number.');
    expect(factoryCalls).toBe(0);
  });

  it('rejects a group longer than 2048 characters and accepts exactly 2048', async () => {
    const db = fakeFactory();
    expect(() =>
      createPlainWriter(topic, 'default', db.factory, {
        messageGroupId: 'x'.repeat(TOPIC_MESSAGE_GROUP_MAX_LENGTH + 1),
      }),
    ).toThrow(TopicMessageGroupError);
    expect(db.options).toHaveLength(0);

    const writer = createPlainWriter(topic, 'default', db.factory, {
      messageGroupId: 'x'.repeat(TOPIC_MESSAGE_GROUP_MAX_LENGTH),
    });
    expect(db.options[0].messageGroupId).toHaveLength(
      TOPIC_MESSAGE_GROUP_MAX_LENGTH,
    );
    expect(db.options[0].producer).toHaveLength(TOPIC_MESSAGE_GROUP_MAX_LENGTH);
    await writer.close();
  });

  it('rejects control characters', () => {
    const db = fakeFactory();
    expect(() =>
      createPlainWriter(topic, 'default', db.factory, {
        messageGroupId: 'group\u0000id',
      }),
    ).toThrow('must not contain control characters');
    expect(db.options).toHaveLength(0);
  });

  it('validates a staged group before the transaction writer exists', async () => {
    let factoryCalls = 0;
    const factory: SdkTxWriterFactory = () => {
      factoryCalls++;
      return fakeTxFactory().factory({ topic: topic.path });
    };
    await expect(
      publishTopicTrx(topic, factory, { id: '1' }, { messageGroupId: '' }),
    ).rejects.toBeInstanceOf(TopicMessageGroupError);
    await expect(
      publishManyTopicTrx(topic, factory, [{ value: { id: '1' } }], {
        messageGroupId: 'bad\u001f',
      }),
    ).rejects.toBeInstanceOf(TopicMessageGroupError);
    expect(factoryCalls).toBe(0);
  });

  it('does not claim the producer when the group is invalid', async () => {
    expect(() =>
      createPlainWriter(topic, 'default', fakeFactory().factory, {
        producer: 'p1',
        messageGroupId: '',
      }),
    ).toThrow(TopicMessageGroupError);
    const writer = createPlainWriter(topic, 'default', fakeFactory().factory, {
      producer: 'p1',
    });
    await writer.close();
  });

  it('keeps one writer and one group for the whole handle', async () => {
    const db = fakeFactory();
    const writer = createPlainWriter(topic, 'default', db.factory, {
      messageGroupId: 'group-handle',
    });
    writer.write({ id: 'a1' });
    writer.write({ id: 'a2' });
    expect(db.options).toHaveLength(1);
    await writer.flush();
    await writer.close();
  });

  it('creates one writer per publish call, each with its own group', async () => {
    const db = fakeFactory();
    await publishTopic(
      topic,
      'default',
      db.factory,
      { id: '1' },
      {
        messageGroupId: 'group-a',
      },
    );
    await publishTopic(
      topic,
      'default',
      db.factory,
      { id: '2' },
      {
        messageGroupId: 'group-b',
      },
    );
    expect(db.options.map((options) => options.messageGroupId)).toEqual([
      'group-a',
      'group-b',
    ]);
    expect(db.options.map((options) => options.producer)).toEqual([
      'group-a',
      'group-b',
    ]);
  });
});
