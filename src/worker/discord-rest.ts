import { redactSecret } from '../config/env.js';
import { DiscordEmbedPayload } from '../discord/embed-payload.js';
import { DiscordDeliveryError } from '../discord/sender.js';
import {
  ChannelGuard,
  DISCORD_CHANNEL_TYPE,
  DISCORD_PERMISSION_FLAGS,
  GuardedDiscordChannel,
} from '../security/channel-guard.js';
import { FetchLike } from './gmail-rest.js';

const DISCORD_API_BASE = 'https://discord.com/api/v10';
const DISCORD_FETCH_TIMEOUT_MS = 10_000;

export type EmbedInput = DiscordEmbedPayload | { toJSON(): object };

interface DiscordRestOverwrite {
  readonly id: string;
  readonly type: number;
  readonly allow: string;
  readonly deny: string;
}

interface DiscordRestChannel {
  readonly id: string;
  readonly name?: string;
  readonly type: number;
  readonly guild_id?: string;
  readonly permission_overwrites?: readonly DiscordRestOverwrite[];
}

interface DiscordRestRole {
  readonly id: string;
  readonly permissions: string;
}

interface DiscordRestMember {
  readonly roles: readonly string[];
}

export interface DiscordRestSenderOptions {
  readonly botToken: string;
  readonly channelGuard: ChannelGuard;
  readonly fetchFn?: FetchLike | undefined;
  readonly maxRetries?: number | undefined;
  readonly maxRetryWaitMs?: number | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
}

function defaultFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return fetch(input, init);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseBitfield(raw: string | undefined): bigint {
  if (!raw || !/^\d+$/.test(raw)) {
    return 0n;
  }
  return BigInt(raw);
}

function toEmbedJson(embed: EmbedInput): object {
  if ('toJSON' in embed && typeof embed.toJSON === 'function') {
    return embed.toJSON();
  }
  return embed;
}

/**
 * Computes effective permissions for `@everyone` in a guild channel from the base
 * `@everyone` role permissions plus channel-level `@everyone` overwrites.
 */
function computeEveryoneChannelPermissions(
  guildId: string,
  roles: readonly DiscordRestRole[],
  overwrites: readonly DiscordRestOverwrite[],
): bigint {
  const everyoneRole = roles.find((role) => role.id === guildId);
  let permissions = parseBitfield(everyoneRole?.permissions);

  const everyoneOverwrite = overwrites.find((ow) => ow.id === guildId);
  if (everyoneOverwrite) {
    permissions &= ~parseBitfield(everyoneOverwrite.deny);
    permissions |= parseBitfield(everyoneOverwrite.allow);
  }
  return permissions;
}

function computeBotGuildPermissions(
  guildId: string,
  roles: readonly DiscordRestRole[],
  member: DiscordRestMember,
): bigint {
  const roleMap = new Map(roles.map((r) => [r.id, parseBitfield(r.permissions)]));
  let permissions = roleMap.get(guildId) ?? 0n;
  for (const roleId of member.roles) {
    permissions |= roleMap.get(roleId) ?? 0n;
  }
  return permissions;
}

/**
 * Sends Discord embeds via Discord REST API v10 strictly to DISCORD_LOGS_CHANNEL_ID
 * after verifying private channel posture and absence of Administrator permission
 * through ChannelGuard (fail-closed, zero `discord.js` runtime dependency).
 */
export class DiscordRestLogSender {
  private readonly botToken: string;
  private readonly channelGuard: ChannelGuard;
  private readonly fetchFn: FetchLike;
  private readonly maxRetries: number;
  private readonly maxRetryWaitMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: DiscordRestSenderOptions) {
    if (!options.botToken || !options.botToken.trim()) {
      throw new DiscordDeliveryError('DISCORD_BOT_TOKEN is required for DiscordRestLogSender.');
    }

    this.botToken = options.botToken.trim();
    this.channelGuard = options.channelGuard;
    this.fetchFn = options.fetchFn ?? defaultFetch;
    this.maxRetries = options.maxRetries ?? 2;
    this.maxRetryWaitMs = options.maxRetryWaitMs ?? 10_000;
    this.sleep = options.sleep ?? defaultSleep;
  }

  public async sendEmbed(
    embed: EmbedInput,
    requestedChannelId?: string,
  ): Promise<{ messageId: string; channelId: string }> {
    const channelId =
      requestedChannelId !== undefined
        ? this.channelGuard.assertAuthorizedChannel(requestedChannelId)
        : this.channelGuard.getAuthorizedChannelId();

    const guardedChannel = await this.fetchAndAdaptChannel(channelId);
    this.channelGuard.assertChannelSecurityPosture(guardedChannel);

    const embedJson = toEmbedJson(embed);

    let attempt = 0;
    while (true) {
      const response = await this.discordRequest(
        `/channels/${encodeURIComponent(channelId)}/messages`,
        {
          method: 'POST',
          body: JSON.stringify({
            embeds: [embedJson],
            allowed_mentions: { parse: [] },
          }),
        },
      );

      if (response.ok) {
        const sent = (await response.json()) as { id?: string };
        return { messageId: sent.id ?? 'unknown', channelId };
      }

      const status = response.status;
      const retryable = status === 429 || (status >= 500 && status < 600);
      const waitMs = await this.computeRetryWaitMs(response, attempt);

      if (!retryable || attempt >= this.maxRetries) {
        const bodyText = await response.text();
        const safeText = bodyText.replaceAll(this.botToken, redactSecret(this.botToken)).slice(0, 200);
        throw new DiscordDeliveryError(
          `Discord REST API error (HTTP ${status}): ${safeText || response.statusText}`,
          { statusCode: status, retryable },
        );
      }

      attempt += 1;
      await this.sleep(Math.min(waitMs, this.maxRetryWaitMs));
    }
  }

  private async fetchAndAdaptChannel(channelId: string): Promise<GuardedDiscordChannel> {
    const channelRes = await this.discordRequest(`/channels/${encodeURIComponent(channelId)}`, {
      method: 'GET',
    });

    if (!channelRes.ok) {
      throw new DiscordDeliveryError(
        `Failed to fetch authorized logs channel via Discord REST (HTTP ${channelRes.status}).`,
        { statusCode: channelRes.status, retryable: false },
      );
    }

    const channel = (await channelRes.json()) as DiscordRestChannel;
    const guildId = channel.guild_id;

    if (!guildId) {
      throw new DiscordDeliveryError(
        'Authorized logs channel is missing guild_id; rejecting delivery (fail-closed).',
        { retryable: false },
      );
    }

    const [meRes, rolesRes] = await Promise.all([
      this.discordRequest('/users/@me', { method: 'GET' }),
      this.discordRequest(`/guilds/${encodeURIComponent(guildId)}/roles`, { method: 'GET' }),
    ]);

    if (!meRes.ok || !rolesRes.ok) {
      throw new DiscordDeliveryError(
        `Failed to verify guild security posture via Discord REST (/users/@me=${meRes.status}, roles=${rolesRes.status}).`,
        { statusCode: !meRes.ok ? meRes.status : rolesRes.status, retryable: false },
      );
    }

    const roles = (await rolesRes.json()) as DiscordRestRole[];
    const everyonePerms = computeEveryoneChannelPermissions(
      guildId,
      roles,
      channel.permission_overwrites ?? [],
    );

    const me = (await meRes.json()) as { id?: string };
    if (!me.id) {
      throw new DiscordDeliveryError(
        'Discord /users/@me response missing bot user id for Administrator check.',
        { retryable: false },
      );
    }

    const memberRes = await this.discordRequest(
      `/guilds/${encodeURIComponent(guildId)}/members/${encodeURIComponent(me.id)}`,
      { method: 'GET' },
    );
    if (!memberRes.ok) {
      throw new DiscordDeliveryError(
        `Failed to verify bot guild membership permissions via Discord REST (HTTP ${memberRes.status}).`,
        { statusCode: memberRes.status, retryable: false },
      );
    }

    const member = (await memberRes.json()) as DiscordRestMember;
    const botPerms = computeBotGuildPermissions(guildId, roles, member);
    const botHasAdmin =
      (botPerms & DISCORD_PERMISSION_FLAGS.Administrator) === DISCORD_PERMISSION_FLAGS.Administrator;

    const isDm =
      channel.type === DISCORD_CHANNEL_TYPE.DM || channel.type === DISCORD_CHANNEL_TYPE.GroupDM;
    const isText =
      channel.type === DISCORD_CHANNEL_TYPE.GuildText ||
      channel.type === DISCORD_CHANNEL_TYPE.GuildAnnouncement ||
      channel.type === DISCORD_CHANNEL_TYPE.PublicThread ||
      channel.type === DISCORD_CHANNEL_TYPE.PrivateThread;

    return {
      id: channel.id,
      name: channel.name,
      type: channel.type,
      guildId,
      guild: {
        id: guildId,
        roles: { everyone: { id: guildId } },
        members: {
          me: {
            permissions: {
              has: (perm: bigint) =>
                perm === DISCORD_PERMISSION_FLAGS.Administrator ? botHasAdmin : false,
            },
          },
        },
      },
      isTextBased: () => isText,
      isDMBased: () => isDm,
      permissionsFor: () => ({
        has: (perm: bigint) => (everyonePerms & perm) === perm,
      }),
      send: async () => {
        throw new Error('Direct send() on REST-adapted channel is unsupported.');
      },
    };
  }

  private async computeRetryWaitMs(response: Response, attempt: number): Promise<number> {
    const retryAfterHeader = response.headers.get('retry-after');
    if (retryAfterHeader && !Number.isNaN(Number(retryAfterHeader))) {
      return Math.max(Number(retryAfterHeader) * 1000, 100);
    }
    return 500 * 2 ** attempt;
  }

  private discordRequest(path: string, init: RequestInit): Promise<Response> {
    const signal =
      !init.signal && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(DISCORD_FETCH_TIMEOUT_MS)
        : init.signal;

    const fetchFn = this.fetchFn;
    return fetchFn(`${DISCORD_API_BASE}${path}`, {
      ...init,
      ...(signal ? { signal } : {}),
      headers: {
        Authorization: `Bot ${this.botToken}`,
        'Content-Type': 'application/json',
        'User-Agent': 'GDGCommunityAssistant/1.0',
        ...(init.headers ?? {}),
      },
    });
  }
}
