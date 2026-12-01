import { EmailClassifier } from './ai/classifier.js';
import { GdgEventExtractor, classificationToLogEntry } from './ai/event-extractor.js';
import { validateEnv, validateGeminiEnv, validateGmailEnv } from './config/env.js';
import { buildLogEmbedPayload } from './discord/embed-payload.js';
import { fetchRecentRelevantEmails } from './gmail/fetch-emails.js';
import { ChannelGuard } from './security/channel-guard.js';
import { DiscordRestLogSender } from './worker/discord-rest.js';
import { createWorkerGeminiClient } from './worker/gemini-rest.js';
import {
  FetchLike,
  createWorkerGmailClient,
  refreshGmailAccessToken,
} from './worker/gmail-rest.js';
import { KvNamespaceLike, ProcessedEmailStore } from './worker/kv-store.js';

export interface ScheduledPipelineSummary {
  readonly query: string;
  readonly fetchedCount: number;
  readonly preFilteredRelevantCount: number;
  readonly skippedCachedCount: number;
  readonly classifiedCount: number;
  readonly discordLoggedCount: number;
  readonly ignoredByAiCount: number;
  readonly failedEmailCount: number;
  readonly kvMarkFailedAfterSendCount: number;
  readonly ignoredAttachmentCount: number;
}

export interface ScheduledPipelineDeps {
  readonly fetchFn?: FetchLike | undefined;
  readonly kv?: KvNamespaceLike | undefined;
  readonly now?: (() => Date) | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
}

function defaultFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return fetch(input, init);
}

function requireSecret(value: string | undefined, name: string): string {
  const trimmed = value?.trim() ?? '';
  if (!trimmed) {
    throw new Error(`Missing required Worker secret: ${name}`);
  }
  return trimmed;
}

/**
 * Executes the scheduled Worker pipeline:
 * Cron Trigger -> Gmail API -> Email Filtering -> KV Dedupe ->
 * Gemini AI + Schema Validation -> Private Channel Authorization ->
 * Discord REST API -> #bot-logs -> KV Mark Completed.
 */
export async function runScheduledPipeline(
  env: Env,
  deps?: ScheduledPipelineDeps,
): Promise<ScheduledPipelineSummary> {
  const fetchFn = deps?.fetchFn ?? defaultFetch;
  const now = deps?.now ?? (() => new Date());

  const envRecord = env as unknown as Record<string, string | undefined>;
  const appConfig = validateEnv({
    DISCORD_BOT_TOKEN: env.DISCORD_BOT_TOKEN,
    DISCORD_LOGS_CHANNEL_ID: env.DISCORD_LOGS_CHANNEL_ID,
    DISCORD_GUILD_ID: envRecord['DISCORD_GUILD_ID'],
    DISCORD_ANNOUNCEMENTS_CHANNEL_ID: envRecord['DISCORD_ANNOUNCEMENTS_CHANNEL_ID'],
    NODE_ENV: 'production',
  });
  const gmailConfig = validateGmailEnv({
    GMAIL_SEARCH_WINDOW_HOURS: env.GMAIL_SEARCH_WINDOW_HOURS,
    GMAIL_MAX_RESULTS: env.GMAIL_MAX_RESULTS,
  });
  const geminiConfig = validateGeminiEnv({
    GEMINI_API_KEY: env.GEMINI_API_KEY,
    GEMINI_MODEL: env.GEMINI_MODEL,
    GEMINI_TIMEOUT_MS: envRecord['GEMINI_TIMEOUT_MS'],
  });

  const googleClientId = requireSecret(env.GOOGLE_CLIENT_ID, 'GOOGLE_CLIENT_ID');
  const googleClientSecret = requireSecret(env.GOOGLE_CLIENT_SECRET, 'GOOGLE_CLIENT_SECRET');
  const googleRefreshToken = requireSecret(env.GOOGLE_REFRESH_TOKEN, 'GOOGLE_REFRESH_TOKEN');

  const kvNamespace: KvNamespaceLike = deps?.kv ?? env.PROCESSED_EMAILS;
  const kvStore = new ProcessedEmailStore(kvNamespace, {
    ...(deps?.sleep ? { sleep: deps.sleep } : {}),
  });

  // 1. Authenticate with Gmail OAuth2 & fetch/filter recent emails (no attachments)
  const accessToken = await refreshGmailAccessToken({
    clientId: googleClientId,
    clientSecret: googleClientSecret,
    refreshToken: googleRefreshToken,
    fetchFn,
  });

  const gmailClient = createWorkerGmailClient(accessToken, fetchFn);
  const fetchResult = await fetchRecentRelevantEmails({
    gmailClient,
    searchWindowHours: gmailConfig.searchWindowHours,
    maxResults: gmailConfig.maxResults,
  });

  // 2. Deduplicate intra-batch and skip emails already completed/locked in Cloudflare KV
  const seenInBatch = new Set<string>();
  const unprocessedEmails = [];
  let skippedCachedCount = 0;
  let failedEmailCount = 0;

  for (const email of fetchResult.relevantEmails) {
    if (seenInBatch.has(email.emailId)) {
      skippedCachedCount += 1;
      continue;
    }
    seenInBatch.add(email.emailId);

    try {
      if (await kvStore.shouldSkip(email.emailId)) {
        skippedCachedCount += 1;
        continue;
      }
      unprocessedEmails.push(email);
    } catch (error) {
      failedEmailCount += 1;
      console.error(
        JSON.stringify({
          level: 'ERROR',
          event: 'kv_lookup_failed',
          emailId: email.emailId,
          error: error instanceof Error ? error.message : 'Unknown KV lookup error',
        }),
      );
    }
  }

  // 3. Classify & extract events via Gemini + strict schema validation
  const geminiClient = createWorkerGeminiClient({
    apiKey: geminiConfig.apiKey,
    model: geminiConfig.model,
    timeoutMs: geminiConfig.timeoutMs,
    fetchFn,
  });
  const extractor = new GdgEventExtractor(new EmailClassifier(geminiClient));

  // 4. Authorize private #bot-logs channel and deliver via Discord REST API
  const channelGuard = new ChannelGuard({
    authorizedChannelId: appConfig.discordLogsChannelId,
    authorizedGuildId: appConfig.discordGuildId,
    announcementsChannelId: appConfig.discordAnnouncementsChannelId,
  });
  const discordSender = new DiscordRestLogSender({
    botToken: appConfig.discordBotToken,
    channelGuard,
    fetchFn,
    ...(deps?.sleep ? { sleep: deps.sleep } : {}),
  });

  let classifiedCount = 0;
  let discordLoggedCount = 0;
  let ignoredByAiCount = 0;
  let kvMarkFailedAfterSendCount = 0;

  for (const email of unprocessedEmails) {
    let discordDelivered = false;
    let deliveredMessageId: string | undefined;

    try {
      const outcome = await extractor.extract(email);
      classifiedCount += 1;

      const logEntry = classificationToLogEntry(outcome.classification, email);
      if (logEntry) {
        const embedPayload = buildLogEmbedPayload(logEntry);
        // Set short-lived DISPATCHING guard before sending so a post-send KV failure
        // does not trigger immediate duplicate Discord notifications on the next cron.
        await kvStore.markDispatching(email.emailId, now().toISOString());

        const sent = await discordSender.sendEmbed(embedPayload);
        discordDelivered = true;
        deliveredMessageId = sent.messageId;
        discordLoggedCount += 1;
      } else {
        ignoredByAiCount += 1;
      }

      await kvStore.markCompleted({
        emailId: email.emailId,
        category: outcome.classification.category,
        status: outcome.classification.certainty,
        processedAt: now().toISOString(),
        ...(deliveredMessageId ? { discordMessageId: deliveredMessageId } : {}),
      });
    } catch (error) {
      if (discordDelivered) {
        // Discord succeeded, but post-send KV markCompleted failed after retries.
        // Keep the DISPATCHING guard intact (do not overwrite with FAILED).
        kvMarkFailedAfterSendCount += 1;
        console.error(
          JSON.stringify({
            level: 'ERROR',
            event: 'discord_sent_kv_mark_failed',
            emailId: email.emailId,
            discordMessageId: deliveredMessageId ?? 'unknown',
            error: error instanceof Error ? error.message : 'Unknown KV write failure',
          }),
        );
      } else {
        failedEmailCount += 1;
        try {
          await kvStore.markRetryableFailure(
            email.emailId,
            'RETRYABLE_ERROR',
            now().toISOString(),
          );
        } catch {
          // Best-effort failure marker; do not mask original error or halt batch.
        }
        console.error(
          JSON.stringify({
            level: 'ERROR',
            event: 'email_processing_failed',
            emailId: email.emailId,
            error: error instanceof Error ? error.message : 'Unknown email processing failure',
          }),
        );
      }
    }
  }

  return {
    query: fetchResult.query,
    fetchedCount: fetchResult.fetchedCount,
    preFilteredRelevantCount: fetchResult.relevantEmails.length,
    skippedCachedCount,
    classifiedCount,
    discordLoggedCount,
    ignoredByAiCount,
    failedEmailCount,
    kvMarkFailedAfterSendCount,
    ignoredAttachmentCount: fetchResult.ignoredAttachmentCount,
  };
}

export default {
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const runId = crypto.randomUUID();
    const work = runScheduledPipeline(env)
      .then((summary) => {
        console.log(
          JSON.stringify({
            level: 'INFO',
            event: 'scheduled_pipeline_completed',
            runId,
            cron: controller.cron,
            scheduledTime: new Date(controller.scheduledTime).toISOString(),
            ...summary,
          }),
        );
      })
      .catch((error: unknown) => {
        console.error(
          JSON.stringify({
            level: 'ERROR',
            event: 'scheduled_pipeline_failed',
            runId,
            cron: controller.cron,
            error: error instanceof Error ? error.message : 'Unknown scheduled pipeline error',
          }),
        );
        throw error;
      });

    ctx.waitUntil(work);
    await work;
  },
} satisfies ExportedHandler<Env>;
