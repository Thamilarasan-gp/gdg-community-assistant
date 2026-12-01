import { BaseGmailClient } from './client-base.js';
import {
  DEFAULT_SEARCH_WINDOW_HOURS,
  EmailFilterOptions,
  PreparedEmailForAi,
  SearchQueryOptions,
  buildRecentEmailQuery,
  filterRelevantEmails,
} from './filters.js';
import { ParsedEmail, parseGmailMessage } from './mime-parser.js';

export const DEFAULT_MAX_EMAIL_RESULTS = 10;

export interface FetchRecentEmailsOptions {
  readonly gmailClient: BaseGmailClient;
  readonly searchWindowHours?: number | undefined;
  readonly maxResults?: number | undefined;
  readonly labelIds?: readonly string[] | undefined;
  readonly queryOptions?: Omit<SearchQueryOptions, 'windowHours'> | undefined;
  readonly filterOptions?: EmailFilterOptions | undefined;
}

export interface FetchRecentEmailsResult {
  readonly query: string;
  readonly fetchedCount: number;
  readonly relevantEmails: readonly PreparedEmailForAi[];
  readonly ignoredCount: number;
  readonly ignoredSummaries: ReadonlyArray<{
    readonly emailId: string;
    readonly rejectionReason: string;
  }>;
  readonly ignoredAttachmentCount: number;
}

/**
 * Fetches recent emails using a limited search window, extracts sender/subject/body
 * without downloading or forwarding attachments, filters out irrelevant mail,
 * and returns only sanitized relevant text for the downstream AI processor.
 */
export async function fetchRecentRelevantEmails(
  options: FetchRecentEmailsOptions,
): Promise<FetchRecentEmailsResult> {
  const query = buildRecentEmailQuery({
    ...options.queryOptions,
    windowHours: options.searchWindowHours ?? DEFAULT_SEARCH_WINDOW_HOURS,
  });

  const messageIds = await options.gmailClient.listMessageIds({
    query,
    maxResults: options.maxResults ?? DEFAULT_MAX_EMAIL_RESULTS,
    labelIds: options.labelIds,
  });

  if (messageIds.length === 0) {
    return {
      query,
      fetchedCount: 0,
      relevantEmails: [],
      ignoredCount: 0,
      ignoredSummaries: [],
      ignoredAttachmentCount: 0,
    };
  }

  const parsedEmails: ParsedEmail[] = [];
  let ignoredAttachmentCount = 0;

  for (const id of messageIds) {
    const rawMessage = await options.gmailClient.getMessage(id);
    const parsed = parseGmailMessage(rawMessage);
    ignoredAttachmentCount += parsed.ignoredAttachmentCount;
    parsedEmails.push(parsed);
  }

  const filtered = filterRelevantEmails(parsedEmails, options.filterOptions);

  return {
    query,
    fetchedCount: parsedEmails.length,
    relevantEmails: filtered.relevant.map((item) => item.aiInput),
    ignoredCount: filtered.ignored.length,
    ignoredSummaries: filtered.ignored,
    ignoredAttachmentCount,
  };
}
