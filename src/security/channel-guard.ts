const SNOWFLAKE_REGEX = /^\d{17,20}$/;

const BLOCKED_CHANNEL_NAMES = new Set(['announcements', 'announcement']);

/**
 * Discord REST channel type integers (avoids importing `discord.js` in Workers).
 */
export const DISCORD_CHANNEL_TYPE = {
  GuildText: 0,
  DM: 1,
  GuildVoice: 2,
  GroupDM: 3,
  GuildAnnouncement: 5,
  PublicThread: 11,
  PrivateThread: 12,
} as const;

/**
 * Discord permission bitflags (avoids importing `discord.js` in Workers).
 */
export const DISCORD_PERMISSION_FLAGS = {
  Administrator: 1n << 3n,
  ViewChannel: 1n << 10n,
  SendMessages: 1n << 11n,
} as const;

export class UnauthorizedChannelError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnauthorizedChannelError';
  }
}

export class ChannelSecurityPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChannelSecurityPolicyError';
  }
}

export interface ChannelGuardConfig {
  readonly authorizedChannelId: string;
  readonly authorizedGuildId?: string | undefined;
  readonly announcementsChannelId?: string | undefined;
}

export interface PermissionCheckResult {
  has(permission: bigint): boolean;
}

/**
 * Minimal structural interface representing a Discord channel inspected by ChannelGuard.
 * Compatible with discord.js GuildTextBasedChannel, REST adapters, and test doubles.
 */
export interface GuardedDiscordChannel {
  readonly id: string;
  readonly name?: string | undefined;
  readonly type: number;
  readonly guildId?: string | undefined;
  readonly guild?: {
    readonly id: string;
    readonly roles?: {
      readonly everyone?: unknown;
    } | undefined;
    readonly members?: {
      readonly me?: {
        readonly permissions?: PermissionCheckResult | undefined;
      } | null | undefined;
    } | undefined;
  } | undefined;
  isTextBased(): boolean;
  isDMBased?(): boolean;
  permissionsFor?(target: unknown): PermissionCheckResult | null;
  send(payload: {
    embeds: unknown[];
    allowedMentions: { parse: [] };
  }): Promise<{ id: string }>;
}

function normalizeChannelName(name: string | undefined): string {
  return (name ?? '').trim().replace(/^#/, '').toLowerCase();
}

/**
 * Enforces strict single-channel authorization and least-privilege Discord posture.
 * Only DISCORD_LOGS_CHANNEL_ID is ever permitted as a destination.
 */
export class ChannelGuard {
  private readonly authorizedChannelId: string;
  private readonly authorizedGuildId?: string | undefined;
  private readonly announcementsChannelId?: string | undefined;

  constructor(config: ChannelGuardConfig) {
    const channelId = config.authorizedChannelId?.trim() ?? '';
    if (!SNOWFLAKE_REGEX.test(channelId)) {
      throw new UnauthorizedChannelError(
        'Authorized logs channel ID must be a valid Discord Snowflake (17-20 digits).',
      );
    }

    if (config.announcementsChannelId && config.announcementsChannelId === channelId) {
      throw new UnauthorizedChannelError(
        'Security violation: #announcements cannot be configured as the authorized logs channel.',
      );
    }

    this.authorizedChannelId = channelId;
    this.authorizedGuildId = config.authorizedGuildId;
    this.announcementsChannelId = config.announcementsChannelId;
  }

  /**
   * Returns the single immutable authorized destination channel ID.
   */
  public getAuthorizedChannelId(): string {
    return this.authorizedChannelId;
  }

  /**
   * Authorizes a target channel ID before any lookup or send attempt.
   * Rejects every ID other than DISCORD_LOGS_CHANNEL_ID, malformed IDs, and #announcements.
   */
  public assertAuthorizedChannel(candidateChannelId: unknown, channelName?: string): string {
    if (typeof candidateChannelId !== 'string' || !SNOWFLAKE_REGEX.test(candidateChannelId.trim())) {
      throw new UnauthorizedChannelError(
        'Rejected destination: channel ID is missing or not a valid Discord Snowflake.',
      );
    }

    const normalizedId = candidateChannelId.trim();
    const normalizedName = normalizeChannelName(channelName);

    if (BLOCKED_CHANNEL_NAMES.has(normalizedName)) {
      throw new UnauthorizedChannelError(
        'Rejected destination: publishing to #announcements is strictly prohibited.',
      );
    }

    if (this.announcementsChannelId && normalizedId === this.announcementsChannelId) {
      throw new UnauthorizedChannelError(
        'Rejected destination: target matches blocked #announcements channel ID.',
      );
    }

    if (normalizedId !== this.authorizedChannelId) {
      throw new UnauthorizedChannelError(
        `Rejected unauthorized channel destination (${normalizedId}). Only DISCORD_LOGS_CHANNEL_ID is permitted.`,
      );
    }

    return this.authorizedChannelId;
  }

  /**
   * Verifies runtime security posture of the resolved Discord channel (fail-closed):
   * - Exact match with DISCORD_LOGS_CHANNEL_ID
   * - Never #announcements or GuildAnnouncement channel type
   * - Not a DM channel, must be text-based
   * - Matches DISCORD_GUILD_ID if configured
   * - Guild, bot member permissions, and @everyone permissions MUST be present and verifiable
   * - Bot must NOT hold Administrator permission
   * - Channel must NOT be publicly accessible to @everyone
   */
  public assertChannelSecurityPosture(channel: unknown): asserts channel is GuardedDiscordChannel {
    if (!channel || typeof channel !== 'object') {
      throw new UnauthorizedChannelError('Target Discord channel could not be resolved.');
    }

    const candidate = channel as Partial<GuardedDiscordChannel>;
    this.assertAuthorizedChannel(candidate.id, candidate.name);

    if (typeof candidate.isTextBased !== 'function' || !candidate.isTextBased()) {
      throw new ChannelSecurityPolicyError(
        'Target channel is not a text-based Discord channel.',
      );
    }

    if (typeof candidate.isDMBased === 'function' && candidate.isDMBased()) {
      throw new UnauthorizedChannelError('DM channels are never authorized destinations.');
    }

    if (candidate.type === DISCORD_CHANNEL_TYPE.GuildAnnouncement) {
      throw new UnauthorizedChannelError(
        'Announcement channels (GuildAnnouncement) are strictly prohibited.',
      );
    }

    if (
      this.authorizedGuildId !== undefined &&
      candidate.guildId !== this.authorizedGuildId
    ) {
      throw new UnauthorizedChannelError(
        'Rejected destination: channel belongs to an unauthorized or unverifiable Discord guild.',
      );
    }

    // Fail closed if guild/member/permission data is missing rather than assuming safe defaults.
    const botPermissions = candidate.guild?.members?.me?.permissions;
    if (!botPermissions || typeof botPermissions.has !== 'function') {
      throw new ChannelSecurityPolicyError(
        'Security policy violation: unable to verify bot guild permissions (fail-closed).',
      );
    }

    if (botPermissions.has(DISCORD_PERMISSION_FLAGS.Administrator)) {
      throw new ChannelSecurityPolicyError(
        'Security policy violation: bot must not hold the Discord Administrator permission.',
      );
    }

    const everyoneRole = candidate.guild?.roles?.everyone;
    if (!everyoneRole || typeof candidate.permissionsFor !== 'function') {
      throw new ChannelSecurityPolicyError(
        'Security policy violation: unable to verify @everyone permissions on logs channel (fail-closed).',
      );
    }

    const everyonePerms = candidate.permissionsFor(everyoneRole);
    if (!everyonePerms || typeof everyonePerms.has !== 'function') {
      throw new ChannelSecurityPolicyError(
        'Security policy violation: @everyone permission overwrite lookup returned null (fail-closed).',
      );
    }

    if (
      everyonePerms.has(DISCORD_PERMISSION_FLAGS.ViewChannel) ||
      everyonePerms.has(DISCORD_PERMISSION_FLAGS.SendMessages)
    ) {
      throw new ChannelSecurityPolicyError(
        'Security policy violation: logs channel must be private and inaccessible to @everyone.',
      );
    }
  }
}
