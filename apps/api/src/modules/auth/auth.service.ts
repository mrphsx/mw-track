import { BadRequestException, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService, JwtSignOptions } from '@nestjs/jwt';
import { Company, SubscriptionPlan, User } from '@prisma/client';
import { createHash, randomUUID } from 'crypto';
import { addDays } from 'date-fns';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { PermissionsService } from '../../common/permissions/permissions.service';
import { withUniqueShortCode } from '../../common/short-code.util';
import { PLANS } from '../billing/plans';
import { LoginDto } from './dto/login.dto';
import { RegisterDto } from './dto/register.dto';
import { JwtPayload } from './types/jwt-payload.interface';

const bcrypt = require('bcryptjs');

// Льготное окно ротации refresh-токена — см. подробный разбор гонки нескольких вкладок/доменов
// у RefreshToken.supersededAt в schema.prisma. 30 секунд с запасом покрывает как параллельные
// запросы одной вкладки при загрузке страницы, так и обычное быстрое переключение между
// несколькими открытыми вкладками — но не ослабляет одноразовость токена на сколько-нибудь
// значимый срок.
const REFRESH_TOKEN_GRACE_MS = 30 * 1000;

// Impersonation (запрос пользователя 2026-09-24, "зайти в компанию по сессии овнера, для
// дебага") — одноразовый код обмена между admin.mw-track.com и mw-track.com, т.к. это разные
// origin'ы и localStorage между ними не шарится (вся авторизация в системе — Bearer JWT, см.
// main.ts enableCors без credentials). TTL короткий: ровно на время "открыть новую вкладку и
// сделать один запрос", дальше бесполезен, даже если осядет где-то в логах/истории.
const IMPERSONATION_CODE_TTL_SECONDS = 60;
// Срок сессии входа из админки (запрос пользователя 2026-10-23: 15 минут мало → 1 день).
const IMPERSONATION_ACCESS_TOKEN_TTL: JwtSignOptions['expiresIn'] = '1d';

@Injectable()
export class AuthService {
  constructor(
    private prisma: PrismaService,
    private jwt: JwtService,
    private config: ConfigService,
    private permissionsService: PermissionsService,
    private redis: RedisService,
  ) {}

  async register(dto: RegisterDto) {
    const existing = await this.prisma.user.findUnique({ where: { email: dto.email } });
    if (existing) {
      throw new ForbiddenException('Email уже занят');
    }

    // Лимиты берутся из PLANS.TRIAL, а не дублируются числами здесь — раньше были захардкожены
    // отдельно от plans.ts (найдено при переводе лимита рассылок на дневной, 2026-07-30: это был
    // один из нескольких мест с независимой копией тарифных чисел, реальный риск разъехаться).
    const trialLimits = PLANS.TRIAL;
    const company = await this.prisma.company.create({
      data: {
        name: dto.companyName,
        slug: await this.generateUniqueSlug(dto.companyName),
        plan: SubscriptionPlan.TRIAL,
        maxProjects: trialLimits.maxProjects,
        maxClients: trialLimits.maxClients,
        maxPushesPerDay: trialLimits.maxPushesPerDay,
        planExpiresAt: addDays(new Date(), 7), // 7 дней триала
      },
    });

    // buyerShortCode (запрос пользователя 2026-08-20) — генерируется сразу при создании, а не
    // лениво по требованию: так поле никогда не бывает пустым к моменту, когда фронтенд строит
    // трекинг-ссылку (GetLinkDialog читает его прямо из уже залогиненного пользователя).
    const user = await withUniqueShortCode(async (buyerShortCode) =>
      this.prisma.user.create({
        data: {
          companyId: company.id,
          email: dto.email,
          passwordHash: await bcrypt.hash(dto.password, 12),
          firstName: dto.firstName,
          role: 'OWNER',
          buyerShortCode,
        },
      }),
    );

    return this.issueTokens({ ...user, company });
  }

  async login(dto: LoginDto) {
    const user = await this.prisma.user.findUnique({
      where: { email: dto.email },
      include: { company: true },
    });

    if (!user || !(await bcrypt.compare(dto.password, user.passwordHash))) {
      throw new UnauthorizedException('Неверный email или пароль');
    }

    if (!user.isActive) {
      throw new ForbiddenException('Аккаунт заблокирован');
    }

    // Ручная блокировка компании супер-админом (Фаза 4.3D, запрос пользователя 2026-07-19) —
    // новые логины отсекаются сразу; уже выданные access-токены (15 мин) отрабатывают до
    // истечения — осознанный компромисс, тот же выбор, что и в checkSubscriptionLimit.
    if (user.company.isSuspended) {
      throw new ForbiddenException('Компания заблокирована администратором платформы');
    }

    await this.prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date() },
    });

    return this.issueTokens(user);
  }

  async refresh(userId: string, rawRefreshToken: string) {
    const match = await this.prisma.refreshToken.findUnique({
      where: { token: this.hashToken(rawRefreshToken) },
    });
    if (!match || match.userId !== userId || match.expiresAt < new Date()) {
      throw new UnauthorizedException('Refresh token недействителен или истёк');
    }

    const user = await this.prisma.user.findUnique({ where: { id: userId }, include: { company: true } });
    if (!user || !user.isActive) {
      throw new UnauthorizedException('Пользователь не найден или заблокирован');
    }

    // Та же проверка, что и в login() — иначе уже вошедший пользователь заблокированной
    // компании мог бы держать сессию живой рефрешами бесконечно, обходя 15-минутное окно.
    if (user.company.isSuspended) {
      throw new ForbiddenException('Компания заблокирована администратором платформы');
    }

    if (match.supersededAt) {
      // Уже был использован для ротации раньше — это либо вторая вкладка/домен, догоняющая
      // гонку (см. RefreshToken.supersededAt), либо настоящий повторный проигрыш давно
      // отработавшего токена. В пределах льготного окна выдаём свежую независимую пару
      // токенов, ничего больше не помечая; за его пределами — честная ошибка, как раньше.
      const graceEndsAt = match.supersededAt.getTime() + REFRESH_TOKEN_GRACE_MS;
      if (graceEndsAt < Date.now()) {
        throw new UnauthorizedException('Refresh token недействителен или истёк');
      }
    } else {
      // Rotation — помечаем как использованный, но не удаляем сразу (льготное окно выше)
      await this.prisma.refreshToken.update({ where: { id: match.id }, data: { supersededAt: new Date() } });
    }

    return this.issueTokens(user);
  }

  async logout(userId: string, rawRefreshToken?: string) {
    if (rawRefreshToken) {
      const match = await this.prisma.refreshToken.findUnique({
        where: { token: this.hashToken(rawRefreshToken) },
      });
      if (match && match.userId === userId) {
        await this.prisma.refreshToken.delete({ where: { id: match.id } });
      }
      return { loggedOut: 'current-session' };
    }

    // Без конкретного токена — разлогинить все сессии пользователя
    await this.prisma.refreshToken.deleteMany({ where: { userId } });
    return { loggedOut: 'all-sessions' };
  }

  async me(userId: string) {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      include: { company: true },
    });
    const permissionsByProject = await this.permissionsService.resolvePermissionsByProject(user.id, user.role);
    return { ...this.sanitizeUser(user), permissionsByProject };
  }

  // Refresh-токены — уже высокоэнтропийные JWT, а не пользовательские пароли,
  // поэтому bcrypt тут не нужен и даже опасен: bcrypt усекает вход до 72 байт,
  // а у токенов одного пользователя префикс (header + начало payload) совпадает —
  // bcrypt.compare ложно матчил бы любой токен этого пользователя.
  // SHA-256 + точный lookup по unique-полю — и корректно, и быстрее.
  private hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  // Публичный — переиспользуется TeamInvitesService для авто-логина сразу после принятия
  // инвайт-ссылки (тот же UX, что и после register()), без дублирования подписи JWT/ротации
  // refresh-токена в другом модуле.
  async issueTokensForUser(user: User & { company?: Company | null }) {
    return this.issueTokens(user);
  }

  // Impersonation — вызывается AdminCompanyService.impersonate() (SUPER_ADMIN-only роут).
  // Осознанно НЕ issueTokens(): только access-токен на IMPERSONATION_ACCESS_TOKEN_TTL (1 день,
  // до 2026-10-23 было 15 мин), без refresh и без строки в RefreshToken — это дебаг-инструмент,
  // а не постоянная альтернативная сессия; по истечении срока apps/web сам корректно разлогинит
  // (обычный refreshAccessToken() упадёт без refresh-токена → logout()), доп. код на фронте для
  // этого не нужен.
  // Возвращает не только {code}, а и данные владельца — AdminCompanyService.impersonate нужен
  // targetUserId/targetUserEmail для синхронного audit-лога сразу, без повторного похода в БД.
  async startImpersonation(companyId: string, impersonatorId?: string): Promise<{ code: string; targetUserId: string; targetUserEmail: string }> {
    const owner = await this.prisma.user.findFirst({
      where: { companyId, role: 'OWNER', deletedAt: null, isActive: true },
      include: { company: true },
    });
    if (!owner) {
      throw new BadRequestException('У компании нет активного владельца — некого впустить');
    }

    const accessToken = this.signAccessToken(owner, IMPERSONATION_ACCESS_TOKEN_TTL, impersonatorId);
    const code = randomUUID();
    await this.redis.set(
      `impersonation:${code}`,
      JSON.stringify({ accessToken, user: this.sanitizeUser(owner) }),
      'EX',
      IMPERSONATION_CODE_TTL_SECONDS,
    );

    return { code, targetUserId: owner.id, targetUserEmail: owner.email };
  }

  // Одноразовый — читает и сразу удаляет ключ, второй вызов с тем же кодом уже не сработает.
  async exchangeImpersonationCode(code: string) {
    const key = `impersonation:${code}`;
    const raw = await this.redis.get(key);
    if (!raw) {
      throw new UnauthorizedException('Код недействителен или устарел');
    }
    await this.redis.del(key);
    return JSON.parse(raw) as { accessToken: string; user: unknown };
  }

  // Вынесено из issueTokens, чтобы startImpersonation ниже подписывал access-токен ровно тем
  // же способом (тот же секрет/TTL/форма payload), не дублируя опции jwt.sign в двух местах.
  private signAccessToken(user: User, expiresIn: JwtSignOptions['expiresIn'] = '15m', impersonatorId?: string): string {
    const payload: JwtPayload = {
      sub: user.id,
      companyId: user.companyId,
      role: user.role,
      ...(impersonatorId ? { imp: impersonatorId } : {}),
    };
    return this.jwt.sign(payload, {
      secret: this.config.get<string>('JWT_SECRET'),
      expiresIn,
    });
  }

  // Вход без пароля, когда личность уже подтверждена иначе (мини-апп Telegram, 2026-10-26) — те же
  // проверки, что у обычного входа: активный сотрудник, компания не заблокирована.
  async loginAsUser(userId: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId }, include: { company: true } });
    if (!user || user.deletedAt) throw new UnauthorizedException('Профиль не найден');
    if (!user.isActive) throw new ForbiddenException('Аккаунт заблокирован');
    if (user.company.isSuspended) throw new ForbiddenException('Компания заблокирована администратором платформы');
    await this.prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
    return this.issueTokens(user);
  }

  private async issueTokens(user: User & { company?: Company | null }) {
    const payload: JwtPayload = {
      sub: user.id,
      companyId: user.companyId,
      role: user.role,
    };

    const accessToken = this.signAccessToken(user);
    const refreshToken = this.jwt.sign(
      { ...payload, jti: randomUUID() },
      {
        secret: this.config.get<string>('JWT_REFRESH_SECRET'),
        expiresIn: '30d',
      },
    );

    await this.prisma.refreshToken.create({
      data: {
        userId: user.id,
        token: this.hashToken(refreshToken),
        expiresAt: addDays(new Date(), 30),
      },
    });

    const permissionsByProject = await this.permissionsService.resolvePermissionsByProject(user.id, user.role);
    return { accessToken, refreshToken, user: { ...this.sanitizeUser(user), permissionsByProject } };
  }

  private sanitizeUser(user: User & { company?: Company | null }) {
    const { passwordHash, ...safe } = user;
    return safe;
  }

  private async generateUniqueSlug(companyName: string): Promise<string> {
    const base = companyName
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'company';

    let slug = base;
    let attempt = 0;
    while (await this.prisma.company.findUnique({ where: { slug } })) {
      attempt += 1;
      slug = `${base}-${attempt}`;
    }
    return slug;
  }
}
