import { ChannelType, EmbedBuilder, PermissionFlagsBits } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';
import { EnvironmentValidationError } from '../src/config/env.js';
import { ChannelGuard, ChannelSecurityPolicyError, UnauthorizedChannelError } from '../src/security/channel-guard.js';
import { runScheduledPipeline } from '../src/worker.js';
import { DiscordRestLogSender } from '../src/worker/discord-rest.js';
import { createWorkerGeminiClient } from '../src/worker/gemini-rest.js';
import { FetchLike, createWorkerGmailClient, refreshGmailAccessToken } from '../src/worker/gmail-rest.js';
import { KvNamespaceLike, ProcessedEmailStore } from '../src/worker/kv-store.js';

const LOGS_CHANNEL_ID = '1577365444161962155';
const OTHER_CHANNEL_ID = '222222222222222222';
const GUILD_ID = '444444444444444444';
const BOT_USER_ID = '555555555555555555';
const BOT_TOKEN = 'fake_discord_bot_token_for_unit_tests_only_123456';

function toBase64Url(text: string): string {
  return Buffer.from(text, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function createMemoryKv(): KvNamespaceLike {
  const store = new Map<string, string>();
  return {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
    }),
  };
}

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...(headers ?? {}) },
  });
}

describe('refreshGmailAccessToken & ProcessedEmailStore', () => {
  it('exchanges refresh token and redacts secrets if OAuth fails', async () => {
    const okFetch: FetchLike = vi.fn().mockResolvedValue(jsonResponse({ access_token: 'ya29.ok' }));
    const token = await refreshGmailAccessToken({
      clientId: 'cid',
      clientSecret: 'super-secret-value',
      refreshToken: 'refresh-secret-value',
      fetchFn: okFetch,
    });
    expect(token).toBe('ya29.ok');

    const failFetch: FetchLike = vi
      .fn()
      .mockResolvedValue(
        new Response('invalid_client super-secret-value refresh-secret-value', { status: 401 }),
      );

    await expect(
      refreshGmailAccessToken({
        clientId: 'cid',
        clientSecret: 'super-secret-value',
        refreshToken: 'refresh-secret-value',
        fetchFn: failFetch,
      }),
    ).rejects.toThrow(/\[REDACTED\]/);
  });

  it('tracks processed email IDs in KV with TTL', async () => {
    const kv = createMemoryKv();
    const store = new ProcessedEmailStore(kv, 3600);

    expect(await store.hasProcessed('msg-1')).toBe(false);
    await store.markProcessed({
      emailId: 'msg-1',
      category: 'GDG_EVENT',
      status: 'CONFIRMED',
      processedAt: '2026-12-01T18:00:00.000Z',
    });
    expect(await store.hasProcessed('msg-1')).toBe(true);
    expect(kv.put).toHaveBeenCalledWith(
      'email:v1:msg-1',
      expect.stringContaining('GDG_EVENT'),
      { expirationTtl: 3600 },
    );
  });
});

describe('DiscordRestLogSender security & retry behavior', () => {
  const guard = new ChannelGuard({ authorizedChannelId: LOGS_CHANNEL_ID });
  const embed = new EmbedBuilder().setTitle('Test').setDescription('Worker REST log');

  it('rejects any unauthorized channel ID before making REST calls', async () => {
    const fetchMock = vi.fn();
    const sender = new DiscordRestLogSender({
      botToken: BOT_TOKEN,
      channelGuard: guard,
      fetchFn: fetchMock,
    });

    await expect(sender.sendEmbed(embed, OTHER_CHANNEL_ID)).rejects.toThrow(
      UnauthorizedChannelError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects public channels where @everyone can ViewChannel via REST posture check', async () => {
    const fetchMock: FetchLike = vi.fn(async (input) => {
      const url = String(input);
      if (url.endsWith(`/channels/${LOGS_CHANNEL_ID}`)) {
        return jsonResponse({
          id: LOGS_CHANNEL_ID,
          name: 'bot-logs',
          type: ChannelType.GuildText,
          guild_id: GUILD_ID,
          permission_overwrites: [],
        });
      }
      if (url.endsWith('/users/@me')) {
        return jsonResponse({ id: BOT_USER_ID });
      }
      if (url.endsWith(`/guilds/${GUILD_ID}/roles`)) {
        return jsonResponse([
          { id: GUILD_ID, permissions: PermissionFlagsBits.ViewChannel.toString() },
        ]);
      }
      if (url.endsWith(`/guilds/${GUILD_ID}/members/${BOT_USER_ID}`)) {
        return jsonResponse({ roles: [] });
      }
      return jsonResponse({}, 404);
    });

    const sender = new DiscordRestLogSender({
      botToken: BOT_TOKEN,
      channelGuard: guard,
      fetchFn: fetchMock,
    });

    await expect(sender.sendEmbed(embed)).rejects.toThrow(ChannelSecurityPolicyError);
  });

  it('rejects execution if bot holds Administrator permission via REST posture check', async () => {
    const fetchMock: FetchLike = vi.fn(async (input) => {
      const url = String(input);
      if (url.endsWith(`/channels/${LOGS_CHANNEL_ID}`)) {
        return jsonResponse({
          id: LOGS_CHANNEL_ID,
          name: 'bot-logs',
          type: ChannelType.GuildText,
          guild_id: GUILD_ID,
          permission_overwrites: [
            {
              id: GUILD_ID,
              type: 0,
              allow: '0',
              deny: PermissionFlagsBits.ViewChannel.toString(),
            },
          ],
        });
      }
      if (url.endsWith('/users/@me')) {
        return jsonResponse({ id: BOT_USER_ID });
      }
      if (url.endsWith(`/guilds/${GUILD_ID}/roles`)) {
        return jsonResponse([
          { id: GUILD_ID, permissions: '0' },
          { id: 'admin-role', permissions: PermissionFlagsBits.Administrator.toString() },
        ]);
      }
      if (url.endsWith(`/guilds/${GUILD_ID}/members/${BOT_USER_ID}`)) {
        return jsonResponse({ roles: ['admin-role'] });
      }
      return jsonResponse({}, 404);
    });

    const sender = new DiscordRestLogSender({
      botToken: BOT_TOKEN,
      channelGuard: guard,
      fetchFn: fetchMock,
    });

    await expect(sender.sendEmbed(embed)).rejects.toThrow(ChannelSecurityPolicyError);
  });

  it('retries safely on Discord HTTP 429 and sends with allowed_mentions disabled', async () => {
    let postCount = 0;
    const sleepMock = vi.fn().mockResolvedValue(undefined);

    const fetchMock: FetchLike = vi.fn(async (input, init) => {
      const url = String(input);
      if (url.endsWith(`/channels/${LOGS_CHANNEL_ID}`) && init?.method === 'GET') {
        return jsonResponse({
          id: LOGS_CHANNEL_ID,
          name: 'bot-logs',
          type: ChannelType.GuildText,
          guild_id: GUILD_ID,
          permission_overwrites: [
            { id: GUILD_ID, type: 0, allow: '0', deny: PermissionFlagsBits.ViewChannel.toString() },
          ],
        });
      }
      if (url.endsWith('/users/@me')) {
        return jsonResponse({ id: BOT_USER_ID });
      }
      if (url.endsWith(`/guilds/${GUILD_ID}/roles`)) {
        return jsonResponse([{ id: GUILD_ID, permissions: '0' }]);
      }
      if (url.endsWith(`/guilds/${GUILD_ID}/members/${BOT_USER_ID}`)) {
        return jsonResponse({ roles: [] });
      }
      if (url.endsWith(`/channels/${LOGS_CHANNEL_ID}/messages`) && init?.method === 'POST') {
        postCount += 1;
        if (postCount === 1) {
          return jsonResponse({ message: 'rate limited' }, 429, { 'retry-after': '0.2' });
        }
        const payload = JSON.parse(String(init.body)) as {
          allowed_mentions?: unknown;
          embeds?: unknown[];
        };
        expect(payload.allowed_mentions).toEqual({ parse: [] });
        expect(payload.embeds).toHaveLength(1);
        return jsonResponse({ id: 'discord-msg-777' });
      }
      return jsonResponse({}, 404);
    });

    const sender = new DiscordRestLogSender({
      botToken: BOT_TOKEN,
      channelGuard: guard,
      fetchFn: fetchMock,
      sleep: sleepMock,
    });

    const res = await sender.sendEmbed(embed);
    expect(res).toEqual({ messageId: 'discord-msg-777', channelId: LOGS_CHANNEL_ID });
    expect(sleepMock).toHaveBeenCalledWith(200);
  });
});

describe('runScheduledPipeline (end-to-end Worker flow)', () => {
  it('processes Gmail -> Filter -> Gemini -> KV -> Discord REST and deduplicates on next cron run', async () => {
    const kv = createMemoryKv();
    let geminiCalls = 0;
    let discordPosts = 0;

    const fetchMock: FetchLike = vi.fn(async (input, init) => {
      const url = String(input);

      if (url === 'https://oauth2.googleapis.com/token') {
        return jsonResponse({ access_token: 'ya29.worker-token' });
      }
      if (url.startsWith('https://gmail.googleapis.com/gmail/v1/users/me/messages?')) {
        return jsonResponse({ messages: [{ id: 'gmail-event-1' }] });
      }
      if (url.includes('/users/me/messages/gmail-event-1')) {
        return jsonResponse({
          id: 'gmail-event-1',
          threadId: 'thr-1',
          internalDate: '1796140800000',
          payload: {
            mimeType: 'multipart/mixed',
            headers: [
              { name: 'From', value: 'GDG Core <core@gdg.community.dev>' },
              { name: 'Subject', value: 'GDG DevFest Campus Keynote' },
            ],
            parts: [
              {
                mimeType: 'text/plain',
                body: {
                  data: toBase64Url(
                    'Join our DevFest Campus workshop on Dec 18 at 2:00 PM in Main Hall. Register at https://gdg.community.dev/devfest',
                  ),
                },
              },
              {
                mimeType: 'application/pdf',
                filename: 'secret.pdf',
                body: { attachmentId: 'ATT_SECRET', size: 1024 },
              },
            ],
          },
        });
      }
      if (url.includes('generativelanguage.googleapis.com')) {
        geminiCalls += 1;
        return jsonResponse({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      category: 'GDG_EVENT',
                      certainty: 'CONFIRMED',
                      uncertainFields: [],
                      confidenceNotes: null,
                      summary: 'DevFest Campus workshop scheduled for Dec 18 at Main Hall.',
                      event: {
                        eventName: 'GDG DevFest Campus Keynote',
                        organizer: 'GDG on Campus',
                        eventDate: '2026-12-18',
                        startTime: '2:00 PM',
                        endTime: null,
                        venue: 'Main Hall',
                        format: 'OFFLINE',
                        eventDescription: 'DevFest Campus workshop on Dec 18 at Main Hall.',
                        registrationUrl: 'https://gdg.community.dev/devfest',
                        sourceEmailSubject: 'GDG DevFest Campus Keynote',
                      },
                    }),
                  },
                ],
              },
            },
          ],
        });
      }
      if (url.endsWith(`/channels/${LOGS_CHANNEL_ID}`) && init?.method === 'GET') {
        return jsonResponse({
          id: LOGS_CHANNEL_ID,
          name: 'bot-logs',
          type: ChannelType.GuildText,
          guild_id: GUILD_ID,
          permission_overwrites: [
            { id: GUILD_ID, type: 0, allow: '0', deny: PermissionFlagsBits.ViewChannel.toString() },
          ],
        });
      }
      if (url.endsWith('/users/@me')) {
        return jsonResponse({ id: BOT_USER_ID });
      }
      if (url.endsWith(`/guilds/${GUILD_ID}/roles`)) {
        return jsonResponse([{ id: GUILD_ID, permissions: '0' }]);
      }
      if (url.endsWith(`/guilds/${GUILD_ID}/members/${BOT_USER_ID}`)) {
        return jsonResponse({ roles: [] });
      }
      if (url.endsWith(`/channels/${LOGS_CHANNEL_ID}/messages`) && init?.method === 'POST') {
        discordPosts += 1;
        return jsonResponse({ id: 'discord-msg-999' });
      }

      return jsonResponse({}, 404);
    });

    const mockEnv = {
      PROCESSED_EMAILS: kv as unknown as KVNamespace,
      DISCORD_LOGS_CHANNEL_ID: LOGS_CHANNEL_ID,
      GEMINI_MODEL: 'gemini-3.8-flash',
      GMAIL_SEARCH_WINDOW_HOURS: '24',
      GMAIL_MAX_RESULTS: '10',
      GOOGLE_CLIENT_ID: 'client-id',
      GOOGLE_CLIENT_SECRET: 'client-secret',
      GOOGLE_REFRESH_TOKEN: 'refresh-token',
      GEMINI_API_KEY: 'AIzaSyFakeWorkerKeyForTests123456',
      DISCORD_BOT_TOKEN: BOT_TOKEN,
    } as Env;

    const firstRun = await runScheduledPipeline(mockEnv, { fetchFn: fetchMock, kv });
    expect(firstRun).toMatchObject({
      fetchedCount: 1,
      preFilteredRelevantCount: 1,
      skippedCachedCount: 0,
      classifiedCount: 1,
      discordLoggedCount: 1,
      ignoredAttachmentCount: 1,
    });
    expect(geminiCalls).toBe(1);
    expect(discordPosts).toBe(1);

    // Second cron run 10 minutes later: KV skips already-processed email
    const secondRun = await runScheduledPipeline(mockEnv, { fetchFn: fetchMock, kv });
    expect(secondRun).toMatchObject({
      fetchedCount: 1,
      preFilteredRelevantCount: 1,
      skippedCachedCount: 1,
      classifiedCount: 0,
      discordLoggedCount: 0,
      failedEmailCount: 0,
    });
    expect(geminiCalls).toBe(1);
    expect(discordPosts).toBe(1);
  });

  it('fails closed in DiscordRestLogSender if guild roles check fails', async () => {
    const fetchMock: FetchLike = vi.fn(async (input) => {
      const url = String(input);
      if (url.endsWith(`/channels/${LOGS_CHANNEL_ID}`)) {
        return jsonResponse({
          id: LOGS_CHANNEL_ID,
          name: 'bot-logs',
          type: ChannelType.GuildText,
          guild_id: GUILD_ID,
          permission_overwrites: [],
        });
      }
      if (url.endsWith('/users/@me')) {
        return jsonResponse({ id: BOT_USER_ID });
      }
      if (url.endsWith(`/guilds/${GUILD_ID}/roles`)) {
        return jsonResponse({ message: 'Forbidden' }, 403);
      }
      return jsonResponse({}, 404);
    });

    const sender = new DiscordRestLogSender({
      botToken: BOT_TOKEN,
      channelGuard: new ChannelGuard({ authorizedChannelId: LOGS_CHANNEL_ID }),
      fetchFn: fetchMock,
    });

    await expect(
      sender.sendEmbed(new EmbedBuilder().setTitle('Test').setDescription('Check')),
    ).rejects.toThrow(/Failed to verify guild security posture/);
  });

  it('invokes fetchFn without binding this to DiscordRestLogSender (prevents workerd Illegal invocation)', async () => {
    const strictFetch: FetchLike = async function (this: unknown, input, init) {
      if (this !== undefined && this !== globalThis) {
        throw new TypeError('Illegal invocation');
      }
      const url = String(input);
      if (url.endsWith(`/channels/${LOGS_CHANNEL_ID}`) && init?.method === 'GET') {
        return jsonResponse({
          id: LOGS_CHANNEL_ID,
          name: 'bot-logs',
          type: ChannelType.GuildText,
          guild_id: GUILD_ID,
          permission_overwrites: [
            { id: GUILD_ID, type: 0, allow: '0', deny: PermissionFlagsBits.ViewChannel.toString() },
          ],
        });
      }
      if (url.endsWith('/users/@me')) return jsonResponse({ id: BOT_USER_ID });
      if (url.endsWith(`/guilds/${GUILD_ID}/roles`)) return jsonResponse([{ id: GUILD_ID, permissions: '0' }]);
      if (url.endsWith(`/guilds/${GUILD_ID}/members/${BOT_USER_ID}`)) return jsonResponse({ roles: [] });
      return jsonResponse({ id: 'msg-ok' });
    };

    const sender = new DiscordRestLogSender({
      botToken: BOT_TOKEN,
      channelGuard: new ChannelGuard({ authorizedChannelId: LOGS_CHANNEL_ID }),
      fetchFn: strictFetch,
    });

    const res = await sender.sendEmbed(new EmbedBuilder().setTitle('T').setDescription('D'));
    expect(res.messageId).toBe('msg-ok');
  });

  it('passes AbortSignal timeout to external fetch calls in Gmail, Gemini, and Discord REST adapters', async () => {
    const capturedSignals: Array<AbortSignal | null | undefined> = [];

    const gmailFetch: FetchLike = vi.fn(async (_input, init) => {
      capturedSignals.push(init?.signal);
      return jsonResponse({ access_token: 'tok', messages: [] });
    });
    await refreshGmailAccessToken({
      clientId: 'cid',
      clientSecret: 'csec',
      refreshToken: 'rtok',
      fetchFn: gmailFetch,
    });
    const gmailClient = createWorkerGmailClient('tok', gmailFetch);
    await gmailClient.listMessageIds({ query: 'after:1', maxResults: 5 });

    const geminiFetch: FetchLike = vi.fn(async (_input, init) => {
      capturedSignals.push(init?.signal);
      return jsonResponse({
        candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }],
      });
    });
    const gemini = createWorkerGeminiClient({
      apiKey: 'AIzaSyFakeWorkerKeyForTests123456',
      fetchFn: geminiFetch,
    });
    await gemini.generateStructuredJson({
      systemInstruction: 'sys',
      prompt: 'hi',
      responseSchema: { type: 'OBJECT' as never },
    });

    const discordFetch: FetchLike = vi.fn(async (input, init) => {
      capturedSignals.push(init?.signal);
      const url = String(input);
      if (url.endsWith(`/channels/${LOGS_CHANNEL_ID}`) && init?.method === 'GET') {
        return jsonResponse({
          id: LOGS_CHANNEL_ID,
          name: 'bot-logs',
          type: ChannelType.GuildText,
          guild_id: GUILD_ID,
          permission_overwrites: [
            { id: GUILD_ID, type: 0, allow: '0', deny: PermissionFlagsBits.ViewChannel.toString() },
          ],
        });
      }
      if (url.endsWith('/users/@me')) return jsonResponse({ id: BOT_USER_ID });
      if (url.endsWith(`/guilds/${GUILD_ID}/roles`)) return jsonResponse([{ id: GUILD_ID, permissions: '0' }]);
      if (url.endsWith(`/guilds/${GUILD_ID}/members/${BOT_USER_ID}`)) return jsonResponse({ roles: [] });
      return jsonResponse({ id: 'msg-1' });
    });
    const discordSender = new DiscordRestLogSender({
      botToken: BOT_TOKEN,
      channelGuard: new ChannelGuard({ authorizedChannelId: LOGS_CHANNEL_ID }),
      fetchFn: discordFetch,
    });
    await discordSender.sendEmbed(new EmbedBuilder().setTitle('T').setDescription('D'));

    expect(capturedSignals.length).toBeGreaterThanOrEqual(7);
    for (const sig of capturedSignals) {
      expect(sig).toBeDefined();
    }
  });

  it('isolates per-email errors, keeps failed emails retryable, and preserves DISPATCHING lock on post-send KV failure', async () => {
    const store = new Map<string, string>();
    let failCompleteForEmail2 = true;

    const kv: KvNamespaceLike = {
      get: vi.fn(async (key: string) => store.get(key) ?? null),
      put: vi.fn(async (key: string, value: string) => {
        if (key === 'email:v1:gmail-2' && value.includes('"COMPLETED"') && failCompleteForEmail2) {
          throw new Error('KV write outage');
        }
        store.set(key, value);
      }),
    };

    const makeEmailMsg = (id: string, subject: string) => ({
      id,
      threadId: `thr-${id}`,
      internalDate: '1796140800000',
      payload: {
        mimeType: 'multipart/mixed',
        headers: [
          { name: 'From', value: 'GDG Core <core@gdg.community.dev>' },
          { name: 'Subject', value: subject },
        ],
        parts: [
          {
            mimeType: 'text/plain',
            body: { data: toBase64Url(`GDG Campus Workshop ${subject} on Dec 20.`) },
          },
        ],
      },
    });

    let geminiCallCount = 0;
    const fetchMock: FetchLike = vi.fn(async (input, init) => {
      const url = String(input);
      if (url === 'https://oauth2.googleapis.com/token') {
        return jsonResponse({ access_token: 'ya29.ok' });
      }
      if (url.startsWith('https://gmail.googleapis.com/gmail/v1/users/me/messages?')) {
        return jsonResponse({ messages: [{ id: 'gmail-1' }, { id: 'gmail-2' }] });
      }
      if (url.includes('/users/me/messages/gmail-1')) {
        return jsonResponse(makeEmailMsg('gmail-1', 'Event One'));
      }
      if (url.includes('/users/me/messages/gmail-2')) {
        return jsonResponse(makeEmailMsg('gmail-2', 'Event Two'));
      }
      if (url.includes('generativelanguage.googleapis.com')) {
        geminiCallCount += 1;
        const bodyText = String(init?.body ?? '');
        if (bodyText.includes('Event One')) {
          return jsonResponse({ error: { message: 'Bad request' } }, 400);
        }
        return jsonResponse({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      category: 'GDG_EVENT',
                      certainty: 'CONFIRMED',
                      uncertainFields: [],
                      confidenceNotes: null,
                      summary: 'Event Two workshop.',
                      event: {
                        eventName: 'Event Two',
                        organizer: 'GDG on Campus',
                        eventDate: '2026-12-20',
                        startTime: '10:00 AM',
                        endTime: null,
                        venue: 'Auditorium',
                        format: 'OFFLINE',
                        eventDescription: 'Workshop Two',
                        registrationUrl: null,
                        sourceEmailSubject: 'Event Two',
                      },
                    }),
                  },
                ],
              },
            },
          ],
        });
      }
      if (url.endsWith(`/channels/${LOGS_CHANNEL_ID}`) && init?.method === 'GET') {
        return jsonResponse({
          id: LOGS_CHANNEL_ID,
          name: 'bot-logs',
          type: ChannelType.GuildText,
          guild_id: GUILD_ID,
          permission_overwrites: [
            { id: GUILD_ID, type: 0, allow: '0', deny: PermissionFlagsBits.ViewChannel.toString() },
          ],
        });
      }
      if (url.endsWith('/users/@me')) return jsonResponse({ id: BOT_USER_ID });
      if (url.endsWith(`/guilds/${GUILD_ID}/roles`)) return jsonResponse([{ id: GUILD_ID, permissions: '0' }]);
      if (url.endsWith(`/guilds/${GUILD_ID}/members/${BOT_USER_ID}`)) return jsonResponse({ roles: [] });
      if (url.endsWith(`/channels/${LOGS_CHANNEL_ID}/messages`) && init?.method === 'POST') {
        return jsonResponse({ id: 'discord-msg-2' });
      }
      return jsonResponse({}, 404);
    });

    const mockEnv = {
      PROCESSED_EMAILS: kv as unknown as KVNamespace,
      DISCORD_LOGS_CHANNEL_ID: LOGS_CHANNEL_ID,
      GEMINI_MODEL: 'gemini-3.8-flash',
      GMAIL_SEARCH_WINDOW_HOURS: '24',
      GMAIL_MAX_RESULTS: '10',
      GOOGLE_CLIENT_ID: 'cid',
      GOOGLE_CLIENT_SECRET: 'csec',
      GOOGLE_REFRESH_TOKEN: 'rtok',
      GEMINI_API_KEY: 'AIzaSyFakeWorkerKeyForTests123456',
      DISCORD_BOT_TOKEN: BOT_TOKEN,
    } as Env;

    const first = await runScheduledPipeline(mockEnv, {
      fetchFn: fetchMock,
      kv,
      sleep: async () => {},
    });

    expect(first).toMatchObject({
      fetchedCount: 2,
      failedEmailCount: 1,
      discordLoggedCount: 1,
      kvMarkFailedAfterSendCount: 1,
    });
    expect(JSON.parse(store.get('email:v1:gmail-1') ?? '{}').state).toBe('FAILED');
    // gmail-2 kept DISPATCHING lock despite post-send KV COMPLETED write failure
    expect(JSON.parse(store.get('email:v1:gmail-2') ?? '{}').state).toBe('DISPATCHING');

    // Next cron run: gmail-1 is retried (FAILED is retryable), gmail-2 is skipped (DISPATCHING lock)
    failCompleteForEmail2 = false;
    const beforeCount = geminiCallCount;
    await runScheduledPipeline(mockEnv, {
      fetchFn: fetchMock,
      kv,
      sleep: async () => {},
    });
    expect(geminiCallCount - beforeCount).toBe(1);
  });

  it('forwards optional DISCORD_ANNOUNCEMENTS_CHANNEL_ID and GEMINI_TIMEOUT_MS in runScheduledPipeline', async () => {
    const kv = createMemoryKv();
    const envWithConflict = {
      PROCESSED_EMAILS: kv as unknown as KVNamespace,
      DISCORD_LOGS_CHANNEL_ID: LOGS_CHANNEL_ID,
      DISCORD_ANNOUNCEMENTS_CHANNEL_ID: LOGS_CHANNEL_ID,
      GEMINI_TIMEOUT_MS: '5000',
      GEMINI_MODEL: 'gemini-3.8-flash',
      GMAIL_SEARCH_WINDOW_HOURS: '24',
      GMAIL_MAX_RESULTS: '10',
      GOOGLE_CLIENT_ID: 'cid',
      GOOGLE_CLIENT_SECRET: 'csec',
      GOOGLE_REFRESH_TOKEN: 'rtok',
      GEMINI_API_KEY: 'AIzaSyFakeWorkerKeyForTests123456',
      DISCORD_BOT_TOKEN: BOT_TOKEN,
    } as unknown as Env;

    await expect(runScheduledPipeline(envWithConflict, { kv })).rejects.toThrow(
      EnvironmentValidationError,
    );
  });
});
