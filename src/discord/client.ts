import { Client, Events, GatewayIntentBits } from 'discord.js';
import { redactSecret } from '../config/env.js';

export interface DiscordClientLike {
  readonly channels: {
    fetch(id: string): Promise<unknown>;
  };
  login(token: string): Promise<string>;
  destroy(): Promise<void> | void;
  isReady(): boolean;
  once(event: string, listener: (...args: unknown[]) => void): unknown;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface DiscordBotClientOptions {
  readonly token: string;
  readonly clientFactory?: () => DiscordClientLike;
  readonly onWarn?: (message: string) => void;
  readonly onError?: (error: Error) => void;
}

/**
 * Wraps the discord.js Client with minimal least-privilege intents (Guilds only).
 * Does not subscribe to message content, public channels, or DM events.
 */
export class DiscordBotClient {
  private readonly token: string;
  private readonly client: DiscordClientLike;
  private connected = false;

  constructor(options: DiscordBotClientOptions) {
    if (!options.token || !options.token.trim()) {
      throw new Error('Discord bot token is required to initialize DiscordBotClient.');
    }

    this.token = options.token.trim();
    this.client = options.clientFactory
      ? options.clientFactory()
      : (new Client({
          // Least-privilege intent: only Guild metadata for private log channel resolution.
          intents: [GatewayIntentBits.Guilds],
        }) as unknown as DiscordClientLike);

    this.registerSafetyHandlers(options.onWarn, options.onError);
  }

  private registerSafetyHandlers(
    onWarn?: (message: string) => void,
    onError?: (error: Error) => void,
  ): void {
    this.client.on(Events.Error, (err: unknown) => {
      const safeError = err instanceof Error ? err : new Error('Unknown Discord client error');
      if (onError) {
        onError(safeError);
      }
    });

    this.client.on(Events.Warn, (msg: unknown) => {
      if (onWarn && typeof msg === 'string') {
        onWarn(msg);
      }
    });
  }

  public getClient(): DiscordClientLike {
    return this.client;
  }

  public isReady(): boolean {
    return this.connected && this.client.isReady();
  }

  /**
   * Connects the Discord client and waits for the ClientReady event.
   * Never logs or leaks the raw bot token on failure.
   */
  public async connect(): Promise<void> {
    if (this.isReady()) {
      return;
    }

    const readyPromise = new Promise<void>((resolve) => {
      if (this.client.isReady()) {
        resolve();
        return;
      }
      this.client.once(Events.ClientReady, () => {
        resolve();
      });
    });

    try {
      await this.client.login(this.token);
      await readyPromise;
      this.connected = true;
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Unknown login failure';
      const sanitizedReason = reason.replaceAll(this.token, redactSecret(this.token));
      throw new Error(`Failed to connect Discord client: ${sanitizedReason}`);
    }
  }

  public async disconnect(): Promise<void> {
    this.connected = false;
    await this.client.destroy();
  }
}
