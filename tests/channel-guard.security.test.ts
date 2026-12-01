import { ChannelType, PermissionFlagsBits } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';
import {
  ChannelGuard,
  ChannelSecurityPolicyError,
  GuardedDiscordChannel,
  UnauthorizedChannelError,
} from '../src/security/channel-guard.js';

const LOGS_CHANNEL_ID = '111111111111111111';
const OTHER_CHANNEL_ID = '222222222222222222';
const ANNOUNCEMENTS_CHANNEL_ID = '333333333333333333';
const GUILD_ID = '444444444444444444';

function createChannelMock(overrides?: {
  id?: string;
  name?: string;
  type?: ChannelType;
  guildId?: string;
  isTextBased?: boolean;
  isDMBased?: boolean;
  botAdmin?: boolean;
  everyoneCanView?: boolean;
  everyoneCanSend?: boolean;
}): GuardedDiscordChannel {
  const everyoneRole = { id: GUILD_ID };
  const botAdmin = overrides?.botAdmin ?? false;
  const everyoneCanView = overrides?.everyoneCanView ?? false;
  const everyoneCanSend = overrides?.everyoneCanSend ?? false;

  return {
    id: overrides?.id ?? LOGS_CHANNEL_ID,
    name: overrides?.name ?? 'gdg-private-logs',
    type: overrides?.type ?? ChannelType.GuildText,
    guildId: overrides?.guildId ?? GUILD_ID,
    guild: {
      id: overrides?.guildId ?? GUILD_ID,
      roles: { everyone: everyoneRole },
      members: {
        me: {
          permissions: {
            has: (perm: bigint) => (perm === PermissionFlagsBits.Administrator ? botAdmin : false),
          },
        },
      },
    },
    isTextBased: () => overrides?.isTextBased ?? true,
    isDMBased: () => overrides?.isDMBased ?? false,
    permissionsFor: () => ({
      has: (perm: bigint) => {
        if (perm === PermissionFlagsBits.ViewChannel) return everyoneCanView;
        if (perm === PermissionFlagsBits.SendMessages) return everyoneCanSend;
        return false;
      },
    }),
    send: vi.fn().mockResolvedValue({ id: '999999999999999999' }),
  };
}

describe('ChannelGuard security enforcement', () => {
  const guard = new ChannelGuard({
    authorizedChannelId: LOGS_CHANNEL_ID,
    authorizedGuildId: GUILD_ID,
    announcementsChannelId: ANNOUNCEMENTS_CHANNEL_ID,
  });

  it('authorizes only DISCORD_LOGS_CHANNEL_ID', () => {
    expect(guard.getAuthorizedChannelId()).toBe(LOGS_CHANNEL_ID);
    expect(guard.assertAuthorizedChannel(LOGS_CHANNEL_ID, 'gdg-private-logs')).toBe(
      LOGS_CHANNEL_ID,
    );
  });

  it('rejects every other channel ID', () => {
    expect(() => guard.assertAuthorizedChannel(OTHER_CHANNEL_ID)).toThrow(
      UnauthorizedChannelError,
    );
    expect(() => guard.assertAuthorizedChannel(ANNOUNCEMENTS_CHANNEL_ID)).toThrow(
      UnauthorizedChannelError,
    );
    expect(() => guard.assertAuthorizedChannel('')).toThrow(UnauthorizedChannelError);
    expect(() => guard.assertAuthorizedChannel('general')).toThrow(UnauthorizedChannelError);
    expect(() => guard.assertAuthorizedChannel(null)).toThrow(UnauthorizedChannelError);
  });

  it('never permits publishing to #announcements regardless of channel ID', () => {
    expect(() => guard.assertAuthorizedChannel(LOGS_CHANNEL_ID, 'announcements')).toThrow(
      UnauthorizedChannelError,
    );
    expect(() => guard.assertAuthorizedChannel(LOGS_CHANNEL_ID, '#Announcements')).toThrow(
      UnauthorizedChannelError,
    );

    const announcementsByType = createChannelMock({
      id: LOGS_CHANNEL_ID,
      type: ChannelType.GuildAnnouncement,
    });
    expect(() => guard.assertChannelSecurityPosture(announcementsByType)).toThrow(
      UnauthorizedChannelError,
    );
  });

  it('rejects DM channels and non-text channels', () => {
    const dmChannel = createChannelMock({ isDMBased: true });
    expect(() => guard.assertChannelSecurityPosture(dmChannel)).toThrow(UnauthorizedChannelError);

    const voiceChannel = createChannelMock({ isTextBased: false, type: ChannelType.GuildVoice });
    expect(() => guard.assertChannelSecurityPosture(voiceChannel)).toThrow(
      ChannelSecurityPolicyError,
    );
  });

  it('rejects channels belonging to an unauthorized guild', () => {
    const foreignChannel = createChannelMock({ guildId: '999999999999999999' });
    expect(() => guard.assertChannelSecurityPosture(foreignChannel)).toThrow(
      UnauthorizedChannelError,
    );
  });

  it('rejects execution if the bot has Administrator permission', () => {
    const adminBotChannel = createChannelMock({ botAdmin: true });
    expect(() => guard.assertChannelSecurityPosture(adminBotChannel)).toThrow(
      ChannelSecurityPolicyError,
    );
  });

  it('rejects public channels accessible by @everyone', () => {
    const publicViewChannel = createChannelMock({ everyoneCanView: true });
    expect(() => guard.assertChannelSecurityPosture(publicViewChannel)).toThrow(
      ChannelSecurityPolicyError,
    );

    const publicSendChannel = createChannelMock({ everyoneCanSend: true });
    expect(() => guard.assertChannelSecurityPosture(publicSendChannel)).toThrow(
      ChannelSecurityPolicyError,
    );
  });

  it('accepts a private GuildText logs channel without Administrator permission', () => {
    const validPrivateChannel = createChannelMock();
    expect(() => guard.assertChannelSecurityPosture(validPrivateChannel)).not.toThrow();
  });

  it('fails closed when bot guild permissions or @everyone permissions are missing', () => {
    const missingBotPerms: GuardedDiscordChannel = {
      ...createChannelMock(),
      guild: {
        id: GUILD_ID,
        roles: { everyone: { id: GUILD_ID } },
        members: { me: null },
      },
    };
    expect(() => guard.assertChannelSecurityPosture(missingBotPerms)).toThrow(
      ChannelSecurityPolicyError,
    );

    const nullEveryonePerms: GuardedDiscordChannel = {
      ...createChannelMock(),
      permissionsFor: () => null,
    };
    expect(() => guard.assertChannelSecurityPosture(nullEveryonePerms)).toThrow(
      ChannelSecurityPolicyError,
    );
  });
});
