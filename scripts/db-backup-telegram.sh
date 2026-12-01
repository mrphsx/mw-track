#!/usr/bin/env bash
# Ежедневный бэкап базы CRM в Telegram (запрос пользователя 2026-12-01).
#
# Снимает pg_dump (custom-формат, сжатие zstd) из контейнера postgres, режет на части по 49 МБ
# (лимит бота на отправку файла — 50 МБ) и шлёт их в один чат. Бот ничего не принимает и никому
# не отвечает: он только отправляет файлы в BACKUP_CHAT_ID.
#
# Настройки — в .env.prod (не в git): BACKUP_BOT_TOKEN, BACKUP_CHAT_ID.
# Расписание — /etc/cron.d/mw-track-db-backup (00:00 МСК = 21:00 UTC).
#
# Восстановление:
#   cat trafficcrm-*.dump.part-* > trafficcrm.dump
#   docker exec -i mw-track-postgres-1 pg_restore -U trafficcrm -d <пустая_база> --no-owner < trafficcrm.dump
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE="$ROOT/.env.prod"
BACKUP_DIR="${BACKUP_DIR:-/root/db-backups}"
CONTAINER="${PG_CONTAINER:-mw-track-postgres-1}"
KEEP_LOCAL=2
PART_SIZE="49m"

read_env() { grep -E "^$1=" "$ENV_FILE" | tail -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//'; }
TOKEN="$(read_env BACKUP_BOT_TOKEN)"
CHAT_ID="$(read_env BACKUP_CHAT_ID)"
DB_USER="$(read_env POSTGRES_USER)"; DB_USER="${DB_USER:-trafficcrm}"
DB_NAME="$(read_env POSTGRES_DB)"; DB_NAME="${DB_NAME:-trafficcrm}"
[ -n "$TOKEN" ] && [ -n "$CHAT_ID" ] || { echo "BACKUP_BOT_TOKEN/BACKUP_CHAT_ID не заданы в $ENV_FILE" >&2; exit 1; }

API="https://api.telegram.org/bot$TOKEN"
mkdir -p "$BACKUP_DIR"
exec 9>"$BACKUP_DIR/.lock"
flock -n 9 || { echo "Бэкап уже идёт" >&2; exit 0; }

send_text() {
  curl -s -m 30 -X POST "$API/sendMessage" -d chat_id="$CHAT_ID" -d parse_mode=HTML --data-urlencode "text=$1" >/dev/null
}

# Отправка файла с повторами: при 429 ждём retry_after, при сетевой ошибке — 10 с.
send_file() {
  local file="$1" caption="$2" attempt resp retry
  for attempt in 1 2 3 4 5 6; do
    resp="$(curl -s -m 600 -X POST "$API/sendDocument" -F chat_id="$CHAT_ID" -F "document=@$file" --form-string "caption=$caption" -F disable_notification=true)"
    if echo "$resp" | grep -q '"ok":true'; then return 0; fi
    retry="$(echo "$resp" | grep -o '"retry_after":[0-9]*' | cut -d: -f2)"
    echo "sendDocument $file попытка $attempt: $resp" >&2
    sleep "${retry:-10}"
  done
  return 1
}

STAMP="$(TZ=Europe/Moscow date +%Y-%m-%d_%H%M)"
NAME="trafficcrm-$STAMP.dump"
FILE="$BACKUP_DIR/$NAME"
START=$(date +%s)

if ! docker exec "$CONTAINER" pg_dump -U "$DB_USER" -d "$DB_NAME" -Fc --compress=zstd:6 > "$FILE.tmp" 2> "$BACKUP_DIR/last-error.log"; then
  send_text "❌ <b>Бэкап базы не снят</b> ($STAMP МСК)
$(tail -c 500 "$BACKUP_DIR/last-error.log")"
  rm -f "$FILE.tmp"; exit 1
fi
mv "$FILE.tmp" "$FILE"
SIZE_H="$(du -h "$FILE" | cut -f1)"
SHA="$(sha256sum "$FILE" | cut -c1-16)"
DUMP_SEC=$(( $(date +%s) - START ))

PARTS_DIR="$BACKUP_DIR/parts-$STAMP"
mkdir -p "$PARTS_DIR"
split -b "$PART_SIZE" -d -a 3 "$FILE" "$PARTS_DIR/$NAME.part-"
mapfile -t PARTS < <(ls "$PARTS_DIR" | sort)
TOTAL=${#PARTS[@]}

send_text "🗄 <b>Бэкап базы MWTRACK</b> — $STAMP МСК
Размер: $SIZE_H, частей: $TOTAL, снят за ${DUMP_SEC} с
sha256: <code>$SHA…</code>

Восстановить: скачать все части и склеить
<code>cat $NAME.part-* &gt; $NAME</code>
затем <code>pg_restore --no-owner -d &lt;база&gt; $NAME</code>"

FAILED=0
i=0
for part in "${PARTS[@]}"; do
  i=$((i + 1))
  send_file "$PARTS_DIR/$part" "$NAME · часть $i/$TOTAL" || FAILED=$((FAILED + 1))
done
rm -rf "$PARTS_DIR"

if [ "$FAILED" -gt 0 ]; then
  send_text "⚠️ <b>Бэкап $STAMP:</b> не отправлено частей: $FAILED из $TOTAL. Файл остался на сервере: <code>$FILE</code>"
else
  send_text "✅ Бэкап $STAMP отправлен целиком ($TOTAL из $TOTAL), за $(( $(date +%s) - START )) с."
fi

# На сервере держим только последние KEEP_LOCAL дампов.
ls -1t "$BACKUP_DIR"/trafficcrm-*.dump 2>/dev/null | tail -n +$((KEEP_LOCAL + 1)) | xargs -r rm -f
exit 0
