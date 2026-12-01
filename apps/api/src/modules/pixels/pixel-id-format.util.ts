import { BadRequestException } from '@nestjs/common';
import { PixelPlatform } from '@prisma/client';

// Проверка, что ID пикселя похож на ID своей платформы (запрос пользователя 2026-09-17). Найдено на
// боевых данных: 12 активных пикселей были заведены как Facebook с ID формата TikTok
// ("D9QFQU3C77U97D5QCT70"). Facebook отвечал на каждое событие "Invalid OAuth access token —
// Cannot parse access token", и события не доходили ни до Facebook, ни до TikTok — тысячи
// отказов за месяц, незаметных в интерфейсе.
//
// Формат: ID пикселя Facebook (dataset id) — только цифры; код пикселя TikTok — латиница в
// верхнем регистре вместе с цифрами. Проверка намеренно грубая — ловит именно перепутанную
// платформу, а не пытается полностью описать формат каждой из них.
const FACEBOOK_PIXEL_ID = /^\d{10,20}$/;
const DIGITS_ONLY = /^\d+$/;
// Snap Pixel ID (2026-11-26): в документации Snap не описан явно, все примеры — UUID
// (1ec32188-754e-4be2-8e55-c949a984a39f). Проверяем мягко: латиница/цифры/дефисы, без пробелов и
// кавычек (ID вставляется в код пикселя на лендинге), и отсекаем перепутанные платформы.
const SNAPCHAT_PIXEL_ID = /^[A-Za-z0-9-]{8,64}$/;
const UUID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SNAP_HINT = 'Этот ID похож на пиксель Snapchat (формат UUID с дефисами). Для него выберите платформу Snapchat.';

export function assertPixelIdMatchesPlatform(platform: PixelPlatform, rawPixelId: string): void {
  const pixelId = rawPixelId.trim();
  if (platform === 'FACEBOOK' && !FACEBOOK_PIXEL_ID.test(pixelId)) {
    const looksLikeTikTok = /^[A-Z0-9]{15,30}$/.test(pixelId) && /[A-Z]/.test(pixelId);
    if (UUID_LIKE.test(pixelId)) throw new BadRequestException(SNAP_HINT);
    throw new BadRequestException(
      looksLikeTikTok
        ? 'Этот ID похож на код пикселя TikTok. Для него выберите платформу TikTok — ID пикселя Facebook состоит только из цифр.'
        : 'ID пикселя Facebook состоит только из цифр (10–20 знаков). Скопируйте его в Events Manager → Источники данных.',
    );
  }
  if (platform === 'TIKTOK' && UUID_LIKE.test(pixelId)) throw new BadRequestException(SNAP_HINT);
  if (platform === 'TIKTOK' && DIGITS_ONLY.test(pixelId)) {
    throw new BadRequestException(
      'Этот ID похож на пиксель Facebook (только цифры). Для него выберите платформу Facebook — код пикселя TikTok содержит буквы.',
    );
  }
  if (platform === 'SNAPCHAT') {
    if (DIGITS_ONLY.test(pixelId)) {
      throw new BadRequestException('Этот ID похож на пиксель Facebook (только цифры). Для него выберите платформу Facebook.');
    }
    if (/^[A-Z0-9]{15,30}$/.test(pixelId) && !pixelId.includes('-')) {
      throw new BadRequestException('Этот ID похож на код пикселя TikTok. Для него выберите платформу TikTok.');
    }
    if (!SNAPCHAT_PIXEL_ID.test(pixelId)) {
      throw new BadRequestException('ID пикселя Snapchat — латиница, цифры и дефисы (обычно вида 1ec32188-754e-4be2-8e55-c949a984a39f). Скопируйте его в Ads Manager → Events Manager.');
    }
  }
}
