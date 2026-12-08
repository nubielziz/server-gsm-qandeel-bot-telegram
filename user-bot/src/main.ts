// The start of the user bot: read the configuration, check the bot token with Telegram, start receiving updates and the
// notice feed, and stop cleanly on a signal.
import { ConfigError, Poller, TelegramApi, createLogger, createWebhookHandler } from '@gsm-bots/shared';
import { BackendClient } from './backend/client';
import { UserBot } from './bot/bot';
import { loadConfig } from './config';
import { NoticeFeed } from './notices';
import { OpenRouterInterpreter } from './voice/interpreter';
import { OpenRouterTranscriber } from './voice/transcriber';

/** The command menu Telegram shows in the chat. */
const COMMANDS = [
  { command: 'menu', description: 'Main menu' },
  { command: 'order', description: 'Place a new order' },
  { command: 'orders', description: 'Your latest orders' },
  { command: 'balance', description: 'Your balance' },
  { command: 'find', description: 'Search the services' },
  { command: 'cancel', description: 'Leave the order you are filling in' },
  { command: 'help', description: 'How the bot works' },
  { command: 'unlink', description: 'Disconnect this chat from your account' },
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
  const logger = createLogger({ level: config.logLevel, component: 'user-bot' });
  const api = new TelegramApi({ token: config.telegram.botToken, logger });
  const backend = new BackendClient({ ...config.backend, logger });

  const me = await api.getMe();
  await api.setMyCommands(COMMANDS);

  const bot = new UserBot({
    api,
    backend,
    config,
    logger,
    username: me.username,
    // Derived from the service key, so the tags of the log cannot be recomputed without it, and never the key itself.
    logSalt: new Bun.CryptoHasher('sha256').update(`log-salt:${config.backend.key}`).digest('hex'),
    ...(config.voice
      ? {
          voice: {
            transcriber: new OpenRouterTranscriber({
              apiKey: config.voice.apiKey,
              model: config.voice.model,
              timeoutMs: config.voice.timeoutMs,
              dataCollection: config.voice.dataCollection,
              logger,
            }),
            ...(config.voice.meaningModel === undefined
              ? {}
              : {
                  interpreter: new OpenRouterInterpreter({
                    apiKey: config.voice.apiKey,
                    model: config.voice.meaningModel,
                    timeoutMs: config.voice.meaningTimeoutMs,
                    dataCollection: config.voice.dataCollection,
                    logger,
                  }),
                }),
            settings: config.voice,
          },
        }
      : {}),
  });
  logger.info(
    config.voice ? 'Voice search is on.' : 'Voice search is off.',
    config.voice
      ? {
          model: config.voice.model,
          meaning: config.voice.meaningModel ?? 'off',
          trial: config.voice.onlyUserIds !== undefined,
        }
      : {},
  );
  const feed = new NoticeFeed({
    api,
    backend,
    shopOrigin: config.shop.origin,
    pollSeconds: config.noticePollSeconds,
    protectResults: config.protectResults,
    logger,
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
  logger.info('The user bot is running.', { bot: me.username, mode: config.telegram.mode, port: config.http.port });

  let stopping = false;
  const stop = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    logger.info('Stopping.', { signal });
    void (async () => {
      await poller?.stop();
      await server.stop();
      await feed.stop();
      // Give the updates already taken a moment to finish; an order in flight is safe either way (its key is its own).
      await Promise.race([bot.idle(), new Promise((resolve) => setTimeout(resolve, 10_000))]);
      process.exit(0);
    })();
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error';
  // Start-up failures only (a wrong token, Telegram unreachable): the text is passed through the same redaction as the log.
  createLogger({ level: 'error', component: 'user-bot' }).error('The user bot could not start.', { reason: message });
  process.exit(1);
});
