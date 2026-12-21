/**
 * Контроллер уведомлений: публикация через сервис и чтение таблицы.
 *
 * Пример запускается как application context (без HTTP-сервера), но методы
 * контроллера вызываются напрямую — в реальном приложении те же методы
 * обслуживали бы `POST /notifications` и `GET /notifications`.
 */
import { Body, Controller, Get, Inject, Post } from '@nestjs/common';
import { type YdbPublishAggregate, type YdbRepository } from '@ycforge/ydb-orm';
import { InjectRepository } from '@ycforge/ydb-orm-nestjs';
import { NotificationEntity } from './notification.entity.js';
import { NotificationsService } from './notifications.service.js';

@Controller('notifications')
export class NotificationsController {
  constructor(
    @Inject(NotificationsService)
    private readonly service: NotificationsService,
    @InjectRepository(NotificationEntity)
    private readonly notifications: YdbRepository<NotificationEntity>,
  ) {}

  @Post()
  publish(@Body() body: { text: string }): Promise<YdbPublishAggregate> {
    return this.service.publish(body.text);
  }

  @Post('atomic')
  publishWithRecord(
    @Body() body: { text: string },
  ): Promise<NotificationEntity> {
    return this.service.publishWithRecord(body.text);
  }

  @Post('audit')
  async publishAudit(@Body() body: { action: string }): Promise<void> {
    await this.service.publishAudit(body.action);
  }

  @Get()
  list(): Promise<NotificationEntity[]> {
    return this.notifications.findAll({});
  }

  /** Не HTTP-роут: очистка данных примера перед закрытием приложения. */
  cleanup(): Promise<void> {
    return this.service.cleanup();
  }
}
