import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';
import { NotificationRuleEngineService } from './notification-rule-engine.service';
import {
  NotificationDispatchService,
  NOTIFICATION_QUEUE_PROVIDER,
  DEMO_MAIL_ALLOWLIST,
  createNotificationQueueProvider,
} from './notification-dispatch.service';
import type { AppConfig } from '../../config';
import { OwnerRecipientsService } from './owner-recipients.service';

@Module({
  imports: [ConfigModule],
  controllers: [NotificationsController],
  providers: [
    NotificationsService,
    NotificationRuleEngineService,
    NotificationDispatchService,
    OwnerRecipientsService,
    {
      provide: DEMO_MAIL_ALLOWLIST,
      inject: [ConfigService],
      useFactory: (configService: ConfigService<AppConfig>): string | null =>
        configService.get('demoMail', { infer: true })?.allowlist ?? null,
    },
    {
      provide: NOTIFICATION_QUEUE_PROVIDER,
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => createNotificationQueueProvider(configService),
    },
  ],
  exports: [NotificationsService, NotificationRuleEngineService, OwnerRecipientsService],
})
export class NotificationsModule {}
