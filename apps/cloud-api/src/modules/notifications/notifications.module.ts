import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';
import { NotificationRuleEngineService } from './notification-rule-engine.service';
import {
  NotificationDispatchService,
  NOTIFICATION_QUEUE_PROVIDER,
  createNotificationQueueProvider,
} from './notification-dispatch.service';

@Module({
  imports: [ConfigModule],
  controllers: [NotificationsController],
  providers: [
    NotificationsService,
    NotificationRuleEngineService,
    NotificationDispatchService,
    {
      provide: NOTIFICATION_QUEUE_PROVIDER,
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => createNotificationQueueProvider(configService),
    },
  ],
  exports: [NotificationsService, NotificationRuleEngineService],
})
export class NotificationsModule {}
