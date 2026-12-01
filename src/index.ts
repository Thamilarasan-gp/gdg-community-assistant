import { AppConfig, loadEnv } from './config/env.js';
import { DiscordBotClient } from './discord/client.js';
import { DiscordLogSender } from './discord/sender.js';
import { ChannelGuard } from './security/channel-guard.js';
import { CommunityLogger } from './services/logger.js';

export interface BotApplication {
  readonly config: AppConfig;
  readonly client: DiscordBotClient;
  readonly channelGuard: ChannelGuard;
  readonly sender: DiscordLogSender;
  readonly logger: CommunityLogger;
  start(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * Composes the GDG Community Assistant bot application from validated config.
 */
export function createBotApplication(config: AppConfig = loadEnv()): BotApplication {
  const channelGuard = new ChannelGuard({
    authorizedChannelId: config.discordLogsChannelId,
    authorizedGuildId: config.discordGuildId,
    announcementsChannelId: config.discordAnnouncementsChannelId,
  });

  const client = new DiscordBotClient({
    token: config.discordBotToken,
    onWarn: (message) => {
      console.warn(`[DiscordClient][WARN] ${message}`);
    },
    onError: (error) => {
      console.error(`[DiscordClient][ERROR] ${error.message}`);
    },
  });

  const sender = new DiscordLogSender(client.getClient(), channelGuard);
  const logger = new CommunityLogger(sender);

  return {
    config,
    client,
    channelGuard,
    sender,
    logger,
    async start(): Promise<void> {
      await client.connect();
      await logger.info({
        title: 'GDG Community Assistant Online',
        description: 'Private logging bot initialized and connected to the authorized logs channel.',
        source: 'bot-lifecycle',
        status: 'ACTIVE',
      });
    },
    async stop(): Promise<void> {
      await client.disconnect();
    },
  };
}

async function runMain(): Promise<void> {
  const app = createBotApplication();

  const shutdown = async (signal: string): Promise<void> => {
    console.info(`Received ${signal}. Shutting down GDG Community Assistant...`);
    await app.stop();
    process.exit(0);
  };

  process.once('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.once('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  await app.start();
  console.info(
    `GDG Community Assistant started. Logging strictly restricted to channel ${app.channelGuard.getAuthorizedChannelId()}.`,
  );
}

if (require.main === module) {
  runMain().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Fatal startup error';
    console.error(`[StartupError] ${message}`);
    process.exit(1);
  });
}

export * from './ai/classifier.js';
export * from './ai/event-extractor.js';
export * from './ai/event-schema.js';
export * from './ai/gemini.js';
export * from './config/env.js';
export * from './discord/client.js';
export * from './discord/embed-payload.js';
export * from './discord/embeds.js';
export * from './discord/sender.js';
export * from './gmail/client.js';
export * from './gmail/fetch-emails.js';
export * from './gmail/filters.js';
export * from './gmail/mime-parser.js';
export * from './gmail/oauth.js';
export * from './security/channel-guard.js';
export * from './security/sanitizer.js';
export * from './services/logger.js';
export * from './types/logs.js';
export * from './utils/timestamp.js';
