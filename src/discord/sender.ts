import { DiscordAPIError, EmbedBuilder, HTTPError, RateLimitError } from 'discord.js';
import { ChannelGuard } from '../security/channel-guard.js';
import { DiscordClientLike } from './client.js';

export interface DiscordSenderOptions {
  readonly maxRetries?: number | undefined;
  readonly baseBackoffMs?: number | undefined;
  readonly maxRetryWaitMs?: number | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
}

export class DiscordDeliveryError extends Error {
  public readonly statusCode?: number | undefined;
  public readonly retryable: boolean;

  constructor(message: string, options?: { statusCode?: number | undefined; retryable?: boolean }) {
    super(message);
    this.name = 'DiscordDeliveryError';
    this.statusCode = options?.statusCode;
    this.retryable = options?.retryable ?? false;
  }
}

interface RetryClassification {
  readonly retryable: boolean;
  readonly waitMs: number;
  readonly statusCode?: number | undefined;
  readonly safeMessage: string;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Sends Discord embeds strictly to the single authorized private logs channel,
 * handling Discord API errors, rate limits (HTTP 429), and transient 5xx failures.
 */
export class DiscordLogSender {
  private readonly client: DiscordClientLike;
  private readonly channelGuard: ChannelGuard;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly maxRetryWaitMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    client: DiscordClientLike,
    channelGuard: ChannelGuard,
    options?: DiscordSenderOptions,
  ) {
    this.client = client;
    this.channelGuard = channelGuard;
    this.maxRetries = options?.maxRetries ?? 2;
    this.baseBackoffMs = options?.baseBackoffMs ?? 500;
    this.maxRetryWaitMs = options?.maxRetryWaitMs ?? 10_000;
    this.sleep = options?.sleep ?? defaultSleep;
  }

  /**
   * Sends a validated EmbedBuilder to DISCORD_LOGS_CHANNEL_ID.
   * If `requestedChannelId` is provided, ChannelGuard rejects anything other than
   * DISCORD_LOGS_CHANNEL_ID; no fallback channel is ever used.
   */
  public async sendEmbed(
    embed: EmbedBuilder,
    requestedChannelId?: string,
  ): Promise<{ messageId: string; channelId: string }> {
    const channelId =
      requestedChannelId !== undefined
        ? this.channelGuard.assertAuthorizedChannel(requestedChannelId)
        : this.channelGuard.getAuthorizedChannelId();

    const channel = await this.fetchAuthorizedChannel(channelId);
    this.channelGuard.assertChannelSecurityPosture(channel);

    let attempt = 0;
    while (true) {
      try {
        // Explicitly disallow mentions and never include content or file attachments.
        const sent = await channel.send({
          embeds: [embed],
          allowedMentions: { parse: [] },
        });
        return { messageId: sent.id, channelId };
      } catch (error) {
        const classification = this.classifyError(error, attempt);
        if (!classification.retryable || attempt >= this.maxRetries) {
          throw new DiscordDeliveryError(classification.safeMessage, {
            statusCode: classification.statusCode,
            retryable: classification.retryable,
          });
        }

        attempt += 1;
        await this.sleep(Math.min(classification.waitMs, this.maxRetryWaitMs));
      }
    }
  }

  private async fetchAuthorizedChannel(channelId: string): Promise<unknown> {
    try {
      return await this.client.channels.fetch(channelId);
    } catch (error) {
      const classification = this.classifyError(error, 0);
      throw new DiscordDeliveryError(
        `Failed to fetch authorized logs channel: ${classification.safeMessage}`,
        { statusCode: classification.statusCode, retryable: false },
      );
    }
  }

  private classifyError(error: unknown, attempt: number): RetryClassification {
    const backoff = this.baseBackoffMs * 2 ** attempt;

    if (error instanceof RateLimitError) {
      const waitMs = Math.max(error.retryAfter, backoff);
      return {
        retryable: true,
        waitMs,
        statusCode: 429,
        safeMessage: `Discord rate limit encountered (retryAfter=${error.retryAfter}ms).`,
      };
    }

    if (error instanceof DiscordAPIError || error instanceof HTTPError) {
      const status = error.status;
      if (status === 429) {
        return {
          retryable: true,
          waitMs: backoff,
          statusCode: 429,
          safeMessage: 'Discord API returned HTTP 429 Too Many Requests.',
        };
      }
      if (status >= 500 && status < 600) {
        return {
          retryable: true,
          waitMs: backoff,
          statusCode: status,
          safeMessage: `Discord transient server error (HTTP ${status}).`,
        };
      }
      return {
        retryable: false,
        waitMs: 0,
        statusCode: status,
        safeMessage: `Discord API error (HTTP ${status}): ${error.message}`,
      };
    }

    // Handle duck-typed rate-limit or HTTP status errors in tests / network layer
    if (error && typeof error === 'object') {
      const candidate = error as { status?: unknown; retryAfter?: unknown; message?: unknown };
      const status = typeof candidate.status === 'number' ? candidate.status : undefined;
      const retryAfter = typeof candidate.retryAfter === 'number' ? candidate.retryAfter : undefined;
      const message = typeof candidate.message === 'string' ? candidate.message : 'Unknown error';

      if (status === 429 || retryAfter !== undefined) {
        return {
          retryable: true,
          waitMs: Math.max(retryAfter ?? backoff, 0),
          statusCode: 429,
          safeMessage: `Discord rate limit encountered: ${message}`,
        };
      }

      if (status !== undefined && status >= 500 && status < 600) {
        return {
          retryable: true,
          waitMs: backoff,
          statusCode: status,
          safeMessage: `Discord server error (HTTP ${status}): ${message}`,
        };
      }

      if (status !== undefined) {
        return {
          retryable: false,
          waitMs: 0,
          statusCode: status,
          safeMessage: `Discord API error (HTTP ${status}): ${message}`,
        };
      }
    }

    return {
      retryable: false,
      waitMs: 0,
      safeMessage: error instanceof Error ? error.message : 'Unknown Discord delivery error',
    };
  }
}
