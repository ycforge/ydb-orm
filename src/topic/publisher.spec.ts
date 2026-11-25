import { describe, it, expect } from '@jest/globals';
import type { StandardSchemaV1 } from '@standard-schema/spec';
import { defineTopic } from './topic-definition.js';
import {
  createPlainWriter,
  type PlainTopicWriter,
  type SdkWriterFactory,
} from './publisher.js';
import {
  PublishAcknowledgementError,
  MissingSequenceNumberError,
  DuplicateSequenceNumberError,
  ProducerOwnershipError,
  SchemaValidationError,
} from './errors.js';

type AckStatus = 'skipped' | 'written' | 'writtenInTx';

function fakeFactory(status: AckStatus = 'written', autoAck = true) {
  const writes: Array<{ seqNo: bigint; payload: Uint8Array }> = [];
  const flushSignals: Array<AbortSignal | undefined> = [];
  const closeSignals: Array<AbortSignal | undefined> = [];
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
    ack: (seqNo: bigint, status: AckStatus = 'written') => ack(seqNo, status),
    isClosed: () => closed,
  };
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
