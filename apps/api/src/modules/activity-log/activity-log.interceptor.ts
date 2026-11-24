import { CallHandler, ExecutionContext, HttpException, Injectable, Logger, NestInterceptor } from '@nestjs/common';
import { Request } from 'express';
import { from, Observable, throwError } from 'rxjs';
import { catchError, mergeMap, tap } from 'rxjs/operators';
import { getClientIp } from '../../common/client-ip.util';
import { ActivityLogService, ActivityTarget } from './activity-log.service';
import {
  decodeJwtPayload,
  describeFiles,
  LOGIN_ROUTES,
  routeKey,
  sanitizePayload,
  sectionOf,
  shouldLog,
} from './activity-log.util';

const API_PREFIX = '/api/v1';

// Пишет каждое изменение, сделанное сотрудником (POST/PUT/PATCH/DELETE), входы и выгрузки данных
// в UserActionLog (запрос пользователя 2026-11-24). Глобальный, после guards: req.user уже известен.
// Запись в журнал никогда не ломает и не задерживает сам запрос — только снятие названий объектов
// перед выполнением (не дольше 1.5 c, см. ActivityLogService.resolveTargets).
@Injectable()
export class ActivityLogInterceptor implements NestInterceptor {
  private readonly logger = new Logger(ActivityLogInterceptor.name);

  constructor(private readonly activityLog: ActivityLogService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const req = context.switchToHttp().getRequest<Request & { user?: any; route?: { path?: string } }>();
    const res = context.switchToHttp().getResponse();

    const rawRoute: string | undefined = req.route?.path;
    if (!rawRoute) return next.handle();
    const route = rawRoute.startsWith(API_PREFIX) ? rawRoute.slice(API_PREFIX.length) || '/' : rawRoute;
    const method = req.method.toUpperCase();
    if (!shouldLog(method, route)) return next.handle();

    const isLoginRoute = LOGIN_ROUTES.has(routeKey(method, route));
    const user = req.user as { userId?: string; companyId?: string; impersonatorId?: string } | undefined;
    if (!user?.userId && !isLoginRoute) return next.handle();

    const started = Date.now();
    const params = { ...(req.params ?? {}) } as Record<string, string>;
    const body = sanitizePayload(this.bodyWithFiles(req), route);

    const targetsPromise: Promise<ActivityTarget[]> =
      user?.companyId
        ? this.activityLog.resolveTargets(user.companyId, route, params, req.body).catch(() => [])
        : Promise.resolve([]);

    const write = (statusCode: number, errorMessage: string | null, responseBody: unknown) => {
      void (async () => {
        try {
          let companyId = user?.companyId ?? null;
          let userId = user?.userId ?? null;
          let impersonatorId = user?.impersonatorId ?? null;
          if (!userId && isLoginRoute && responseBody && typeof responseBody === 'object') {
            const respUser = (responseBody as any).user;
            if (respUser?.id && respUser?.companyId) {
              userId = respUser.id;
              companyId = respUser.companyId;
              const imp = decodeJwtPayload((responseBody as any).accessToken)?.imp;
              impersonatorId = typeof imp === 'string' ? imp : null;
            }
          }
          // Неудачный вход: сотрудник неизвестен — некуда (в какую компанию) писать.
          if (!companyId) return;

          const targets = await targetsPromise;
          if (method === 'POST' && !isLoginRoute) {
            const created = this.activityLog.targetFromResponse(route, sectionOf(route), responseBody);
            if (created && !targets.some((t) => t.id === created.id)) targets.push(created);
          }

          await this.activityLog.record({
            companyId,
            userId,
            impersonatorId,
            method,
            route,
            section: sectionOf(route),
            path: (req.originalUrl ?? req.url).split('?')[0],
            params: sanitizePayload(params, route),
            query: sanitizePayload(req.query, route),
            body,
            targets,
            statusCode,
            errorMessage,
            durationMs: Date.now() - started,
            ip: getClientIp(req) || null,
            userAgent: (req.headers['user-agent'] as string) ?? null,
          });
        } catch (error) {
          this.logger.warn(`Не удалось записать действие ${method} ${route}: ${(error as Error).message}`);
        }
      })();
    };

    // Названия объектов снимаем до выполнения запроса — после DELETE их уже нет в БД.
    let written = false;
    return from(targetsPromise).pipe(
      mergeMap(() => next.handle()),
      tap({
        next: (responseBody) => {
          if (written) return;
          written = true;
          write(res.statusCode ?? 200, null, responseBody);
        },
        // Ответ без значения (например, файл, отданный потоком через @Res) — всё равно пишем.
        complete: () => {
          if (written) return;
          written = true;
          write(res.statusCode ?? 200, null, null);
        },
      }),
      catchError((error) => {
        const status = error instanceof HttpException ? error.getStatus() : 500;
        const response = error instanceof HttpException ? error.getResponse() : null;
        const raw =
          response && typeof response === 'object' && 'message' in (response as any) ? (response as any).message : error?.message;
        const message = Array.isArray(raw) ? raw.join('; ') : String(raw ?? 'Ошибка');
        write(status, message, null);
        return throwError(() => error);
      }),
    );
  }

  private bodyWithFiles(req: Request & { file?: any; files?: any }): unknown {
    const files = describeFiles(req);
    const body = req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body) ? req.body : {};
    return files.length ? { ...body, _files: files } : body;
  }
}
