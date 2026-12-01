import { ChannelType, EmbedBuilder, Events } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';
import { DiscordBotClient, DiscordClientLike } from '../src/discord/client.js';
import { DiscordDeliveryError, DiscordLogSender } from '../src/discord/sender.js';
import { ChannelGuard, UnauthorizedChannelError } from '../src/security/channel-guard.js';

const LOGS_CHANNEL_ID = '111111111111111111';
const OTHER_CHANNEL_ID = '222222222222222222';
const GUILD_ID = '444444444444444444';

function createMockClient(
  sendImpl: ReturnType<typeof vi.fn>,
  channelOverrides?: Partial<{ id: string; name: string; type: ChannelType }>,
): DiscordClientLike {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  let ready = false;

  const mockChannel = {
    id: channelOverrides?.id ?? LOGS_CHANNEL_ID,
    name: channelOverrides?.name ?? 'gdg-private-logs',
    type: channelOverrides?.type ?? ChannelType.GuildText,
    guildId: GUILD_ID,
    guild: {
      id: GUILD_ID,
      roles: { everyone: { id: GUILD_ID } },
      members: {
        me: {
          permissions: { has: () => false },
        },
      },
    },
    isTextBased: () => true,
    isDMBased: () => false,
    permissionsFor: () => ({ has: () => false }),
    send: sendImpl,
  };

  return {
    channels: {
      fetch: vi.fn().mockResolvedValue(mockChannel),
    },
    login: vi.fn().mockImplementation(async () => {
      ready = true;
      for (const handler of listeners.get(Events.ClientReady) ?? []) {
        handler();
      }
      return 'ok';
    }),
    destroy: vi.fn().mockImplementation(async () => {
      ready = false;
    }),
    isReady: () => ready,
    once(event: string, listener: (...args: unknown[]) => void) {
      const existing = listeners.get(event) ?? [];
      existing.push(listener);
      listeners.set(event, existing);
      return this;
    },
    on(event: string, listener: (...args: unknown[]) => void) {
      const existing = listeners.get(event) ?? [];
      existing.push(listener);
      listeners.set(event, existing);
      return this;
    },
  };
}

describe('DiscordBotClient', () => {
  it('connects, becomes ready, and disconnects cleanly', async () => {
    const sendMock = vi.fn();
    const mockClient = createMockClient(sendMock);
    const botClient = new DiscordBotClient({
      token: 'fake_discord_bot_token_for_unit_tests_only_123456',
      clientFactory: () => mockClient,
    });

    expect(botClient.isReady()).toBe(false);
    await botClient.connect();
    expect(botClient.isReady()).toBe(true);
    await botClient.disconnect();
    expect(botClient.isReady()).toBe(false);
  });

  it('redacts token if login error message echoes it', async () => {
    const secretToken = 'fake_discord_bot_token_for_unit_tests_only_123456';
    const mockClient = createMockClient(vi.fn());
    mockClient.login = vi.fn().mockRejectedValue(new Error(`Invalid token: ${secretToken}`));

    const botClient = new DiscordBotClient({
      token: secretToken,
      clientFactory: () => mockClient,
    });

    await expect(botClient.connect()).rejects.toThrow(/\[REDACTED\]/);
    await expect(botClient.connect()).rejects.not.toThrow(secretToken);
  });
});

describe('DiscordLogSender', () => {
  const guard = new ChannelGuard({
    authorizedChannelId: LOGS_CHANNEL_ID,
    authorizedGuildId: GUILD_ID,
  });

  const sampleEmbed = new EmbedBuilder().setTitle('Test').setDescription('Hello');

  it('sends strictly to DISCORD_LOGS_CHANNEL_ID with allowedMentions disabled', async () => {
    const sendMock = vi.fn().mockResolvedValue({ id: 'msg-1' });
    const mockClient = createMockClient(sendMock);
    const sender = new DiscordLogSender(mockClient, guard);

    const result = await sender.sendEmbed(sampleEmbed);

    expect(result).toEqual({ messageId: 'msg-1', channelId: LOGS_CHANNEL_ID });
    expect(mockClient.channels.fetch).toHaveBeenCalledWith(LOGS_CHANNEL_ID);
    expect(sendMock).toHaveBeenCalledWith({
      embeds: [sampleEmbed],
      allowedMentions: { parse: [] },
    });
  });

  it('rejects any unauthorized channel ID before fetching or sending', async () => {
    const sendMock = vi.fn();
    const mockClient = createMockClient(sendMock);
    const sender = new DiscordLogSender(mockClient, guard);

    await expect(sender.sendEmbed(sampleEmbed, OTHER_CHANNEL_ID)).rejects.toThrow(
      UnauthorizedChannelError,
    );
    expect(mockClient.channels.fetch).not.toHaveBeenCalled();
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('retries safely on HTTP 429 rate limits and succeeds', async () => {
    const sleepMock = vi.fn().mockResolvedValue(undefined);
    const sendMock = vi
      .fn()
      .mockRejectedValueOnce({ status: 429, retryAfter: 250, message: 'Rate limited' })
      .mockResolvedValueOnce({ id: 'msg-after-retry' });

    const mockClient = createMockClient(sendMock);
    const sender = new DiscordLogSender(mockClient, guard, {
      maxRetries: 2,
      sleep: sleepMock,
    });

    const result = await sender.sendEmbed(sampleEmbed);
    expect(result.messageId).toBe('msg-after-retry');
    expect(sleepMock).toHaveBeenCalledWith(250);
    expect(sendMock).toHaveBeenCalledTimes(2);
  });

  it('does not retry non-retryable 403 errors and never falls back to another channel', async () => {
    const sleepMock = vi.fn();
    const sendMock = vi.fn().mockRejectedValue({ status: 403, message: 'Missing Access' });
    const mockClient = createMockClient(sendMock);
    const sender = new DiscordLogSender(mockClient, guard, {
      maxRetries: 2,
      sleep: sleepMock,
    });

    await expect(sender.sendEmbed(sampleEmbed)).rejects.toThrow(DiscordDeliveryError);
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sleepMock).not.toHaveBeenCalled();
    expect(mockClient.channels.fetch).toHaveBeenCalledTimes(1);
    expect(mockClient.channels.fetch).toHaveBeenCalledWith(LOGS_CHANNEL_ID);
  });
});
