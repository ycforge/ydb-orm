import { DiscoveryModule, DiscoveryService, ModuleRef } from '@nestjs/core';
import { Module, type DynamicModule, type Type } from '@nestjs/common';
import {
  DEFAULT_CONNECTION_NAME,
  getTopicsConsumerManagerToken,
} from '../constants.js';
import { YdbTopicsConsumerManager } from './topics-consumer-manager.js';

@Module({})
export class YdbTopicsModule {
  /**
   * Registers the consumer manager of one configuration.
   *
   * @param consumers classes of @YdbTopicConsumer services and/or
   *   @YdbTopicEventsListener providers. Each class MUST be a provider of its
   *   module (this module does not create duplicate instances).
   * @param connectionName configuration (#199), default 'default'.
   */
  static forFeature(
    consumers: readonly Type<unknown>[],
    connectionName: string = DEFAULT_CONNECTION_NAME,
  ): DynamicModule {
    const managerToken = getTopicsConsumerManagerToken(connectionName);
    const specs = [...consumers];
    return {
      module: YdbTopicsModule,
      imports: [DiscoveryModule],
      providers: [
        {
          provide: managerToken,
          useFactory: (
            moduleRef: ModuleRef,
            discoveryService: DiscoveryService,
          ) =>
            new YdbTopicsConsumerManager(
              moduleRef,
              discoveryService,
              specs,
              connectionName,
            ),
          inject: [ModuleRef, DiscoveryService],
        },
      ],
      exports: [managerToken],
    };
  }
}
