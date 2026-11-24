import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../../prisma/prisma.service';

// Журнал действий хранится год: ~200 записей в сутки на всю систему — места почти не занимает,
// а разбирать «кто это сделал» иногда приходится спустя месяцы.
const RETENTION_DAYS = 365;

@Injectable()
export class ActivityLogCron {
  private readonly logger = new Logger(ActivityLogCron.name);

  constructor(private prisma: PrismaService) {}

  @Cron('45 3 * * *')
  async purgeOld() {
    const cutoff = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000);
    const { count } = await this.prisma.userActionLog.deleteMany({ where: { createdAt: { lt: cutoff } } });
    if (count > 0) this.logger.log(`purgeOld: удалено ${count} записей журнала действий старше ${RETENTION_DAYS} дней`);
  }
}
