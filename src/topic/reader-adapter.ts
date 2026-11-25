import type { TopicMessage } from '@ydbjs/topic/message';
import type { SdkMessageLike, SdkReaderLike } from './consumer.js';
import type { YdbTopicReader } from './sdk-facade.js';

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
