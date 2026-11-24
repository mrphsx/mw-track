import { Controller, Get, Query } from '@nestjs/common';
import { CurrentUser, AuthUser } from '../../common/decorators/current-user.decorator';
import { ActivityLogService } from './activity-log.service';

// Журнал действий сотрудников (запрос пользователя 2026-11-24). Доступ — владелец, админы,
// супер-админ: проверка внутри сервиса (isElevatedRole), а не @Roles — так же, как в других
// местах, где важен точный набор ролей.
@Controller('activity-log')
export class ActivityLogController {
  constructor(private readonly activityLog: ActivityLogService) {}

  @Get()
  list(
    @CurrentUser() user: AuthUser,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('userId') userId?: string,
    @Query('projectId') projectId?: string,
    @Query('section') section?: string,
    @Query('status') status?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('search') search?: string,
  ) {
    return this.activityLog.list(user.companyId, user.role, {
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
      userId: userId || undefined,
      projectId: projectId || undefined,
      section: section || undefined,
      status: status === 'ok' || status === 'error' ? status : undefined,
      from: from || undefined,
      to: to || undefined,
      search: search || undefined,
    });
  }

  @Get('filters')
  filters(@CurrentUser() user: AuthUser) {
    return this.activityLog.filters(user.companyId, user.role);
  }
}
