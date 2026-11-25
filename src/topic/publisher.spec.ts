import { describe, it, expect } from '@jest/globals';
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
      flush() {
        return Promise.resolve(writes.at(-1)?.seqNo);
      },
      close() {
        closed = true;
        return Promise.resolve();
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
});
