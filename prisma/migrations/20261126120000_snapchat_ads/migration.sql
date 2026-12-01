-- Snapchat Ads (2026-11-26): платформа пикселя, источник ссылки на бота, клик-ID ScCid у клиента.
ALTER TYPE "PixelPlatform" ADD VALUE IF NOT EXISTS 'SNAPCHAT';
ALTER TYPE "BotLinkSource" ADD VALUE IF NOT EXISTS 'SNAPCHAT';
ALTER TABLE "Client" ADD COLUMN IF NOT EXISTS "scclid" TEXT;
