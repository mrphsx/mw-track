import * as fs from 'fs/promises';
import * as fsSync from 'fs';
import * as path from 'path';
import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Landing, Project, TrackingPixel } from '@prisma/client';
import { Request, Response } from 'express';
import { nanoid } from 'nanoid';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { StorageService } from './storage.service';
import { matchDomainPath } from '../domains/domain-path.util';
import { TelegramLinkChannel, buildTelegramLink } from '../channels/telegram-link.util';
import { invertParamMap, resolveParamMap } from '../tracking/link-params.const';
import { AGE_GATE_TEMPLATE_ID, renderExtraPopupHtml, resolveExtraPopup } from './extra-popup.util';
import { GAME_TEMPLATE_FOLDER, buildGameVars, isGameTemplate } from './game.util';
import { BUILDER_TEMPLATE_ID, buildBuilderVars, resolveBuilderConfig } from './builder.util';
import { PUCK_TEMPLATE_ID, escapeHtmlText, formatSubscribersCount, puckNeedsDeferredRedirect, puckPageTitle } from './puck.util';
import { COUNTDOWN_PLACEHOLDER, COUNTDOWN_TEMPLATE_ID, renderCountdownHtml, resolveCountdown } from './countdown.util';
import { resolveBuyerShortCode, resolvePixelShortCode } from '../../common/short-code.util';
import { isBotUserAgent } from '../../common/bot-user-agent.util';
import { getClientIp } from '../../common/client-ip.util';
import { resolveVisitorCountry } from '../../common/geo-country.util';
import { CloakingService } from './cloaking/cloaking.service';
import { isLikelyBotRequest } from './bot-heuristic.util';

// Хэш содержимого track.js (см. apps/sdk/scripts/publish-cdn.js — перезаписывается на каждом
// SDK-паблише, попадает в dist через nest-cli.json assets). Добавляется в URL скрипта как
// ?v=<hash>, чтобы Cloudflare/браузерный Cache-Control:max-age=14400 не отдавал старую версию
// после SDK-фикса — без версии в ссылке 2026-08-25 4-часовой кэш маскировал уже выкаченный фикс
// TikTok-подсказки под видом "не работает". Если файл почему-то отсутствует (например, до
// первого запуска publish-cdn.js в свежем окружении), просто не версионируем ссылку — не должно
// ронять рендер лендинга.
let sdkVersionHash = '';
try {
  sdkVersionHash = (JSON.parse(fsSync.readFileSync(path.join(__dirname, 'sdk-version.json'), 'utf-8')) as { hash: string }).hash;
} catch {
  // см. комментарий выше
}

const START_CODE_TTL_SECONDS = 24 * 60 * 60;
// TTL кэша "последний визит на лендинг" (landing-visit-country/landing-visit-attribution) —
// баг-репорт пользователя 2026-07-24 (клиент PERRIDOL): реальный разрыв между загрузкой
// страницы лендинга и фактическим вступлением в приватный канал может быть больше 5 минут
// (вкладка лендинга осталась открытой, вступление произошло по уже загруженной странице без
// перезагрузки) — кэш успевал истечь, и Client создавался вообще без атрибуции. Поднято с 300
// до 1800 секунд (компромисс: не 24 часа, как у start:<code> — ключ общий на весь лендинг, а не
// привязан к конкретному посетителю, поэтому слишком долгий TTL повышает риск, что атрибуция
// ОДНОГО посетителя пришьётся к вступлению СОВСЕМ ДРУГОГО человека, зашедшего на тот же лендинг
// с другой рекламы в пределах TTL).
const LANDING_VISIT_TTL_SECONDS = 30 * 60;

// Баг-репорт пользователя 2026-07-29: "наши events не попадают в фейсбук" — реальная причина
// (не отсутствие полей, а испорченные данные): Facebook САМ сканирует ссылку на лендинг
// краулером-препросмотрщиком (facebookexternalhit) почти на каждый показ/клик объявления —
// его визит попадал в тот же landing-visit-country/landing-visit-attribution:<landingId> кэш
// (общий на весь лендинг, "последний визит побеждает" — осознанное упрощение, см. комментарий
// у LANDING_VISIT_TTL_SECONDS), и почти всегда оказывался ПОСЛЕДНИМ перед реальным вступлением
// в приватный канал: живые Subscribe/Dialogue массово уходили в Facebook с IP/User-Agent самого
// Facebook (2a03:2880::/32, "facebookexternalhit/1.1...") вместо настоящего посетителя, без
// fbclid/fbp вообще (краулер не кликает по рекламе и не выполняет JS) — набор данных, который
// сам Facebook не может сопоставить ни с одним реальным пользователем. isBotUserAgent — вынесена
// в common/bot-user-agent.util.ts (запрос пользователя 2026-08-31), нужна теперь и в
// TrackingService.

// Facebook/TikTok иногда подставляют значение динамического макроса ({{campaign.name}} и т.п.)
// уже percent-encoded (баг-репорт пользователя 2026-07-25: "кампанию... показывает так
// scm%7Ccr%7Cvd1%7Cspez1" — реальное имя кампании со знаком "|", закодированным как %7C) —
// Express (`qs`) уже сделал ОДИН проход декодирования при разборе query-строки в req.query, но
// если после этого в значении всё ещё остался паттерн %XX — значит исходно было закодировано
// ДВАЖДЫ, декодируем ещё раз. Для уже нормальных значений (без %XX) — no-op. Тот же приём, что
// и в apps/sdk/src/browser.ts (SDK получает то же самое от Facebook на клике, до сервера).
//
// Иногда рекламная площадка вообще НЕ подставляет часть макросов в конкретной доставке (баг-
// репорт пользователя 2026-08-20: campaign_id/campaign_name/adset_id/adset_name пришли
// буквально нерасшифрованными "{{campaign.id}}" и т.п., хотя ad_id/ad_name ДО них и placement/
// site_source_name ПОСЛЕ них в той же ссылке подставились нормально — не обрезка URL (итоговая
// строка оказалась КОРОЧЕ рабочих примеров того же объявления), а сбой на стороне площадки при
// разрешении иерархии объявление→группа→кампания, вне нашего контроля). Раньше такое буквальное
// значение сохранялось как будто это настоящие данные, засоряя карточку клиента и разбивку по
// кампаниям фейковой строкой "{{campaign.id}}" — теперь считается отсутствием значения (null),
// как и подобает несостоявшейся подстановке, а не настоящим значением "campaign.id".
//
// Отдельный случай, найденный пользователем в том же баг-репорте: НАСТОЯЩАЯ обрезка URL может
// оборвать макрос ПОСЕРЕДИНЕ, оставив "{{site_source_name" без закрывающих "}}" — такое значение
// не матчится полным "^\{\{.*\}\}$" (нет закрывающей части вообще), поэтому раньше проходило бы
// как "настоящее" значение. Проверка теперь по ПОДСТРОКЕ, не по полному совпадению: любое
// вхождение "{{"/"}}" где угодно в значении (реальное название кампании/объявления никогда не
// содержит двойных фигурных скобок) или значение, начинающееся с двойного подчёркивания и
// заглавной буквы (TikTok-макрос "__ИМЯ__", тот же довод — обрублен он или цел целиком) считается
// испорченным/несостоявшимся макросом, а не настоящими данными.
const UNSUBSTITUTED_MACRO_PATTERN = /\{\{|\}\}|^__[A-Z]/;

function decodeAdMacro(value: string | null): string | null {
  if (!value) return value;
  let decoded = value;
  if (/%[0-9A-Fa-f]{2}/.test(decoded)) {
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      // decodeURIComponent бросает на оборванной %-последовательности — это сама по себе
      // улика обрезки URL (баг-репорт 2026-08-31: "adName" оборван на "...%" без хвоста),
      // то же "не настоящее значение", что и {{...}}/__..., поэтому null, а не сырой мусор.
      return null;
    }
  }
  return UNSUBSTITUTED_MACRO_PATTERN.test(decoded) ? null : decoded;
}

type ProjectWithLandingData = Project & {
  // tgAvatarFileId — не часть TelegramLinkChannel (тот только для buildTelegramLink), нужен
  // отдельно здесь для дефолтной аватарки лендинга ("изначально как в канале", см.
  // renderTemplate) — лишнее поле не мешает структурной совместимости с TelegramLinkChannel.
  channel: (TelegramLinkChannel & { tgAvatarFileId: string | null }) | null;
  pixels: TrackingPixel[]; // проект не привязан к платформе — пикселей любых платформ может быть несколько
};

// Флаги стран на лендингах (2026-11-10: «везде показывает DKB 🇩🇪 вот так de»). В Windows нет
// флагов-эмодзи, браузер рисует буквы. Скрипт добавляется, только если в лендинге есть флаг, и
// работает только там, где флаги не поддерживаются (проверка через canvas, как в
// country-flag-emoji-polyfill): подключает шрифт с флагами с mw-track.com и добавляет его первым
// в font-family элементов. На телефонах (основной трафик) ничего не делает и ничего не качает.
const FLAG_EMOJI_RE = /[\u{1F1E6}-\u{1F1FF}]{2}/u;
// Тот же скрипт для превью внутри CRM (галерея шаблонов, конструктор, «глаз», белая страница) —
// они собираются без injectTrackingScripts и открываются как отдельный документ.
export function addFlagSupport(html: string): string {
  if (!FLAG_EMOJI_RE.test(html)) return html;
  const script = flagPolyfillScript();
  return html.includes('</head>') ? html.replace('</head>', `${script}\n</head>`) : script + html;
}
function flagPolyfillScript(): string {
  const fontUrl = `${(process.env.APP_URL || 'https://mw-track.com').replace(/\/$/, '')}/fonts/TwemojiCountryFlags.woff2`;
  return `
<script>
(function(){try{
var S='"Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif';
var c=document.createElement('canvas');c.width=c.height=1;var x=c.getContext('2d');if(!x)return;
x.textBaseline='top';x.font='100px '+S;x.scale(.01,.01);
function p(t,f){x.clearRect(0,0,100,100);x.fillStyle=f;x.fillText(t,0,0);return x.getImageData(0,0,1,1).data.join(',')}
function ok(t){var a=p(t,'#fff'),b=p(t,'#000');return a===b&&b.indexOf('0,0,0,')!==0}
if(!ok('\\uD83D\\uDE0A')||ok('\\uD83C\\uDDE8\\uD83C\\uDDED'))return;
var F='MW Country Flags';
var st=document.createElement('style');
st.textContent='@font-face{font-family:"'+F+'";unicode-range:U+1F1E6-1F1FF,U+1F3F4,U+E0062-E007F;src:url("${fontUrl}") format("woff2");font-display:swap}';
document.head.appendChild(st);
function apply(){var all=[document.body].concat([].slice.call(document.body.querySelectorAll('*')));
for(var i=0;i<all.length;i++){var el=all[i];if(el.namespaceURI!=='http://www.w3.org/1999/xhtml')continue;
var ff=getComputedStyle(el).fontFamily;if(ff.indexOf(F)===-1)el.style.fontFamily='"'+F+'",'+ff;}}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',apply);else apply();
}catch(e){}})();
</script>`;
}

@Injectable()
export class LandingRendererService {
  private readonly logger = new Logger(LandingRendererService.name);
  private readonly templatesDir = path.join(__dirname, 'templates');

  constructor(
    private prisma: PrismaService,
    private redis: RedisService,
    private storage: StorageService,
    private cloakingService: CloakingService,
  ) {}

  // Один домен -> много лендингов/проектов через путь (2026-06-29, DomainPath) — вызывается
  // из InternalController.serveByDomain на КАЖДЫЙ запрос к клиентскому домену (Nginx больше не
  // знает про лендинги, см. NginxService.renderTarget). fullPath — полный путь запроса с
  // ведущим "/", без query string. Голый домен без явного маппинга пути (включая "/") отдаёт
  // 404 — раньше Domain.landingId неявно отдавал контент на корне для любого домена.
  async renderByDomain(host: string, fullPath: string, req: Request, res: Response): Promise<void> {
    const bareHost = host.replace(/^www\./, '').toLowerCase();
    const domain = await this.prisma.domain.findFirst({ where: { domain: bareHost, status: 'ACTIVE', deletedAt: null } });
    if (!domain) {
      res.status(404).send('<h1>Page not found</h1>');
      return;
    }

    const paths = await this.prisma.domainPath.findMany({ where: { domainId: domain.id } });
    const resolved = matchDomainPath(paths, fullPath);
    if (!resolved) {
      res.status(404).send('<h1>Page not found</h1>');
      return;
    }

    // Каноникализация "директорийного" URL (баг 2026-09-07): matchDomainPath отдаёт
    // subPath==='' И для точного совпадения БЕЗ конечного слеша ("/code1/code2"), И для
    // совпадения С ним ("/code1/code2/") — обе ветки одинаково рендерят index.html. Но браузер
    // по RFC 3986 резолвит относительные ссылки внутри index.html (img/logo.png и т.п. — ровно
    // то, что описано в инструкции для CUSTOM-лендингов) против URL БЕЗ последнего сегмента —
    // без слеша это "/code1/", с слешем — корректно "/code1/code2/". Отличить эти две ветки
    // можно только по исходному fullPath (matchDomainPath само это отличие стирает) — 301 на
    // тот же путь с добавленным слешем, тот же приём, что у любого веб-сервера для
    // "директорийных" адресов. Query string (buyerRef/pixel/fbclid и т.д.) пробрасывается как
    // есть через req.originalUrl, а не пересобирается — не рискуем задеть порядок параметров.
    if (resolved.subPath === '' && !fullPath.endsWith('/')) {
      const queryIndex = req.originalUrl.indexOf('?');
      const query = queryIndex >= 0 ? req.originalUrl.slice(queryIndex) : '';
      res.redirect(301, `${fullPath}/${query}`);
      return;
    }

    // Ровно одно из двух (запрос пользователя 2026-07-17) — путь либо на конкретный лендинг
    // (рендерится строго он, БЕЗ сплита, даже если он параллельно состоит в группе через
    // другую ссылку), либо сразу на группу (сплит применяется всегда). Раньше сплит был
    // неявным свойством самого лендинга — теперь явное свойство конкретной ссылки.
    const landingId = resolved.landingId ?? (await this.pickAbTestGroupVariant(resolved.abTestGroupId!));
    if (!landingId) {
      res.status(404).send('<h1>Page not found</h1>');
      return;
    }

    // abTestGroupId передаётся дальше ТОЛЬКО когда путь ведёт на саму группу (resolved.landingId
    // отсутствует) — запрос пользователя 2026-08-20: "не нужно в ней учитывать статистику
    // каждого лэндинга по отдельности, даже если эти лэндинги проливаются отдельно... группа
    // как отдельная сущность со своей статой разделенной". Раньше группа-статистика считалась
    // по Landing.abTestGroupId (ТЕКУЩЕЕ членство) + отсечке по времени — это ошибочно приплюсовывало
    // ЛЮБОЙ трафик на лендинг-участника (включая его собственную отдельную рекламу через прямую
    // ссылку на тот же лендинг) к тесту. Явный флаг "этот конкретный заход пришёл через сплит
    // группы" передаётся дальше в injectTrackingScripts и стемпится на Client/TrackingEvent —
    // так группа считает строго свой собственный трафик, независимо от того, что происходит с
    // лендингом-участником по его прямым ссылкам.
    await this.renderAndServe(landingId, resolved.subPath, req, res, resolved.landingId ? undefined : resolved.abTestGroupId);
  }

  // A/B/n-тестирование (Фаза 3.2, запрос пользователя 2026-07-15, расширено с пары до
  // произвольного числа вариантов с индивидуальными процентами) — случайный взвешенный сплит
  // на каждый заход, без cookie/стикости (осознанно, согласовано с пользователем: в кодовой
  // базе нет cookie-инфраструктуры, посетитель может попасть на другой вариант при повторном
  // визите — принятый компромисс ради простоты v1).
  private async pickAbTestGroupVariant(groupId: string): Promise<string | null> {
    const members = await this.prisma.landing.findMany({
      where: { abTestGroupId: groupId, deletedAt: null },
      select: { id: true, abTestWeight: true },
    });
    // Группа выродилась в 0 живых участников — страница 404, как и при отсутствии пути вообще.
    if (members.length === 0) return null;
    // Один живой участник — рендерим его напрямую, без броска монетки.
    if (members.length === 1) return members[0].id;

    const totalWeight = members.reduce((sum, m) => sum + (m.abTestWeight ?? 0), 0) || members.length;
    let roll = Math.random() * totalWeight;
    for (const m of members) {
      roll -= m.abTestWeight ?? totalWeight / members.length;
      if (roll <= 0) return m.id;
    }
    return members[members.length - 1].id;
  }

  // subPath — запрошенный путь внутри лендинга после landingId (см. InternalController):
  // '' для корня (index.html у CUSTOM), 'style.css'/'img/logo.png' и т.п. для остальных
  // ассетов CUSTOM-лендинга. Для TEMPLATE игнорируется — там всегда одна страница.
  // abTestGroupId — см. комментарий у вызова в renderByDomain: задан только когда этот
  // конкретный заход пришёл через сплит A/B/n-группы, а не напрямую на лендинг.
  async renderAndServe(landingId: string, subPath: string, req: Request, res: Response, abTestGroupId?: string): Promise<void> {
    const landing = await this.prisma.landing.findUnique({
      where: { id: landingId },
      include: {
        project: {
          include: {
            // 1:1 с 2026-07-02 — канал проекта может быть любого типа (не только Telegram),
            // buildTelegramLink ниже сам проверяет channel.type перед сборкой deep-link.
            channel: {
              select: { type: true, tgMode: true, tgBotUsername: true, tgChannelUsername: true, tgPersonalUsername: true, tgInviteLink: true, tgAvatarFileId: true, websiteUrl: true },
            },
            pixels: { where: { isActive: true } },
          },
        },
      },
    });

    if (!landing || landing.status !== 'PUBLISHED' || landing.deletedAt) {
      res.status(404).send('<h1>Page not found</h1>');
      return;
    }

    // Счётчик "похожих на бота" визитов (запрос пользователя 2026-09-25: "в кейтаро показывает
    // сколько ботов пришло") — считается на КАЖДОМ реальном заходе на страницу лендинга,
    // независимо от того, включён ли клоакинг вообще (та же логика, что у Keitaro: это отдельная
    // статистика по визиту, а не побочный эффект фильтрации) — поэтому стоит здесь, а не внутри
    // CloakingService. Только для самого HTML-документа (subPath пуст или 'index.html' у CUSTOM),
    // не на каждый CSS/JS/картинку CUSTOM-лендинга — иначе один и тот же визит скрейпера считался
    // бы много раз. Fire-and-forget (не await) — это чистая статистика, не должна ни на миллисекунду
    // задерживать отдачу реального лендинга ни человеку, ни боту.
    if (!subPath || subPath === 'index.html') {
      if (isLikelyBotRequest(req)) {
        this.prisma.landing.update({ where: { id: landing.id }, data: { botVisitsCount: { increment: 1 } } }).catch(() => {});
      }
    }

    // Клоакинг — до любого рендера контента: посетитель не из разрешённой страны никогда
    // не должен получить реальный HTML лендинга, даже на подресурсы (style.css/картинки —
    // сюда же попадают через тот же renderAndServe с непустым subPath, см. renderByDomain).
    // Конкретное поведение (редирект/предзагрузка/...) зависит от landing.cloakingType и
    // решается внутри CloakingService — см. apps/api/src/modules/landings/cloaking/.
    if (await this.cloakingService.applyCloaking(landing, subPath, req, res)) return;

    if (landing.type === 'CUSTOM') {
      await this.serveCustomFile(landing as Landing & { project: ProjectWithLandingData }, subPath, req, res, abTestGroupId);
      return;
    }

    // EXTERNAL (внешний сервер клиента) — отдельный шаг 2.4, не реализуется здесь.
    if (landing.type !== 'TEMPLATE') {
      res.status(404).send('<h1>Landing type not supported yet</h1>');
      return;
    }

    let html = await this.renderTemplate(landing as Landing & { project: ProjectWithLandingData });
    html = await this.injectTrackingScripts(html, landing.project, req, landing as Landing, abTestGroupId);

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store');
    this.removeRestrictiveCsp(res);
    res.send(html);
  }

  // helmet() в main.ts ставит на КАЖДЫЙ ответ api default CSP (script-src 'self') —
  // разумно для своих JSON-эндпоинтов, но лендинги по дизайну грузят сторонние скрипты
  // с другого origin (CDN_URL — apps/sdk/track.js, плюс FB/TikTok pixel, Cloudflare beacon
  // и т.п. у клиентов) — 'self' блокирует их все молча (ошибка видна только в консоли
  // браузера посетителя). У публичных лендингов нет sessions/cookies этого API, которые
  // CSP защищала бы — снимаем заголовок только здесь, не трогая остальной API.
  private removeRestrictiveCsp(res: Response): void {
    res.removeHeader('Content-Security-Policy');
  }

  // Отдаёт index.html (с инжектом трекинга) либо произвольный ассет CUSTOM-лендинга из MinIO.
  private async serveCustomFile(
    landing: Landing & { project: ProjectWithLandingData },
    subPath: string,
    req: Request,
    res: Response,
    abTestGroupId?: string,
  ): Promise<void> {
    const isIndex = !subPath || subPath === 'index.html';
    const key = `${landing.customBasePath}/${isIndex ? 'index.html' : subPath}`;

    try {
      if (isIndex) {
        const buffer = await this.storage.getObjectBuffer(key);
        const html = await this.injectTrackingScripts(buffer.toString('utf-8'), landing.project, req, landing, abTestGroupId);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-store');
        this.removeRestrictiveCsp(res);
        res.send(html);
        return;
      }

      const stream = await this.storage.getObjectStream(key);
      res.type(path.extname(key) || '.bin');
      stream.on('error', () => {
        if (!res.headersSent) res.status(404).send('Not found');
      });
      stream.pipe(res);
    } catch (error) {
      this.logger.warn(`serveCustomFile failed for ${key}: ${(error as Error).message}`);
      res.status(404).send(isIndex ? '<h1>Page not found</h1>' : 'Not found');
    }
  }

  // Баг-репорт 2026-09-07 (тот же день, что и trailing-slash-фикс выше): предпросмотр
  // CUSTOM-лендинга (renderPreviewHtml ниже) отдаёт сырой HTML, который фронтенд оборачивает в
  // Blob и открывает через createObjectURL — у blob:-URL нет структуры путей вообще, поэтому
  // ЛЮБАЯ относительная ссылка (images/icon.jpg) внутри такого HTML в принципе не может
  // разрешиться ни при каких условиях (это не тот же баг, что с доменным роутингом — там
  // помогал слеш, здесь помочь нечем, т.к. blob-URL не поддерживает вложенные пути). Фронтенд
  // (previewLanding в lib/landings.ts) сам находит такие ссылки и подменяет их на blob-URL
  // конкретных файлов, полученных через этот авторизованный эндпоинт — тот же
  // assertAccess/LANDINGS_VIEW, что и у самого /preview, просто на уровне файла. Доступ только
  // на CUSTOM (у TEMPLATE своего customBasePath нет) — остальные типы получают пустой 404, что
  // безопасно: фронтенд просто оставляет оригинальную (нерабочую) ссылку как есть.
  async streamPreviewAsset(landingId: string, companyId: string, subPath: string, res: Response): Promise<void> {
    const landing = await this.prisma.landing.findFirst({ where: { id: landingId, companyId, deletedAt: null } });
    if (!landing || landing.type !== 'CUSTOM' || !landing.customBasePath) {
      res.status(404).send('Not found');
      return;
    }

    const key = `${landing.customBasePath}/${subPath}`;
    try {
      const stream = await this.storage.getObjectStream(key);
      res.type(path.extname(key) || '.bin');
      stream.on('error', () => {
        if (!res.headersSent) res.status(404).send('Not found');
      });
      stream.pipe(res);
    } catch (error) {
      this.logger.warn(`streamPreviewAsset failed for ${key}: ${(error as Error).message}`);
      res.status(404).send('Not found');
    }
  }

  async renderPreviewHtml(landingId: string, companyId: string): Promise<string> {
    const landing = await this.prisma.landing.findFirst({
      where: { id: landingId, companyId, deletedAt: null },
      include: {
        project: {
          include: {
            // 1:1 с 2026-07-02 — канал проекта может быть любого типа (не только Telegram),
            // buildTelegramLink ниже сам проверяет channel.type перед сборкой deep-link.
            channel: {
              select: { type: true, tgMode: true, tgBotUsername: true, tgChannelUsername: true, tgPersonalUsername: true, tgInviteLink: true, tgAvatarFileId: true, websiteUrl: true },
            },
            pixels: { where: { isActive: true } },
          },
        },
      },
    });
    if (!landing) throw new NotFoundException('Лендинг не найден');

    if (landing.type === 'CUSTOM') {
      if (!landing.customBasePath) throw new NotFoundException('Лендинг ещё не загружен');
      const buffer = await this.storage.getObjectBuffer(`${landing.customBasePath}/index.html`);
      return buffer.toString('utf-8');
    }

    if (landing.type !== 'TEMPLATE') throw new NotFoundException('Предпросмотр пока не поддержан для этого типа лендинга');

    return this.renderTemplate(landing as Landing & { project: ProjectWithLandingData });
  }

  // Мини-превью шаблона со статичными демо-данными (запрос пользователя 2026-07-15) — не
  // привязано ни к какому реальному лендингу/проекту, просто рендерит template.html с
  // заглушками, чтобы показать карточками "как это будет выглядеть" при выборе шаблона в
  // диалоге создания. templateId приходит из query/params — валидируем формат явно (только
  // буквы/цифры/дефис), иначе он подставился бы прямо в fs-путь ниже (path traversal).
  async renderTemplateGalleryPreview(templateId: string): Promise<string> {
    if (!/^[a-z0-9-]+$/.test(templateId)) throw new NotFoundException('Шаблон не найден');

    const templatePath = path.join(this.templatesDir, this.templateFolder(templateId), 'template.html');
    let html: string;
    try {
      html = this.stripStyleComments(await fs.readFile(templatePath, 'utf-8'));
    } catch {
      throw new NotFoundException('Шаблон не найден');
    }

    const vars: Record<string, string> = {
      // Конструктор — ключи первыми, см. комментарий в renderTemplate.
      ...(templateId === BUILDER_TEMPLATE_ID ? buildBuilderVars(null, { imageUrl: null }) : {}),
      META_TITLE: 'Название канала',
      META_DESCRIPTION: 'Описание канала',
      CHANNEL_TITLE: 'Название канала',
      CHANNEL_DESCRIPTION: 'Присоединяйтесь к нашему каналу — здесь только полезный контент и никакого спама.',
      CHANNEL_AVATAR: '',
      CHANNEL_INITIAL: 'К',
      SUBSCRIBERS_COUNT: '12 480',
      SUBSCRIBERS_LABEL: 'подписчиков',
      JOIN_BUTTON_TEXT: 'Вступить в канал',
      TG_REDIRECT_URL: '#',
      START_CODE: '',
      PRIMARY_COLOR: '#2AABEE',
      BG_COLOR: '#f0f4f8',
      GRADIENT_FROM: '#667eea',
      GRADIENT_TO: '#764ba2',
      CDN_URL: process.env.CDN_URL || '',
      // age-gate-invite (запрос пользователя 2026-08-18) — без этих ключей все поля
      // попапов рендерились бы пустыми в живом превью галереи шаблонов (renderTemplate/
      // replaceAll заменяет отсутствующий {{KEY}} на '').
      POPUP1_TITLE: '¿Tienes más de 18 años?',
      POPUP1_TEXT: 'Debes tener 18 años para continuar',
      POPUP1_YES_TEXT: 'Sí',
      POPUP1_NO_TEXT: 'No',
      POPUP2_TITLE: '¡Suscríbete a nuestro canal!',
      POPUP2_TEXT: '',
      POPUP2_BUTTON_TEXT: 'Unirse al canal',
      // countdown-urgency (запрос пользователя 2026-09-27) — тот же баг-класс, что и у
      // POPUP*-ключей выше: без фолбэков галерея показала бы пустой таймер/тексты.
      LOCK_TEXT: '🔒 Доступ закроется через',
      SPOTS_TEXT: '🔥 Осталось 14 мест из 50',
      COUNTDOWN_MINUTES: '167',
      // Таймер с 2026-10-02 — опция конкретного лендинга, а не часть шаблона, поэтому в превью
      // галереи его нет; ключ нужен, чтобы плейсхолдер не остался в разметке текстом.
      COUNTDOWN_BLOCK: '',
      ...(isGameTemplate(templateId) ? { ...buildGameVars(templateId, null), JOIN_BUTTON_TEXT: 'Unirme al canal' } : {}),
    };

    html = this.processConditionals(html, vars);
    for (const [key, value] of Object.entries(vars)) {
      html = html.replaceAll(`{{${key}}}`, value || '');
    }

    return html;
  }

  // Таймер обратного отсчёта (запрос пользователя 2026-10-02) — готовая разметка блока либо
  // пустая строка. Вызывается ИЗ ДВУХ мест: renderTemplate (TEMPLATE-лендинги, покрывает заодно
  // предпросмотр renderPreviewHtml, который до injectTrackingScripts не доходит) и
  // injectTrackingScripts (CUSTOM-лендинги, которые через renderTemplate вообще не проходят).
  // Для TEMPLATE второй replaceAll находит 0 совпадений — тот же приём, что уже применён к
  // {{TG_REDIRECT_URL}}.
  private buildCountdownBlock(landing: Landing): string {
    // У countdown-urgency таймер уже внутри собственной вёрстки — второй сверху был бы дублем.
    if (!landing.countdownEnabled || landing.templateId === COUNTDOWN_TEMPLATE_ID) return '';
    const accent = ((landing.templateData as Record<string, string> | null)?.PRIMARY_COLOR as string) || '#2AABEE';
    return renderCountdownHtml(resolveCountdown(landing.countdownConfig), accent);
  }

  // Фото фона конструктора отдаёт публичный эндпоинт лендинга; ключ содержит Date.now(), поэтому
  // он же служит версией для кэша браузера (как у аватарки).
  private builderVarsFor(landing: Landing, avatarUrl: string | null, data: Record<string, string>): Record<string, string> {
    const imageKey = resolveBuilderConfig(landing.builderConfig).background.imageKey;
    const imageUrl = imageKey
      ? `${process.env.API_URL}/api/v1/landings/${landing.id}/builder-background?v=${encodeURIComponent(imageKey.split('/').pop() || '')}`
      : null;
    return buildBuilderVars(landing.builderConfig, {
      imageUrl,
      avatarUrl,
      channelTitle: data.CHANNEL_TITLE || '',
      subscribersCount: data.SUBSCRIBERS_COUNT || '',
    });
  }

  // Живое превью конструктора в редакторе: конфиг ещё не сохранён, фото и аватар — blob: из
  // браузера или адреса уже загруженных файлов. Ссылки кнопок никуда не ведут.
  async renderBuilderPreview(options: {
    config: unknown;
    imageUrl?: string | null;
    avatarUrl?: string | null;
    channelTitle?: string;
    subscribersCount?: string;
    startScreen?: number;
  }): Promise<string> {
    const templatePath = path.join(this.templatesDir, BUILDER_TEMPLATE_ID, 'template.html');
    let html = this.stripStyleComments(await fs.readFile(templatePath, 'utf-8'));
    const vars: Record<string, string> = {
      ...buildBuilderVars(options.config, {
        imageUrl: options.imageUrl ?? null,
        avatarUrl: options.avatarUrl ?? null,
        channelTitle: options.channelTitle,
        subscribersCount: options.subscribersCount,
        startScreen: options.startScreen,
      }),
      TG_REDIRECT_URL: '#',
      META_TITLE: 'Предпросмотр',
      META_DESCRIPTION: '',
    };
    html = this.processConditionals(html, vars);
    for (const [key, value] of Object.entries(vars)) {
      html = html.replaceAll(`{{${key}}}`, value || '');
    }
    return html;
  }

  private async puckVarsFor(landingId: string, data: Record<string, string>): Promise<Record<string, string>> {
    const content = await this.prisma.landingPuckContent.findUnique({ where: { landingId } });
    return {
      PUCK_HTML: content?.html ?? '',
      PUCK_TITLE: content ? escapeHtmlText(puckPageTitle(content.data)) : '',
      PUCK_SUBSCRIBERS: formatSubscribersCount(data.SUBSCRIBERS_COUNT),
    };
  }

  // Четыре игровых шаблона рендерятся из одной общей вёрстки (templates/game), игру выбирает
  // {{GAME_KIND}} — см. game.util.ts.
  private templateFolder(templateId: string): string {
    return isGameTemplate(templateId) ? GAME_TEMPLATE_FOLDER : templateId;
  }

  private async renderTemplate(landing: Landing & { project: ProjectWithLandingData }): Promise<string> {
    const templatePath = path.join(this.templatesDir, this.templateFolder(landing.templateId!), 'template.html');
    let html = this.stripStyleComments(await fs.readFile(templatePath, 'utf-8'));

    const data = (landing.templateData as Record<string, string>) || {};

    // Кнопка ведёт не напрямую на tg://, а на собственный редирект-эндпоинт
    // (TrackingController.tgRedirect), который сам строит tg://-ссылку и отвечает 302.
    // Так надёжнее внутри ин-апп браузеров рекламных сетей (Facebook/Instagram/TikTok
    // WebView) — многие из них блокируют переход на кастомную схему прямо из <a href>,
    // но нормально проходят через https-редирект на нашем домене (запрос пользователя
    // 2026-07-02). ?code={{START_CODE}} — тот же одноразовый Redis-код с fbclid/ttclid/utm,
    // что и раньше, просто донесённый до бота через редирект, а не через SDK-перехват клика.
    const hasTelegramLink = !!buildTelegramLink(landing.project.channel);
    // Обычный сайт (ChannelType.WEBSITE, запрос пользователя 2026-09-03) — кнопка лендинга
    // ведёт прямо на сайт, а не в Telegram. websiteUrl тут не резолвится сразу в финальный
    // адрес — нужен req.query (fbclid/utm визита) для проброса на сайт, а renderTemplate() его
    // не получает (вызывается и без запроса — см. renderPreviewHtml). Резолв — в
    // injectTrackingScripts ниже, тем же приёмом, что уже применён к START_CODE.
    const hasWebsiteLink = landing.project.channel?.type === 'WEBSITE' && !!landing.project.channel?.websiteUrl;

    // Аватарка лендинга (запрос пользователя 2026-07-04): своя загруженная (Landing.avatarKey)
    // либо, если её нет, фото канала ("изначально как в канале") — оба случая отдаёт один и
    // тот же публичный эндпоинт (LandingsService.streamAvatar сам решает источник на лету).
    // data.CHANNEL_AVATAR (ручной URL из старого workflow) — фолбэк на случай лендингов,
    // созданных до этой фичи, где ничего из вышеперечисленного не задано.
    const hasOwnOrChannelAvatar = !!landing.avatarKey || !!landing.project.channel?.tgAvatarFileId;
    // ?v= — баг-фикс 2026-07-27 (запрос пользователя: "при загрузке аватарки она не
    // обновляется"): URL был статичным (всегда /landings/:id/avatar), а streamAvatar отдаёт
    // Cache-Control: max-age=86400 — после замены аватарки браузер молча показывал старую
    // картинку из кэша ещё сутки, потому что сам URL не менялся. avatarKey уже содержит
    // Date.now() в имени (см. uploadAvatar), поэтому это готовый версионирующий токен — при
    // каждой загрузке новый avatarKey → новый URL → новый кэш-слот в браузере.
    const channelAvatar = hasOwnOrChannelAvatar
      ? `${process.env.API_URL}/api/v1/landings/${landing.id}/avatar?v=${encodeURIComponent(landing.avatarKey || 'channel')}`
      : data.CHANNEL_AVATAR || '';

    // Конструктор (2026-10-20). Его ключи идут ПЕРВЫМИ: BUILDER_SCREENS сам содержит
    // {{TG_REDIRECT_URL}}, и подстановка ниже идёт в порядке ключей — экраны должны оказаться в
    // HTML раньше, чем заменяется ссылка.
    const builderVars = landing.templateId === BUILDER_TEMPLATE_ID ? this.builderVarsFor(landing, channelAvatar || null, data) : null;
    // Лендинг из Puck: разметка страницы собрана браузером при сохранении (см. puck.util.ts). Тоже
    // первой — внутри неё {{TG_REDIRECT_URL}}, {{CHANNEL_TITLE}}, {{CHANNEL_AVATAR}} и т.п.
    const puckVars = landing.templateId === PUCK_TEMPLATE_ID ? await this.puckVarsFor(landing.id, data) : null;

    const vars: Record<string, string> = {
      ...(builderVars ?? {}),
      ...(puckVars ?? {}),
      ...data,
      // Фолбэк для лендингов, созданных до этого поля (запрос пользователя 2026-07-21) —
      // templateData ещё не содержит SUBSCRIBERS_LABEL.
      SUBSCRIBERS_LABEL: data.SUBSCRIBERS_LABEL || 'подписчиков',
      CHANNEL_AVATAR: channelAvatar,
      META_TITLE: landing.metaTitle || builderVars?.BUILDER_TITLE || puckVars?.PUCK_TITLE || data.CHANNEL_TITLE || 'Закрытый канал',
      META_DESCRIPTION: landing.metaDescription || data.CHANNEL_DESCRIPTION || '',
      // landingId — чтобы редирект-эндпоинт мог найти персональную invite-ссылку ИМЕННО
      // этого лендинга (Landing.tgInviteLink) для точной пер-лендинговой атрибуции, а не
      // только общую ссылку канала.
      // TG_REDIRECT_BASE_URL (не API_URL) — отдельный публичный домен специально под этот
      // редирект (запрос пользователя 2026-07-20, "чтобы рекламные платформы не видели ссылку
      // к телеграмму") — тот же бэкенд физически, но домен не выдаёт связь с основным
      // продуктом при автоматическом сканировании ссылки в объявлении Facebook/TikTok.
      // API_URL по-прежнему используется для всего остального на этой странице (аватар,
      // data-api-url) — трогать его нельзя, он завязан на вебхуки Telegram/WhatsApp/Heleket.
      TG_REDIRECT_URL: hasTelegramLink
        ? `${process.env.TG_REDIRECT_BASE_URL}/api/v1/track/${landing.project.publicToken}/tg-redirect?code={{START_CODE}}&landingId=${landing.id}`
        : hasWebsiteLink
          ? '{{TG_REDIRECT_URL}}' // заменяется позже, в injectTrackingScripts (нужен req.query)
          : '',
      START_CODE: '{{START_CODE}}', // заменяется позже, в injectTrackingScripts
      CHANNEL_INITIAL: (data.CHANNEL_TITLE || 'C').charAt(0).toUpperCase(),
      // Для шаблонов с собственными статическими ассетами (например tg-invite-dark/bg.svg) —
      // хостятся на том же публичном CDN-бакете, что и track.js (см.
      // apps/api/scripts/publish-template-assets.js), не на приватном StorageService-бакете.
      CDN_URL: process.env.CDN_URL || '',
      COUNTDOWN_BLOCK: this.buildCountdownBlock(landing),
      // Игровые шаблоны (запрос пользователя 2026-10-18) — тексты и конфиг игры из Landing.gameConfig.
      ...(isGameTemplate(landing.templateId) ? buildGameVars(landing.templateId, landing.gameConfig) : {}),
    };

    html = this.processConditionals(html, vars);

    for (const [key, value] of Object.entries(vars)) {
      html = html.replaceAll(`{{${key}}}`, value || '');
    }

    return html;
  }

  // Дока обрабатывала только if-без-else, но шаблон minimal использует конструкцию с else —
  // без её поддержки фолбэк-ветка либо терялась, либо попадала в HTML как текст.
  private processConditionals(html: string, vars: Record<string, string>): string {
    return html.replace(
      /\{\{#if (\w+)\}\}([\s\S]*?)(?:\{\{else\}\}([\s\S]*?))?\{\{\/if\}\}/g,
      (_match, varName: string, ifContent: string, elseContent = '') => (vars[varName] ? ifContent : elseContent),
    );
  }

  // Баг-репорт 2026-07-27 ("фейсбук блокирует некоторые лендинги, возможно из-за связи с
  // телеграм") — разработческие CSS-комментарии внутри <style> (объясняют вёрстку, часто на
  // русском и/или упоминают telegram.org, см. templates/telegram-*/tg-invite-*) невидимы
  // визитёру, но остаются в исходнике HTML как есть, который может просканировать краулер
  // рекламной площадки. Вырезаем их из финального рендера — на вёрстку не влияет (CSS-комментарии
  // и так не отображаются), но чистит то, что реально уходит наружу в ответе сервера.
  private stripStyleComments(html: string): string {
    return html.replace(/<style>[\s\S]*?<\/style>/g, (styleBlock) => styleBlock.replace(/\/\*[\s\S]*?\*\//g, ''));
  }

  // Обычный сайт (ChannelType.WEBSITE, запрос пользователя 2026-09-03) — прокидывает
  // fbclid/utm/рекламные макросы визита на лендинг прямо в query адреса сайта, чтобы track.js
  // на самой странице сайта подхватил их через window.location.search (тот же принцип, что
  // уже использует сам SDK). В отличие от Telegram-веток, без промежуточного редирект-
  // эндпоинта — сайт открывается напрямую, поэтому query нужно смержить здесь, а не доверять
  // отдельному прокси-хендлеру.
  private buildWebsiteDestination(channel: TelegramLinkChannel | null, urlParams: URLSearchParams): string {
    if (!channel || channel.type !== 'WEBSITE' || !channel.websiteUrl) return '';
    try {
      const dest = new URL(channel.websiteUrl);
      for (const [key, value] of urlParams.entries()) {
        dest.searchParams.set(key, value);
      }
      return dest.toString();
    } catch {
      return '';
    }
  }

  // См. комментарий у вызова (injectTrackingScripts) — переживает переходный период сразу после
  // деплоя, когда ключ landing-visit-attribution:<landingId> ещё может быть старой строкой (SET)
  // с прежнего кода, до истечения её собственного TTL.
  private async rpushSelfHealing(key: string, value: string): Promise<void> {
    try {
      await this.redis.rpush(key, value);
    } catch (error) {
      if (String(error).includes('WRONGTYPE')) {
        await this.redis.del(key);
        await this.redis.rpush(key, value);
      } else {
        throw error;
      }
    }
  }

  // abTestGroupId — задан только когда этот конкретный заход пришёл через сплит A/B/n-группы
  // (см. renderByDomain), не когда лендинг просто СОСТОИТ в группе. Стемпится дальше на
  // Client/TrackingEvent (запрос пользователя 2026-08-20) — группа считает строго свой
  // собственный трафик, отдельно от того, что происходит с лендингом-участником по его прямым
  // ссылкам/собственной рекламе.
  private async injectTrackingScripts(html: string, project: ProjectWithLandingData, req: Request, landing: Landing, abTestGroupId?: string): Promise<string> {
    const startCode = nanoid(16);

    const urlParams = new URLSearchParams(req.query as Record<string, string>);

    // Кастомные имена query-параметров ссылки (запрос пользователя 2026-07-04, "получить
    // ссылку" с пикселем + рекламными макросами) — читаем входящий URL по карте проекта,
    // не по дефолтным именам, чтобы переименование в настройках реально работало.
    const paramMap = resolveParamMap(project.linkParamMap);
    const paramLookup = invertParamMap(paramMap);
    const adMacroData: Record<string, string | null> = {};
    for (const [actualName, semanticKey] of Object.entries(paramLookup)) {
      adMacroData[semanticKey] = decodeAdMacro(urlParams.get(actualName));
    }
    // Короткие коды баера/пикселя (запрос пользователя 2026-08-20: "сократим значения z=/pixel=
    // до коротких кодов, ОБЯЗАТЕЛЬНО с обратной совместимостью для старых ссылок") — разворачиваем
    // здесь же, ДО того как значения попадут в trackingData/attribution (start:<code> Redis-кэш и
    // PRIVATE_CHANNEL_REQUEST landing-visit-attribution ниже читают их напрямую как уже готовые
    // User.id/TrackingPixel.id, без своего собственного резолвинга). Длина сама отличает старый
    // формат (полный cuid) от нового короткого кода — см. common/short-code.util.ts.
    if (adMacroData.pixelId) adMacroData.pixelId = (await resolvePixelShortCode(this.prisma, adMacroData.pixelId)) ?? null;
    if (adMacroData.buyerRef) adMacroData.buyerRef = (await resolveBuyerShortCode(this.prisma, adMacroData.buyerRef)) ?? null;

    const trackingData = {
      fbclid: urlParams.get('fbclid'),
      ttclid: urlParams.get('ttclid'),
      // Snapchat сам дописывает ScCid к ссылке объявления (2026-11-26).
      scclid: urlParams.get('ScCid') || urlParams.get('sccid'),
      utmSource: urlParams.get('utm_source'),
      utmMedium: urlParams.get('utm_medium'),
      utmCampaign: decodeAdMacro(urlParams.get('utm_campaign')),
      utmContent: urlParams.get('utm_content'),
      ...adMacroData,
      ip: getClientIp(req),
      userAgent: req.headers['user-agent'],
      // countryCode (запрос пользователя 2026-07-29, Facebook Advanced Matching) — resolveVisitorCountry
      // уже отдаёт ISO alpha-2 (Cloudflare cf-ipcountry/geoip-lite), просто раньше нигде не
      // прокидывался дальше fbclid/ip/userAgent через тот же start:<code>-мост.
      countryCode: resolveVisitorCountry(req),
      landingUrl: req.url,
      // Запрос пользователя 2026-07-04 (диалоги) — для PERSONAL_DM это единственный способ
      // атрибутировать лендинг: код долетает как обычный текст первого сообщения (см.
      // buildTelegramLink &text=), TelegramPersonalService читает этот же блок по коду.
      landingId: landing.id,
      // Группа A/B/n-теста, через которую пришёл этот конкретный визит (см. комментарий у
      // параметра метода выше) — тот же мост, что и landingId, для PERSONAL_DM/BOT_DIRECT.
      abTestGroupId: abTestGroupId ?? null,
    };

    await this.redis.set(`start:${startCode}`, JSON.stringify(trackingData), 'EX', START_CODE_TTL_SECONDS);

    // Приблизительная страна для последующего вступления в приватный канал (запрос
    // пользователя 2026-07-04) — только PRIVATE_CHANNEL_REQUEST не имеет другого способа
    // привязать geo (вступление идёт напрямую через Telegram, минуя tg-redirect/start-код,
    // см. TelegramProvider.handleJoinRequest). Ключ по landingId, не по startCode — заявка на
    // вступление не несёт с собой startCode для этого режима, только invite-ссылку лендинга.
    // TTL — осознанно приблизительно (см. комментарий у LANDING_VISIT_TTL_SECONDS выше).
    // !isBotUserAgent(...) — баг-репорт пользователя 2026-07-29 (см. комментарий у
    // BOT_USER_AGENT_PATTERN выше): без этой проверки визит краулера-предпросмотрщика (общий
    // ключ на весь лендинг, "последний побеждает") мог затереть реальную атрибуцию настоящего
    // посетителя прямо перед вступлением в канал.
    if (project.channel?.type === 'TELEGRAM' && project.channel.tgMode === 'PRIVATE_CHANNEL_REQUEST' && !isBotUserAgent(trackingData.userAgent)) {
      const country = resolveVisitorCountry(req);
      if (country) await this.redis.set(`landing-visit-country:${landing.id}`, country, 'EX', LANDING_VISIT_TTL_SECONDS);

      // Полный блок атрибуции (fbclid/ttclid/utm/пиксель/рекламные макросы) — тот же приём,
      // что и для country выше: PRIVATE_CHANNEL_REQUEST не проходит через start:<code>
      // (заявка на вступление не несёт код, только invite-ссылку), поэтому нужен отдельный
      // кэш по landingId, читается в TelegramProvider.handleJoinRequest. Раньше здесь
      // кэшировался ТОЛЬКО buyerRef (`landing-visit-buyer`) — баг-репорт пользователя
      // 2026-07-23: у новых подписчиков в PRIVATE_CHANNEL_REQUEST не было вообще никаких
      // FB-данных (кампания/пиксель/fbclid), а Subscribe/Dialogue-события переставали
      // доходить до Facebook после того, как 2026-07-21 отправку без реальной атрибуции
      // отключили (см. TrackingService.recordEvent hasAdAttribution) — эта атрибуция
      // никогда и не долетала до клиента для этого режима канала.
      const attribution = {
        fbclid: trackingData.fbclid,
        ttclid: trackingData.ttclid,
        scclid: trackingData.scclid,
        // ip/userAgent/countryCode (запрос пользователя 2026-07-29, сверка с реальным примером
        // конкурента) — были доступны в trackingData прямо тут же, просто раньше не копировались
        // в этот отдельный кэш, из-за чего PRIVATE_CHANNEL_REQUEST-подписчики никогда не получали
        // их на Client, и Subscribe/Dialogue/Purchase уходили в Facebook с почти пустым user_data
        // (только external_id). fbp сюда не попадает при рендере страницы — cookie ставится
        // клиентским fbevents.js уже ПОСЛЕ ответа сервера, добавляется отдельно через
        // TrackingController.tgRedirect (?fbp= на клике по кнопке).
        ip: trackingData.ip,
        userAgent: trackingData.userAgent,
        countryCode: trackingData.countryCode,
        utmSource: trackingData.utmSource,
        utmMedium: trackingData.utmMedium,
        utmCampaign: trackingData.utmCampaign,
        utmContent: trackingData.utmContent,
        pixelId: adMacroData.pixelId,
        adId: adMacroData.adId,
        adName: adMacroData.adName,
        adsetId: adMacroData.adsetId,
        adsetName: adMacroData.adsetName,
        campaignId: adMacroData.campaignId,
        campaignName: adMacroData.campaignName,
        placement: adMacroData.placement,
        siteSourceName: adMacroData.siteSourceName,
        buyerRef: adMacroData.buyerRef,
        // Запрос пользователя 2026-08-20 — тот же мост, что и в trackingData выше, для
        // PRIVATE_CHANNEL_REQUEST (не проходит через start:<code>, см. комментарий у метода).
        abTestGroupId: abTestGroupId ?? null,
      };
      if (Object.values(attribution).some((v) => v != null)) {
        // Очередь визитов, не последнее значение (баг-репорт пользователя 2026-08-19, реальный
        // случай: клиент с чужим buyerId + клиенты вообще без buyerId + побитые рекламные
        // макросы на одном и том же лендинге) — раньше это был обычный SET, и комментарий выше
        // ("слишком долгий TTL повышает риск, что атрибуция ОДНОГО посетителя пришьётся к
        // вступлению СОВСЕМ ДРУГОГО человека") был известным, принятым тогда компромиссом; при
        // реальном трафике с нескольких объявлений/баеров на один лендинг риск оказался не
        // теоретическим — двое посетителей за 30-минутное окно перезаписывали друг друга, и
        // ПОСЛЕДНИЙ визит (в т.ч. без buyerRef или с чужим) прирастал к вступлению совсем другого
        // человека. RPUSH+LPOP вместо SET+GET — каждый визит встаёт в очередь, каждая заявка на
        // вступление разбирает её с начала (FIFO), а не читает одно и то же общее значение —
        // сохраняет тот же принцип "визит без явного вступления через TTL просто протухает"
        // (LTRIM ограничивает список на случай, если лендинг годами получает визиты без единого
        // вступления — не даёт ему расти бесконечно), но перестаёт путать атрибуцию РАЗНЫХ людей
        // друг с другом. Единственный оставшийся источник неточности — сам порядок: если кто-то
        // зашёл вторым, а вступил первым, ему может достаться атрибуция первого — тот же класс
        // приближения, что уже отдельно согласован для landing-visit-country ниже, но теперь
        // затрагивает только порядок внутри пары визитов, а не любые N визитов сразу.
        const key = `landing-visit-attribution:${landing.id}`;
        // Самоисцеление от переходного периода деплоя (найдено при живой проверке 2026-08-19):
        // ключ раньше был обычной строкой (SET), у уже существующих ключей, записанных ДО этого
        // деплоя, тип в Redis не меняется сам по себе, пока ключ не истечёт по старому TTL (до
        // 30 минут) — RPUSH на такой ключ бросает WRONGTYPE и уронил бы сам рендер лендинга для
        // живого посетителя. rpushSelfHealing подчищает такой ключ один раз и повторяет попытку.
        await this.rpushSelfHealing(key, JSON.stringify(attribution));
        await this.redis.ltrim(key, -500, -1);
        await this.redis.expire(key, LANDING_VISIT_TTL_SECONDS);
      }
    }

    html = html.replaceAll('{{START_CODE}}', startCode);

    // Таймер обратного отсчёта (запрос пользователя 2026-10-02) — подставляется ВСЕГДА, в т.ч.
    // пустой строкой при выключенной опции: иначе плейсхолдер остался бы в разметке видимым
    // текстом. Акцент полосы — {{PRIMARY_COLOR}} самого лендинга, чтобы блок не вносил второй
    // акцентный цвет (см. countdown.util.ts). У шаблона countdown-urgency таймер уже внутри
    // собственной вёрстки — там опция не применяется.
    html = html.replaceAll(COUNTDOWN_PLACEHOLDER, this.buildCountdownBlock(landing));

    // Обычный сайт (ChannelType.WEBSITE) — резолвим отложенный плейсхолдер из renderTemplate()
    // здесь, где уже есть req.query: прокидываем fbclid/utm/рекламные макросы визита прямо в
    // адрес сайта, чтобы track.js на самой странице сайта подхватил их через
    // window.location.search — без отдельного редирект-эндпоинта, сайт открывается напрямую.
    const websiteDestination = this.buildWebsiteDestination(project.channel, urlParams);
    if (websiteDestination) {
      html = html.replaceAll('{{TG_REDIRECT_URL}}', websiteDestination);
    }

    // Готовая ссылка на /tg-redirect с уже готовым startCode — вынесена один раз, используется
    // и ниже (autoRedirectUrl), и здесь. Раньше {{TG_REDIRECT_URL}} для Telegram-канала
    // подставлялся только в renderTemplate() (TEMPLATE-лендинги), а CUSTOM-лендинги вообще не
    // проходят через renderTemplate — клиент, загрузивший свой ZIP, не имел способа получить
    // готовую ссылку на кнопку и был вынужден вручную собирать сырой внутренний URL с
    // publicToken/landingId (баг-репорт пользователя 2026-09-04: "непонятно как должен быть
    // оформлен лендинг"). Безопасно для уже работающих TEMPLATE-лендингов: к этому месту
    // renderTemplate() уже заменил ЛЮБОЕ вхождение {{TG_REDIRECT_URL}} (Telegram/сайт/пусто —
    // все три ветки), так что replaceAll ниже находит для них ровно 0 совпадений и не более чем
    // тратит один проход по строке.
    const telegramJoinUrl = buildTelegramLink(project.channel)
      ? `${process.env.TG_REDIRECT_BASE_URL}/api/v1/track/${project.publicToken}/tg-redirect?code=${startCode}&landingId=${landing.id}`
      : '';
    if (telegramJoinUrl) {
      html = html.replaceAll('{{TG_REDIRECT_URL}}', telegramJoinUrl);
    }

    // Проект не привязан к одной платформе — пикселей одной и той же платформы
    // может быть несколько (несколько FB-аккаунтов и т.п.), поэтому ниже цикл,
    // а не одно фиксированное fbPixelId/ttPixelId.
    //
    // 2026-12-01 (ошибка Meta «Improve your rate of Meta Pixel events covered by Conversions
    // API»): если в ссылке указан пиксель, в браузер грузится ТОЛЬКО он — ровно как и в CAPI
    // (TrackingProcessor.sendToPlatforms шлёт событие только в event.pixelId). Раньше в лендинг
    // грузились все активные пиксели проекта (до 62), каждый получал из браузера PageView чужого
    // трафика, а через CAPI только свой — покрытие пикселя было ~доля его трафика на проекте.
    // Без пикселя в ссылке (или с неизвестным кодом) — все пиксели проекта, тоже как в CAPI.
    const linkPixelId = adMacroData.pixelId;
    const browserPixels = linkPixelId ? project.pixels.filter((p) => p.id === linkPixelId) : project.pixels;
    const fbPixels = browserPixels.filter((p) => p.platform === 'FACEBOOK');
    const ttPixels = browserPixels.filter((p) => p.platform === 'TIKTOK');
    const scPixels = browserPixels.filter((p) => p.platform === 'SNAPCHAT');
    // Один ID на PageView для браузерного пикселя и для CAPI (та же ошибка Meta): fbq получает
    // его как eventID, SDK — через data-pv-event-id и шлёт PageView с idempotencyKey = этот ID,
    // TrackingService делает его TrackingEvent.eventId, а FacebookCAPIService — event_id.
    // Раньше браузер получал случайный nanoid, CAPI — свой ID, и Meta не могла их сопоставить.
    const pageViewEventId = `pv_${nanoid(24)}`;

    // Авторедирект (запрос пользователя 2026-07-03) — переиспользует telegramJoinUrl выше вместо
    // повторного построения той же строки.
    const autoRedirectUrl =
      landing.autoRedirect && telegramJoinUrl
        ? telegramJoinUrl
        : landing.autoRedirect && websiteDestination
          ? websiteDestination
          : '';

    // age-gate-invite (запрос пользователя 2026-08-18) — единственный шаблон, где авторедирект
    // (если включён) не должен срабатывать сразу на загрузке страницы, а только когда
    // посетитель дойдёт до попапа 2 (попап 1 — просто вопрос "18+?", там редиректу не место).
    // track.js читает этот атрибут и вместо немедленного редиректа кладёт функцию в
    // window.tcrm.triggerAutoRedirect — сам template.html вызывает её в JS-обработчике клика
    // "Да"/POPUP1_YES_TEXT, ровно в момент открытия попапа 2 (см. apps/sdk/src/browser.ts).
    // Дополнительный попап (запрос клиентов 2026-10-02) — пока он висит поверх лендинга,
    // авторедирект и подсказка TikTok должны ждать ровно так же, как на age-gate-invite: иначе
    // посетителя унесло бы в Telegram, не дав ответить на вопрос. Сам попап (см. ниже) вызывает
    // window.tcrm.triggerAutoRedirect() при нажатии кнопки "следующий шаг" — тем же вызовом, что
    // и template.html у age-gate-invite.
    const extraPopupActive =
      landing.extraPopupEnabled &&
      landing.templateId !== AGE_GATE_TEMPLATE_ID &&
      landing.templateId !== BUILDER_TEMPLATE_ID &&
      landing.templateId !== PUCK_TEMPLATE_ID;

    // Игровые шаблоны (запрос пользователя 2026-10-18): авторедирект и подсказка TikTok ждут,
    // пока посетитель доиграет — скрипт шаблона сам вызывает triggerAutoRedirect после выигрыша.
    // Конструктор с несколькими экранами: авторедирект ждёт, пока посетитель дойдёт до последнего
    // вопроса (скрипт шаблона сам зовёт triggerAutoRedirect).
    const builderMultiStep = landing.templateId === BUILDER_TEMPLATE_ID && resolveBuilderConfig(landing.builderConfig).screens.length > 1;
    // Puck: несколько шагов или попап — скрипт шаблона сам зовёт triggerAutoRedirect в конце.
    const puckDeferred = landing.templateId === PUCK_TEMPLATE_ID && puckNeedsDeferredRedirect(html);
    const deferAutoRedirect =
      landing.templateId === AGE_GATE_TEMPLATE_ID || extraPopupActive || isGameTemplate(landing.templateId) || builderMultiStep || puckDeferred;

    // Карта параметров (§ выше) прокидывается браузерному SDK тем же способом, что и
    // data-landing-id — иначе track.js не будет знать, под каким кастомным именем искать
    // ad_id/campaign_id/... в window.location.search этого конкретного проекта.
    const paramMapAttr = JSON.stringify(paramMap).replace(/"/g, '&quot;');

    const trackScriptUrl = `${process.env.CDN_URL}/track.js${sdkVersionHash ? `?v=${sdkVersionHash}` : ''}`;

    // Тексты попапа-подсказки (§ TiktokHintTextsDto) — тем же приёмом, что data-param-map: один
    // JSON-атрибут, а не 7 отдельных data-*, и только пропущенные/пустые ключи объекта попадают
    // в SDK, который сам подставляет свой встроенный английский дефолт на каждый отсутствующий
    // ключ (см. apps/sdk/src/browser.ts) — так что здесь достаточно передать as-is, без
    // подстановки дефолтов на бэкенде.
    const tiktokHintTextsAttr =
      landing.tiktokBrowserHint && landing.tiktokHintTexts
        ? `\n        data-tiktok-hint-texts="${JSON.stringify(landing.tiktokHintTexts).replace(/"/g, '&quot;')}"`
        : '';

    // Отложенный показ подсказки TikTok на age-gate-invite (запрос пользователя 2026-08-27, "на
    // 2-попаповом лендинге подсказка должна показываться только на втором/финальном попапе") —
    // тот же deferAutoRedirect выше (единственный шаблон с двумя попапами), тот же приём: SDK не
    // показывает подсказку сразу на попапе 1, а кладёт запуск в window.tcrm.triggerAutoRedirect,
    // который template.html уже и так вызывает ровно в момент открытия попапа 2 — самому шаблону
    // ничего менять не нужно (см. apps/sdk/src/browser.ts).
    const tiktokHintDeferAttr = landing.tiktokBrowserHint && deferAutoRedirect ? `\n        data-tiktok-hint-defer="true"` : '';

    let trackingScripts = `
<script src="${trackScriptUrl}"
        data-project-id="${project.publicToken}"
        data-api-url="${process.env.API_URL}/api/v1"
        data-landing-id="${landing.id}"
        data-pv-event-id="${pageViewEventId}"${abTestGroupId ? `\n        data-ab-test-group-id="${abTestGroupId}"` : ''}
        data-param-map="${paramMapAttr}"${autoRedirectUrl ? `\n        data-auto-redirect-url="${autoRedirectUrl}"` : ''}${autoRedirectUrl && deferAutoRedirect ? `\n        data-auto-redirect-defer="true"` : ''}${landing.leadOnClick === false ? `\n        data-lead-on-click="false"` : ''}${landing.leadOnAutoRedirect ? `\n        data-lead-on-auto-redirect="true"` : ''}${landing.tiktokBrowserHint ? `\n        data-tiktok-browser-hint="true"` : ''}${tiktokHintTextsAttr}${tiktokHintDeferAttr}
        async></script>
${
  fbPixels.length > 0
    ? `
<!-- Facebook Pixel -->
<script>
!function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?
n.callMethod.apply(n,arguments):n.queue.push(arguments)};
if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';
n.queue=[];t=b.createElement(e);t.async=!0;
t.src=v;s=b.getElementsByTagName(e)[0];
s.parentNode.insertBefore(t,s)}(window,document,'script',
'https://connect.facebook.net/en_US/fbevents.js');
${fbPixels.map((p) => `fbq('init','${p.pixelId}');`).join('\n')}
fbq('track','PageView',{},{eventID:'${pageViewEventId}'});
</script>
${fbPixels
  .map(
    (p) =>
      `<noscript><img height="1" width="1" style="display:none" src="https://www.facebook.com/tr?id=${p.pixelId}&ev=PageView&noscript=1"/></noscript>`,
  )
  .join('\n')}`
    : ''
}
${
  ttPixels.length > 0
    ? `
<!-- TikTok Pixel -->
<script>
!function(w,d,t){w.TiktokAnalyticsObject=t;var ttq=w[t]=w[t]||[];
ttq.methods=["page","track","identify","instances","debug","on","off","once","ready","alias","group","enableCookie","disableCookie"];
ttq.setAndDefer=function(t,e){t[e]=function(){t.push([e].concat(Array.prototype.slice.call(arguments,0)))}};
for(var i=0;i<ttq.methods.length;i++)ttq.setAndDefer(ttq,ttq.methods[i]);
ttq.instance=function(t){for(var e=ttq._i[t]||[],n=0;n<ttq.methods.length;n++)ttq.setAndDefer(e,ttq.methods[n]);return e};
ttq.load=function(e,n){var i="https://analytics.tiktok.com/i18n/pixel/events.js",o=document.createElement("script");
o.type="text/javascript";o.async=!0;o.src=i+"?sdkid="+e+"&lib="+t;
var a=document.getElementsByTagName("script")[0];a.parentNode.insertBefore(o,a)};
${ttPixels.map((p) => `ttq.load('${p.pixelId}');`).join('\n')}
ttq.page();}(window,document,'ttq');
</script>`
    : ''
}
${
  scPixels.length > 0
    ? `
<!-- Snap Pixel -->
<script>
(function(e,t,n){if(e.snaptr)return;var a=e.snaptr=function(){a.handleRequest?a.handleRequest.apply(a,arguments):a.queue.push(arguments)};
a.queue=[];var s='script',r=t.createElement(s);r.async=!0;r.src=n;var u=t.getElementsByTagName(s)[0];
u.parentNode.insertBefore(r,u);})(window,document,'https://sc-static.net/scevent.min.js');
${scPixels.map((p) => `snaptr('init',${JSON.stringify(p.pixelId.trim())},{});`).join('\n')}
snaptr('track','PAGE_VIEW',{client_dedup_id:'${pageViewEventId}'});
</script>`
    : ''
}`;

    if (FLAG_EMOJI_RE.test(html)) trackingScripts += flagPolyfillScript();

    if (html.includes('</head>')) {
      html = html.replace('</head>', `${trackingScripts}\n</head>`);
    } else if (html.includes('<!-- TRACKING_PLACEHOLDER -->')) {
      html = html.replace('<!-- TRACKING_PLACEHOLDER -->', trackingScripts);
    } else {
      html = trackingScripts + html;
    }

    // Разметка дополнительного попапа — в КОНЕЦ body, а не в head: оверлей перекрывает лендинг
    // собственным z-index, а его скрипт обращается к уже существующему в DOM элементу, без
    // ожидания DOMContentLoaded. Конечный ресурс для кнопки "FINAL" — та же готовая ссылка, что
    // подставляется в {{TG_REDIRECT_URL}} (Telegram-переход или адрес сайта для ChannelType.WEBSITE).
    if (extraPopupActive) {
      const popupHtml = renderExtraPopupHtml(resolveExtraPopup(landing.extraPopupConfig), telegramJoinUrl || websiteDestination || '');
      html = html.includes('</body>') ? html.replace('</body>', `${popupHtml}\n</body>`) : html + popupHtml;
    }

    return html;
  }

}
