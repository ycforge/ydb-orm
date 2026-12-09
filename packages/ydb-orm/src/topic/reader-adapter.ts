import type { TopicMessage } from '@ydbjs/topic/message';
import type {
  SdkMessageLike,
  SdkReaderLike,
  SdkTxReaderLike,
} from './consumer.js';
import type { YdbTopicReader, YdbTopicTxReader } from './sdk-facade.js';

/**
 * Adapts a plain SDK reader to the consumer's reader contract: API-level
 * messages are mapped to the minimal shape the loop needs, `createdAt` (ms
 * since epoch in the SDK) becomes a `Date`, and the reader commit union is
 * narrowed to the batch form.
 */
export function adaptPlainReader(reader: YdbTopicReader): SdkReaderLike {
  if (!('commit' in reader)) {
    throw new Error(
      'Transactional topic readers are not part of the plain consumer.',
    );
  }
  // Commit validates the SDK message itself (TopicMessage.alive), so the
  // reduced consumer shape must be mapped back to the original object: casting
  // a wrapper to TopicMessage makes the SDK reject it as a dead message.
  const originals = new WeakMap<object, TopicMessage>();
  return {
    async *read(options) {
      for await (const batch of reader.read(options)) {
        yield batch.map((message: TopicMessage): SdkMessageLike => {
          const adapted: SdkMessageLike = {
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
          };
          originals.set(adapted, message);
          return adapted;
        });
      }
    },
    commit: (messages) => {
      const sdkMessages = messages.map((message) => {
        const original = originals.get(message);
        if (!original)
          throw new Error(
            'Cannot commit a topic message that was not read by this reader.',
          );
        return original;
      });
      return reader.commit(sdkMessages);
    },
    close: () => reader.close(),
  };
}

/**
 * Adapts an SDK transaction reader: the same message mapping as the plain
 * reader, but without commit/close — those belong to the SDK transaction.
 */
export function adaptTxReader(reader: YdbTopicTxReader): SdkTxReaderLike {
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
  };
}
