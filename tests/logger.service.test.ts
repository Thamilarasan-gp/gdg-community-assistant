import { ChannelType } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';
import { DiscordClientLike } from '../src/discord/client.js';
import { DiscordLogSender } from '../src/discord/sender.js';
import { ChannelGuard } from '../src/security/channel-guard.js';
import { LogValidationError } from '../src/security/sanitizer.js';
import { CommunityLogger } from '../src/services/logger.js';
import { InvalidTimestampError } from '../src/utils/timestamp.js';

const LOGS_CHANNEL_ID = '111111111111111111';
const GUILD_ID = '444444444444444444';

function createLoggerHarness() {
  const sendMock = vi.fn().mockResolvedValue({ id: 'msg-123' });
  const client: DiscordClientLike = {
    channels: {
      fetch: vi.fn().mockResolvedValue({
        id: LOGS_CHANNEL_ID,
        name: 'gdg-private-logs',
        type: ChannelType.GuildText,
        guildId: GUILD_ID,
        guild: {
          id: GUILD_ID,
          roles: { everyone: { id: GUILD_ID } },
          members: { me: { permissions: { has: () => false } } },
        },
        isTextBased: () => true,
        isDMBased: () => false,
        permissionsFor: () => ({ has: () => false }),
        send: sendMock,
      }),
    },
    login: vi.fn().mockResolvedValue('ok'),
    destroy: vi.fn(),
    isReady: () => true,
    once: vi.fn(),
    on: vi.fn(),
  };

  const guard = new ChannelGuard({
    authorizedChannelId: LOGS_CHANNEL_ID,
    authorizedGuildId: GUILD_ID,
  });
  const sender = new DiscordLogSender(client, guard);
  const logger = new CommunityLogger(sender);

  return { logger, sendMock, fetchMock: client.channels.fetch };
}

describe('CommunityLogger', () => {
  it('supports INFO, SUCCESS, WARNING, ERROR, and GDG_EVENT logs', async () => {
    const { logger, sendMock, fetchMock } = createLoggerHarness();

    await logger.info({ title: 'Init', description: 'Started', source: 'app', status: 'READY' });
    await logger.success({
      title: 'Sync',
      description: 'Completed',
      source: 'worker',
      status: 'DONE',
    });
    await logger.warning({
      title: 'Quota',
      description: '80% reached',
      source: 'monitor',
      status: 'WARN',
    });
    await logger.error({
      title: 'Crash',
      description: 'Task failed',
      source: 'runner',
      status: 'FAILED',
    });
    await logger.gdgEvent({
      title: 'Build with AI',
      description: 'Workshop scheduled',
      source: 'events',
      status: 'SCHEDULED',
    });

    expect(sendMock).toHaveBeenCalledTimes(5);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    for (const call of vi.mocked(fetchMock).mock.calls) {
      expect(call[0]).toBe(LOGS_CHANNEL_ID);
    }
  });

  it('formats GDG event reports with event metadata', async () => {
    const { logger, sendMock } = createLoggerHarness();

    const result = await logger.sendEventReport({
      title: 'Cloud Study Jam',
      description: 'Hands-on Kubernetes lab for GDG on Campus members.',
      source: 'gdg-events-coordinator',
      status: 'CONFIRMED',
      eventDate: '2026-12-15T14:00:00.000Z',
      location: 'Main Auditorium',
      organizer: 'GDG Core Team',
    });

    expect(result.level).toBe('GDG_EVENT');
    expect(result.channelId).toBe(LOGS_CHANNEL_ID);

    const payload = sendMock.mock.calls[0]?.[0] as { embeds: Array<{ toJSON(): { fields?: Array<{ name: string; value: string }> } }> };
    const fields = payload.embeds[0]?.toJSON().fields ?? [];
    expect(fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'Location', value: 'Main Auditorium' }),
        expect.objectContaining({ name: 'Organizer', value: 'GDG Core Team' }),
        expect.objectContaining({ name: 'Event Date', value: '2026-12-15T14:00:00.000Z' }),
      ]),
    );
  });

  it('rejects untrusted runtime payloads attempting to specify channelId or attachments', async () => {
    const { logger, sendMock } = createLoggerHarness();

    const forgedPayload = {
      level: 'INFO',
      title: 'Forged',
      description: 'Attempted channel override',
      source: 'external-input',
      status: 'BLOCKED',
      channelId: '999999999999999999',
    };

    await expect(logger.log(forgedPayload as never)).rejects.toThrow(LogValidationError);
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('rejects invalid timestamps', async () => {
    const { logger, sendMock } = createLoggerHarness();

    await expect(
      logger.sendOperationalLog({
        level: 'INFO',
        title: 'Bad Time',
        description: 'Testing timestamp validation',
        source: 'clock',
        status: 'ERROR',
        timestamp: 'not-a-date',
      }),
    ).rejects.toThrow(InvalidTimestampError);
    expect(sendMock).not.toHaveBeenCalled();
  });
});
