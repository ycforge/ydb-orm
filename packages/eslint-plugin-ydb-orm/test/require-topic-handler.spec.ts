import { rule } from '../src/rules/require-topic-handler.js';
import { createRuleTester } from './helpers/rule-tester.js';

const ruleTester = createRuleTester();

ruleTester.run('require-topic-handler', rule, {
  valid: [
    {
      code: `import { defineTopic } from '@ycforge/ydb-orm';
import { YdbTopicConsumer, OnTopicMessage } from '@ycforge/ydb-orm-nestjs';
const orders = defineTopic({ path: '/local/orders' });
@YdbTopicConsumer(orders)
class OrdersConsumer {
  @OnTopicMessage(orders)
  onMessage() {}
}`,
    },
    {
      code: `import { defineTopic } from '@ycforge/ydb-orm';
import { YdbTopicConsumer, OnTopicBatch } from '@ycforge/ydb-orm-nestjs';
const orders = defineTopic({ path: '/local/orders' });
@YdbTopicConsumer(orders)
class OrdersConsumer {
  @OnTopicBatch(orders)
  onBatch() {}
}`,
    },
    {
      code: `import { YdbTopicConsumer, OnTopicMessage } from '@ycforge/ydb-orm-nestjs';
@YdbTopicConsumer('/local/raw', { raw: true })
class RawConsumer {
  @OnTopicMessage()
  onMessage() {}
}`,
    },
    {
      code: `import { YdbTopicConsumer, OnTopicMessage } from '@ycforge/ydb-orm-nestjs';
@YdbTopicConsumer('/local/raw', { raw: true })
class RawConsumer {
  @OnTopicMessage(undefined)
  onMessage() {}
}`,
    },
    {
      code: `import { defineTopic } from '@ycforge/ydb-orm';
import { YdbTopicConsumer, YdbTopicConsumerHost } from '@ycforge/ydb-orm-nestjs';
const orders = defineTopic({ path: '/local/orders' });
@YdbTopicConsumer(orders)
class HostConsumer extends YdbTopicConsumerHost {
  async process() {}
}`,
    },
    {
      code: `import { defineTopic } from '@ycforge/ydb-orm';
import { YdbTopicConsumer, OnTopicMessage } from '@ycforge/ydb-orm-nestjs';
const a = defineTopic({ path: '/a' });
const b = defineTopic({ path: '/b' });
@YdbTopicConsumer([a, b])
class MultiConsumer {
  @OnTopicMessage(a)
  onA() {}
  @OnTopicMessage(b)
  onB() {}
}`,
    },
    {
      code: `import { defineTopic } from '@ycforge/ydb-orm';
import { YdbTopicConsumer, OnTopicMessage, OnTopicEvent } from '@ycforge/ydb-orm-nestjs';
const orders = defineTopic({ path: '/local/orders' });
@YdbTopicConsumer(orders)
class OrdersConsumer {
  @OnTopicMessage(orders)
  onMessage() {}
  @OnTopicEvent('started')
  onStarted() {}
}`,
    },
    {
      code: `import { YdbTopicConsumer, OnTopicMessage } from '@ycforge/ydb-orm-nestjs';
@YdbTopicConsumer(['/a', '/b'], { raw: true })
class RawMultiConsumer {
  @OnTopicMessage('/a')
  onA() {}
  @OnTopicMessage('/b')
  onB() {}
}`,
    },
    {
      code: `import { defineTopic } from '@ycforge/ydb-orm';
import { YdbTopicConsumer, OnTopicMessage } from '@ycforge/ydb-orm-nestjs';
const a = defineTopic({ path: '/a' });
const b = defineTopic({ path: '/b' });
const topics = [a, b];
@YdbTopicConsumer(topics)
class MultiConsumer {
  @OnTopicMessage(a)
  onA() {}
  @OnTopicMessage(b)
  onB() {}
}`,
    },
    {
      code: `import { defineTopic } from '@ycforge/ydb-orm';
import { YdbTopicConsumer, OnTopicMessage } from '@ycforge/ydb-orm-nestjs';
import { notificationTopic } from './topics.js';
@YdbTopicConsumer(notificationTopic)
class ImportedTopicConsumer {
  @OnTopicMessage(notificationTopic)
  onMessage() {}
}`,
    },
    {
      code: `import { defineTopic } from '@ycforge/ydb-orm';
import { YdbTopicConsumer, OnTopicMessage } from '@ycforge/ydb-orm-nestjs';
declare const id: string;
const path = \`/local/\${id}\`;
const topic = defineTopic({ path });
@YdbTopicConsumer(topic)
class DynamicPathConsumer {
  @OnTopicMessage()
  onMessage() {}
}`,
    },
    {
      code: `import { defineTopic } from '@ycforge/ydb-orm';
import { YdbTopicConsumer, OnTopicMessage } from '@ycforge/ydb-orm-nestjs';
const a = defineTopic({ path: '/a' });
const b = defineTopic({ path: '/b' });
@YdbTopicConsumer([a, b])
class MultiConsumer {
  @OnTopicMessage(a)
  onA() {}
  @OnTopicMessage(b)
  onB() {}
}
class SubConsumer extends MultiConsumer {}`,
    },
    {
      code: `import { YdbTopicEventsListener, OnTopicEvent } from '@ycforge/ydb-orm-nestjs';
@YdbTopicEventsListener()
class Listener {
  @OnTopicEvent('started')
  onStarted() {}
}`,
    },
    {
      code: `import { defineTopic } from '@ycforge/ydb-orm';
import { YdbTopicConsumer as Consumer, OnTopicMessage as Handler } from '@ycforge/ydb-orm-nestjs';
import * as nest from '@ycforge/ydb-orm-nestjs';
const orders = defineTopic({ path: '/local/orders' });
@Consumer(orders)
class A {
  @Handler(orders)
  onMessage() {}
}
@nest.YdbTopicConsumer(orders)
class B {
  @nest.OnTopicBatch(orders)
  onBatch() {}
}`,
    },
    {
      code: `import { OnTopicMessage } from '@ycforge/ydb-orm-nestjs';
import { Base } from './base.js';
class Child extends Base {
  @OnTopicMessage()
  onMessage() {}
}`,
    },
    {
      code: `import { defineTopic } from '@ycforge/ydb-orm';
import { YdbTopicConsumer, OnTopicMessage } from '@ycforge/ydb-orm-nestjs';
const orders = defineTopic({ path: '/local/orders' });
class BaseHandler {
  @OnTopicMessage(orders)
  onMessage() {}
}
@YdbTopicConsumer(orders)
class OrdersConsumer extends BaseHandler {}`,
    },
  ],
  invalid: [
    {
      code: `import { defineTopic } from '@ycforge/ydb-orm';
import { YdbTopicConsumer, OnTopicEvent } from '@ycforge/ydb-orm-nestjs';
const orders = defineTopic({ path: '/local/orders' });
@YdbTopicConsumer(orders)
class EventsOnlyConsumer {
  @OnTopicEvent('started')
  onStarted() {}
}`,
      errors: [
        {
          messageId: 'missingHandler',
          data: { className: 'EventsOnlyConsumer' },
        },
      ],
    },
    {
      code: `import { defineTopic } from '@ycforge/ydb-orm';
import { YdbTopicConsumer } from '@ycforge/ydb-orm-nestjs';
const orders = defineTopic({ path: '/local/orders' });
@YdbTopicConsumer(orders)
class EmptyConsumer {}`,
      errors: [
        { messageId: 'missingHandler', data: { className: 'EmptyConsumer' } },
      ],
    },
    {
      code: `import { defineTopic } from '@ycforge/ydb-orm';
import { YdbTopicConsumer, OnTopicMessage } from '@ycforge/ydb-orm-nestjs';
const orders = defineTopic({ path: '/local/orders' });
@YdbTopicConsumer(orders)
class TooManyConsumer {
  @OnTopicMessage(orders)
  onFirst() {}
  @OnTopicMessage(orders)
  onSecond() {}
}`,
      errors: [
        {
          messageId: 'tooManyHandlers',
          data: { className: 'TooManyConsumer', count: 2 },
        },
      ],
    },
    {
      code: `import { defineTopic } from '@ycforge/ydb-orm';
import { YdbTopicConsumer, OnTopicMessage } from '@ycforge/ydb-orm-nestjs';
const orders = defineTopic({ path: '/local/orders' });
const other = defineTopic({ path: '/local/other' });
@YdbTopicConsumer(orders)
class MismatchConsumer {
  @OnTopicMessage(other)
  onMessage() {}
}`,
      errors: [
        {
          messageId: 'topicMismatch',
          data: {
            method: 'onMessage',
            expected: '/local/orders',
            actual: '/local/other',
          },
        },
      ],
    },
    {
      code: `import { defineTopic } from '@ycforge/ydb-orm';
import { YdbTopicConsumer, OnTopicMessage } from '@ycforge/ydb-orm-nestjs';
const orders = defineTopic({ path: '/local/orders' });
@YdbTopicConsumer(orders)
class MissingArgConsumer {
  @OnTopicMessage()
  onMessage() {}
}`,
      errors: [
        {
          messageId: 'missingHandlerTopic',
          data: { method: 'onMessage', expected: "'/local/orders'" },
        },
      ],
    },
    {
      code: `import { YdbTopicConsumer, OnTopicMessage } from '@ycforge/ydb-orm-nestjs';
@YdbTopicConsumer('/local/raw', { raw: true })
class RawConsumer {
  @OnTopicMessage('/local/raw')
  onMessage() {}
}`,
      errors: [
        {
          messageId: 'rawHandlerTopicArg',
          data: { method: 'onMessage' },
        },
      ],
    },
    {
      code: `import { defineTopic } from '@ycforge/ydb-orm';
import { YdbTopicConsumer, OnTopicMessage } from '@ycforge/ydb-orm-nestjs';
const a = defineTopic({ path: '/a' });
const b = defineTopic({ path: '/b' });
@YdbTopicConsumer([a, b])
class MultiConsumer {
  @OnTopicMessage(a)
  onA() {}
  @OnTopicMessage()
  onMissing() {}
}`,
      errors: [
        {
          messageId: 'missingHandlerTopic',
          data: {
            method: 'onMissing',
            expected: "one of: '/a', '/b'",
          },
        },
      ],
    },
    {
      code: `import { defineTopic } from '@ycforge/ydb-orm';
import { YdbTopicConsumer, OnTopicMessage } from '@ycforge/ydb-orm-nestjs';
const a = defineTopic({ path: '/a' });
const b = defineTopic({ path: '/b' });
const c = defineTopic({ path: '/c' });
@YdbTopicConsumer([a, b])
class MultiConsumer {
  @OnTopicMessage(a)
  onA() {}
  @OnTopicMessage(c)
  onC() {}
  @OnTopicMessage(b)
  onB() {}
}`,
      errors: [
        {
          messageId: 'foreignTopic',
          data: {
            method: 'onC',
            actual: '/c',
            className: 'MultiConsumer',
          },
        },
      ],
    },
    {
      code: `import { defineTopic } from '@ycforge/ydb-orm';
import { YdbTopicConsumer, OnTopicMessage } from '@ycforge/ydb-orm-nestjs';
const a = defineTopic({ path: '/a' });
const b = defineTopic({ path: '/b' });
@YdbTopicConsumer([a, b])
class MultiConsumer {
  @OnTopicMessage(a)
  onFirst() {}
  @OnTopicMessage(a)
  onSecond() {}
}`,
      errors: [
        {
          messageId: 'missingTopicHandler',
          data: { path: '/b', className: 'MultiConsumer' },
        },
        {
          messageId: 'duplicateTopicHandler',
          data: { path: '/a', className: 'MultiConsumer' },
        },
      ],
    },
    {
      code: `import { defineTopic } from '@ycforge/ydb-orm';
import { YdbTopicConsumer, OnTopicMessage } from '@ycforge/ydb-orm-nestjs';
const a = defineTopic({ path: '/a' });
const b = defineTopic({ path: '/b' });
@YdbTopicConsumer([a, b])
class MultiConsumer {
  @OnTopicMessage(a)
  onA() {}
}`,
      errors: [
        {
          messageId: 'missingTopicHandler',
          data: { path: '/b', className: 'MultiConsumer' },
        },
      ],
    },
    {
      code: `import { defineTopic } from '@ycforge/ydb-orm';
import { YdbTopicConsumer, OnTopicMessage, YdbTopicConsumerHost } from '@ycforge/ydb-orm-nestjs';
const orders = defineTopic({ path: '/local/orders' });
@YdbTopicConsumer(orders)
class HostConsumer extends YdbTopicConsumerHost {
  async process() {}
  @OnTopicMessage(orders)
  handle() {}
}`,
      errors: [
        {
          messageId: 'hostWithHandler',
          data: { className: 'HostConsumer' },
        },
      ],
    },
    {
      code: `import { YdbTopicEventsListener, OnTopicMessage } from '@ycforge/ydb-orm-nestjs';
@YdbTopicEventsListener()
class Listener {
  @OnTopicMessage()
  onMessage() {}
}`,
      errors: [
        {
          messageId: 'listenerHandler',
          data: { className: 'Listener' },
        },
      ],
    },
    {
      code: `import { OnTopicMessage } from '@ycforge/ydb-orm-nestjs';
class Plain {
  @OnTopicMessage()
  onMessage() {}
}`,
      errors: [
        {
          messageId: 'handlerOutsideConsumer',
          data: { decorator: 'OnTopicMessage' },
        },
      ],
    },
    {
      code: `import { OnTopicMessage } from '@ycforge/ydb-orm-nestjs';
class BaseHandler {
  @OnTopicMessage()
  onMessage() {}
}
class UndecoratedSubclass extends BaseHandler {}`,
      errors: [
        {
          messageId: 'handlerOutsideConsumer',
          data: { decorator: 'OnTopicMessage' },
        },
      ],
    },
    {
      code: `import { defineTopic } from '@ycforge/ydb-orm';
import { YdbTopicConsumer as Consumer, OnTopicMessage as Handler } from '@ycforge/ydb-orm-nestjs';
const orders = defineTopic({ path: '/local/orders' });
@Consumer(orders)
class Mismatch {
  @Handler()
  onMessage() {}
}`,
      errors: [
        {
          messageId: 'missingHandlerTopic',
          data: { method: 'onMessage', expected: "'/local/orders'" },
        },
      ],
    },
    {
      code: `import { defineTopic } from '@ycforge/ydb-orm';
import * as nest from '@ycforge/ydb-orm-nestjs';
const orders = defineTopic({ path: '/local/orders' });
@nest.YdbTopicConsumer(orders)
class EmptyConsumer {}`,
      errors: [
        { messageId: 'missingHandler', data: { className: 'EmptyConsumer' } },
      ],
    },
  ],
});
