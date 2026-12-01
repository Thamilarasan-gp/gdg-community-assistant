import fs from 'node:fs';
import { EmailClassifier } from '../ai/classifier.js';
import { GdgEventExtractor, classificationToLogEntry } from '../ai/event-extractor.js';
import { loadEnv, loadGeminiEnv, loadGmailEnv } from '../config/env.js';
import { buildLogEmbed } from '../discord/embeds.js';
import { GmailClient } from '../gmail/client.js';
import { fetchRecentRelevantEmails } from '../gmail/fetch-emails.js';
import { authorizeGmail } from '../gmail/oauth.js';
import { ChannelGuard } from '../security/channel-guard.js';
import { DiscordRestLogSender } from '../worker/discord-rest.js';
import { createWorkerGeminiClient } from '../worker/gemini-rest.js';

function resolveCredentialsPath(configuredPath: string): string {
  if (fs.existsSync(configuredPath)) {
    return configuredPath;
  }
  if (configuredPath === './credentials.json' && fs.existsSync('./credentials.json.json')) {
    return './credentials.json.json';
  }
  return configuredPath;
}

async function main(): Promise<void> {
  const appConfig = loadEnv();
  const gmailConfig = loadGmailEnv();
  const geminiConfig = loadGeminiEnv();

  const credentialsPath = resolveCredentialsPath(gmailConfig.credentialsPath);
  const authClient = await authorizeGmail({
    credentialsPath,
    tokenPath: gmailConfig.tokenPath,
    allowInteractiveAuth: false,
  });

  const gmailClient = new GmailClient(authClient);
  const fetched = await fetchRecentRelevantEmails({
    gmailClient,
    searchWindowHours: gmailConfig.searchWindowHours,
    maxResults: gmailConfig.maxResults,
  });

  const geminiClient = createWorkerGeminiClient({
    apiKey: geminiConfig.apiKey,
    model: geminiConfig.model,
    timeoutMs: geminiConfig.timeoutMs,
  });
  const extractor = new GdgEventExtractor(new EmailClassifier(geminiClient));

  const channelGuard = new ChannelGuard({
    authorizedChannelId: appConfig.discordLogsChannelId,
    authorizedGuildId: appConfig.discordGuildId,
    announcementsChannelId: appConfig.discordAnnouncementsChannelId,
  });
  const discordSender = new DiscordRestLogSender({
    botToken: appConfig.discordBotToken,
    channelGuard,
  });

  let loggedCount = 0;
  let ignoredByAiCount = 0;

  for (const email of fetched.relevantEmails) {
    const outcome = await extractor.extract(email);
    const logEntry = classificationToLogEntry(outcome.classification, email);
    if (!logEntry) {
      ignoredByAiCount += 1;
      continue;
    }

    const embed = buildLogEmbed(logEntry);
    await discordSender.sendEmbed(embed);
    loggedCount += 1;
  }

  console.log(
    JSON.stringify(
      {
        status: 'FLOW_TEST_COMPLETED',
        query: fetched.query,
        fetchedCount: fetched.fetchedCount,
        preFilteredRelevantCount: fetched.relevantEmails.length,
        ignoredByFilterCount: fetched.ignoredCount,
        ignoredAttachmentCount: fetched.ignoredAttachmentCount,
        loggedToDiscordCount: loggedCount,
        ignoredByAiCount,
        authorizedChannelId: appConfig.discordLogsChannelId,
      },
      null,
      2,
    ),
  );
}

main().catch((error: unknown) => {
  console.error('FLOW_TEST_FAILED:', error instanceof Error ? error.message : String(error));
  process.exit(1);
});
