// Отправка файла бэкапа в Telegram одним документом через MTProto (запрос пользователя
// 2026-12-01: «довольно мелкие части… одной»). У HTTP Bot API лимит 50 МБ, а бот через
// MTProto (GramJS, тот же API_ID/API_HASH, что у личных аккаунтов CRM) может загрузить до 2 ГБ.
// Использование: node scripts/db-backup-send.js <файл> "<подпись>"
// Env: BACKUP_BOT_TOKEN, BACKUP_CHAT_ID, TELEGRAM_API_ID, TELEGRAM_API_HASH, BACKUP_SESSION_FILE.
const fs = require('fs');
const path = require('path');
const { TelegramClient, Api } = require(path.join(__dirname, '../node_modules/telegram'));
const { StringSession } = require(path.join(__dirname, '../node_modules/telegram/sessions'));

(async () => {
  const [file, caption = ''] = process.argv.slice(2);
  const { BACKUP_BOT_TOKEN, BACKUP_CHAT_ID, TELEGRAM_API_ID, TELEGRAM_API_HASH } = process.env;
  const sessionFile = process.env.BACKUP_SESSION_FILE || '/root/db-backups/.bot-session';
  if (!file || !BACKUP_BOT_TOKEN || !BACKUP_CHAT_ID || !TELEGRAM_API_ID || !TELEGRAM_API_HASH) {
    console.error('нужны файл и BACKUP_BOT_TOKEN/BACKUP_CHAT_ID/TELEGRAM_API_ID/TELEGRAM_API_HASH');
    process.exit(2);
  }
  const saved = fs.existsSync(sessionFile) ? fs.readFileSync(sessionFile, 'utf8').trim() : '';
  const client = new TelegramClient(new StringSession(saved), Number(TELEGRAM_API_ID), TELEGRAM_API_HASH, {
    connectionRetries: 5,
  });
  client.setLogLevel('error');
  // Сессию бота храним, чтобы не логиниться токеном каждый день (у Telegram лимит на вход).
  await client.start({ botAuthToken: BACKUP_BOT_TOKEN });
  fs.writeFileSync(sessionFile, client.session.save(), { mode: 0o600 });

  // Бот уже переписывался с этим пользователем, для ботов Telegram принимает access_hash 0.
  const peer = new Api.InputPeerUser({ userId: BigInt(BACKUP_CHAT_ID), accessHash: BigInt(0) });
  if (process.env.BACKUP_TEST_ONLY) {
    await client.sendMessage(peer, { message: caption || 'проверка' });
    console.log('тестовое сообщение отправлено');
  } else {
    const size = fs.statSync(file).size;
    let last = 0;
    await client.sendFile(peer, {
      file,
      caption,
      forceDocument: true,
      workers: 8,
      progressCallback: (p) => {
        const pct = Math.floor(p * 100);
        if (pct >= last + 10) {
          last = pct;
          console.log(`загрузка ${pct}% из ${(size / 1048576).toFixed(0)} МБ`);
        }
      },
    });
    console.log('отправлено');
  }
  await client.disconnect();
  process.exit(0);
})().catch((e) => {
  console.error('ошибка отправки:', e && e.message ? e.message : e);
  process.exit(1);
});
