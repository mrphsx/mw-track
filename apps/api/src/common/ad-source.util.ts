import { Prisma } from '@prisma/client';

// Источник рекламного трафика клиента — по клик-ID платформы (fbclid / ttclid / ScCid). Раньше
// одно и то же CASE-выражение было скопировано ~10 раз по статистике; с появлением Snapchat
// (2026-11-26) вынесено сюда, чтобы топы, сводки и фильтры не разъезжались. Порядок важен:
// если у клиента почему-то несколько клик-ID, побеждает первый (Facebook → TikTok → Snapchat),
// как и в ClientsService.clickPlatform.
export const AD_SOURCES = ['FACEBOOK', 'TIKTOK', 'SNAPCHAT'] as const;
export type AdSource = (typeof AD_SOURCES)[number];

function col(alias: string | undefined, name: string): Prisma.Sql {
  return Prisma.raw(alias ? `${alias}."${name}"` : `"${name}"`);
}

export function adSourceSql(alias?: string): Prisma.Sql {
  return Prisma.sql`(CASE WHEN ${col(alias, 'fbclid')} IS NOT NULL THEN 'FACEBOOK' WHEN ${col(alias, 'ttclid')} IS NOT NULL THEN 'TIKTOK' WHEN ${col(alias, 'scclid')} IS NOT NULL THEN 'SNAPCHAT' END)`;
}

export function hasAdSourceSql(alias?: string): Prisma.Sql {
  return Prisma.sql`(${col(alias, 'fbclid')} IS NOT NULL OR ${col(alias, 'ttclid')} IS NOT NULL OR ${col(alias, 'scclid')} IS NOT NULL)`;
}

export function noAdSourceSql(alias?: string): Prisma.Sql {
  return Prisma.sql`(${col(alias, 'fbclid')} IS NULL AND ${col(alias, 'ttclid')} IS NULL AND ${col(alias, 'scclid')} IS NULL)`;
}
