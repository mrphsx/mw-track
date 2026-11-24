import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { ActivityLogController } from './activity-log.controller';
import { ActivityLogCron } from './activity-log.cron';
import { ActivityLogInterceptor } from './activity-log.interceptor';
import { ActivityLogService } from './activity-log.service';

@Module({
  controllers: [ActivityLogController],
  providers: [ActivityLogService, ActivityLogCron, { provide: APP_INTERCEPTOR, useClass: ActivityLogInterceptor }],
  exports: [ActivityLogService],
})
export class ActivityLogModule {}
