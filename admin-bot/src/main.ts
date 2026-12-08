// The start of the admin bot: read the configuration, check the bot token with Telegram, start the notice feed and the
// receiving of updates, and stop cleanly on a signal.
import { ConfigError, Poller, TelegramApi, createLogger, createWebhookHandler } from '@gsm-bots/shared';
import { BackendClient } from './backend/client';
import { KNOWN_KINDS } from './backend/schemas';
import { AdminBot } from './bot/bot';
import { loadConfig } from './config';
import { NoticeFeed } from './notices';

/** The command menu Telegram shows in a private chat. */
const COMMANDS = [
  { command: 'status', description: 'Whether the bot is working' },
  { command: 'id', description: 'The id of this chat' },
  { command: 'help', description: 'What this bot does' },
] as const;

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    if (error instanceof ConfigError) {
      // The one line written without the logger: the logger's level is part of what failed to load.
      process.stderr.write(`Configuration error: ${error.message}\n`);
      process.exit(78);
    }
    throw error;
  }
  const logger = createLogger({ level: config.logLevel, component: 'admin-bot' });
  const api = new TelegramApi({ token: config.telegram.botToken, logger });
  const backend = new BackendClient({ ...config.backend, logger });
  // Derived from the service key, so the tags of the log cannot be recomputed without it, and never the key itself.
  const logSalt = new Bun.CryptoHasher('sha256').update(`log-salt:${config.backend.key}`).digest('hex');

  const me = await api.getMe();
  await api.setMyCommands(COMMANDS);

  const feed = new NoticeFeed({
    api,
    backend,
    chats: config.notify.chats,
    sendIntervalSeconds: config.notify.sendIntervalSeconds,
    pollSeconds: config.notify.pollSeconds,
    protectContent: config.notify.protectContent,
    ...(config.console.origin !== undefined ? { consoleOrigin: config.console.origin } : {}),
    logSalt,
    logger,
  });
  const bot = new AdminBot({
    api,
    config,
    logger,
    username: me.username,
    logSalt,
    status: () => feed.status(),
    onChatSeen: (chatId) => feed.chatSeen(chatId),
  });

  const webhook = config.telegram.webhook;
  const onWebhook = webhook ? createWebhookHandler(webhook.secret, bot.handle, logger) : undefined;
  const server = Bun.serve({
    hostname: config.http.host,
    port: config.http.port,
    // A webhook update is a few kilobytes; nothing else is accepted with a body.
    maxRequestBodySize: 512 * 1024,
    fetch: (request) => {
      const path = new URL(request.url).pathname;
      if (request.method === 'GET' && path === '/healthz') return new Response('ok');
      if (webhook && onWebhook && path === webhook.path) return onWebhook(request);
      return new Response(null, { status: 404 });
    },
    error: () => new Response(null, { status: 500 }),
  });

  let poller: Poller | undefined;
  if (webhook) {
    await api.setWebhook(webhook.url, webhook.secret);
  } else {
    poller = new Poller(api, bot.handle, logger);
    await poller.start();
  }
  feed.start();
  logger.info('The admin bot is running.', {
    bot: me.username,
    mode: config.telegram.mode,
    port: config.http.port,
    chats: config.notify.chats.length,
  });
  const unsent = KNOWN_KINDS.filter((kind) => !config.notify.chats.some((chat) => chat.kinds.includes(kind)));
  if (unsent.length > 0) {
    logger.warn('No chat gets these kinds: they are acknowledged without being sent.', { kinds: unsent.join(', ') });
  }

  let stopping = false;
  const stop = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    logger.info('Stopping.', { signal });
    void (async () => {
      await poller?.stop();
      await server.stop();
      // The round in progress ends first: what it sent is reported, so it is not sent again after the restart.
      await Promise.race([feed.stop(), new Promise((resolve) => setTimeout(resolve, 20_000))]);
      await Promise.race([bot.idle(), new Promise((resolve) => setTimeout(resolve, 5_000))]);
      process.exit(0);
    })();
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error';
  // Start-up failures only (a wrong token, Telegram unreachable): the text is passed through the same redaction as the log.
  createLogger({ level: 'error', component: 'admin-bot' }).error('The admin bot could not start.', { reason: message });
  process.exit(1);
});
