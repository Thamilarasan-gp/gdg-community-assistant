import { DISCORD_EMBED_LIMITS, sanitizeRequiredText } from '../security/sanitizer.js';
import { ParsedEmail } from './mime-parser.js';

export const DEFAULT_SEARCH_WINDOW_HOURS = 24;
export const MAX_SEARCH_WINDOW_HOURS = 168;

export interface SearchQueryOptions {
  readonly windowHours?: number | undefined;
  readonly now?: Date | undefined;
  readonly excludePromotions?: boolean | undefined;
  readonly excludeSocial?: boolean | undefined;
  readonly extraQuery?: string | undefined;
}

export interface EmailFilterOptions {
  readonly minRelevanceScore?: number | undefined;
  readonly allowedSenders?: readonly string[] | undefined;
  readonly allowedDomains?: readonly string[] | undefined;
  readonly extraRelevanceKeywords?: readonly string[] | undefined;
}

export interface EmailRelevanceResult {
  readonly relevant: boolean;
  readonly score: number;
  readonly matchedSignals: readonly string[];
  readonly rejectionReason?: string | undefined;
}

/**
 * Sanitized, attachment-free text representation passed to the downstream AI processor.
 */
export interface PreparedEmailForAi {
  readonly emailId: string;
  readonly sender: string;
  readonly subject: string;
  readonly bodyText: string;
  readonly receivedAt: string;
  readonly relevanceScore: number;
  readonly matchedSignals: readonly string[];
}

export interface FilteredEmailBatch {
  readonly relevant: ReadonlyArray<{
    readonly email: ParsedEmail;
    readonly relevance: EmailRelevanceResult;
    readonly aiInput: PreparedEmailForAi;
  }>;
  readonly ignored: ReadonlyArray<{
    readonly emailId: string;
    readonly rejectionReason: string;
  }>;
}

const DEFAULT_ALLOWLISTED_DOMAINS = [
  'gdg.community.dev',
  'developers.google.com',
  'google.com',
  'bevy.com',
];

const NOISE_SENDER_LOCAL_PARTS = [
  'noreply',
  'no-reply',
  'donotreply',
  'do-not-reply',
  'mailer-daemon',
  'postmaster',
  'bounce',
];

const IRRELEVANT_TOPIC_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: 'otp-or-2fa', pattern: /\b(one-time password|verification code|2fa|otp code|security code)\b/i },
  { label: 'password-reset', pattern: /\b(reset your password|password reset request)\b/i },
  { label: 'billing-receipt', pattern: /\b(payment receipt|invoice #?\d+|billing statement|order confirmation|tracking number)\b/i },
  { label: 'promo-sale', pattern: /\b(flash sale|% off today|limited time offer|black friday|promo code)\b/i },
];

const GDG_RELEVANCE_SIGNALS: ReadonlyArray<{ label: string; weight: number; pattern: RegExp }> = [
  { label: 'gdg-brand', weight: 3, pattern: /\b(gdg|google developer groups?|gdg on campus|gdsc)\b/i },
  { label: 'google-dev-ecosystem', weight: 2, pattern: /\b(google cloud|firebase|flutter|gemini|android study jam|devfest|build with ai)\b/i },
  { label: 'campus-event', weight: 2, pattern: /\b(workshop|hackathon|study jam|tech talk|speaker|keynote|meetup|bootcamp)\b/i },
  { label: 'event-logistics', weight: 1, pattern: /\b(rsvp|auditorium|venue|registration|agenda|schedule|sponsor|sponsorship|community lead|chapter)\b/i },
];

function extractEmailAddress(senderHeader: string): string {
  const angleMatch = /<([^>]+)>/.exec(senderHeader);
  const candidate = (angleMatch?.[1] ?? senderHeader).trim().toLowerCase();
  return candidate;
}

function isAllowlistedSender(
  senderAddress: string,
  options?: EmailFilterOptions,
): boolean {
  const [localPart, domain] = senderAddress.split('@');
  if (!localPart || !domain) {
    return false;
  }

  const allowedSenders = (options?.allowedSenders ?? []).map((s) => s.trim().toLowerCase());
  if (allowedSenders.includes(senderAddress)) {
    return true;
  }

  const allowedDomains = [
    ...DEFAULT_ALLOWLISTED_DOMAINS,
    ...(options?.allowedDomains ?? []).map((d) => d.trim().toLowerCase()),
  ];
  return allowedDomains.some(
    (allowed) => domain === allowed || domain.endsWith(`.${allowed}`),
  );
}

/**
 * Builds a bounded Gmail search query starting with a limited recent search window
 * (default 24 hours) and excluding spam, trash, and noisy categories.
 */
export function buildRecentEmailQuery(options?: SearchQueryOptions): string {
  const rawHours = options?.windowHours ?? DEFAULT_SEARCH_WINDOW_HOURS;
  const boundedHours = Math.min(Math.max(Math.trunc(rawHours), 1), MAX_SEARCH_WINDOW_HOURS);
  const nowMs = (options?.now ?? new Date()).getTime();
  const afterEpochSeconds = Math.floor((nowMs - boundedHours * 60 * 60 * 1000) / 1000);

  const terms = [`after:${afterEpochSeconds}`, '-in:spam', '-in:trash'];

  if (options?.excludePromotions ?? true) {
    terms.push('-category:promotions');
  }
  if (options?.excludeSocial ?? true) {
    terms.push('-category:social');
  }
  if (options?.extraQuery && options.extraQuery.trim()) {
    terms.push(options.extraQuery.trim());
  }

  return terms.join(' ');
}

/**
 * Evaluates whether a parsed email is relevant for GDG community operations
 * and should be forwarded (text-only) to the AI processor.
 */
export function evaluateEmailRelevance(
  email: ParsedEmail,
  options?: EmailFilterOptions,
): EmailRelevanceResult {
  if (!email.sender.trim() || !email.body.trim()) {
    return {
      relevant: false,
      score: 0,
      matchedSignals: [],
      rejectionReason: 'missing-sender-or-body',
    };
  }

  const senderAddress = extractEmailAddress(email.sender);
  const allowlisted = isAllowlistedSender(senderAddress, options);
  const combinedText = `${email.subject}\n${email.body}`;

  // Stage 1: Score GDG / community signals first so strong community alerts aren't lost.
  let score = allowlisted ? 2 : 0;
  const matchedSignals: string[] = allowlisted ? ['allowlisted-sender'] : [];

  for (const signal of GDG_RELEVANCE_SIGNALS) {
    if (signal.pattern.test(combinedText)) {
      score += signal.weight;
      matchedSignals.push(signal.label);
    }
  }

  for (const keyword of options?.extraRelevanceKeywords ?? []) {
    const trimmed = keyword.trim();
    if (trimmed && combinedText.toLowerCase().includes(trimmed.toLowerCase())) {
      score += 1;
      matchedSignals.push(`keyword:${trimmed.toLowerCase()}`);
    }
  }

  // Stage 2: Reject automated / bulk mail when not strongly GDG-relevant.
  const autoSubmitted = email.headers.autoSubmitted?.toLowerCase() ?? '';
  if (
    !allowlisted &&
    (autoSubmitted.includes('auto-replied') || autoSubmitted.includes('auto-generated')) &&
    score < 3
  ) {
    return {
      relevant: false,
      score,
      matchedSignals,
      rejectionReason: 'auto-submitted-mail',
    };
  }

  const precedence = email.headers.precedence?.toLowerCase() ?? '';
  if (!allowlisted && ['bulk', 'junk', 'list'].includes(precedence) && score < 3) {
    return {
      relevant: false,
      score,
      matchedSignals,
      rejectionReason: `bulk-precedence:${precedence}`,
    };
  }

  const localPart = senderAddress.split('@')[0] ?? '';
  if (
    !allowlisted &&
    NOISE_SENDER_LOCAL_PARTS.some((prefix) => localPart.startsWith(prefix)) &&
    score < 3
  ) {
    return {
      relevant: false,
      score,
      matchedSignals,
      rejectionReason: 'automated-noreply-sender',
    };
  }

  if (!allowlisted && email.headers.listUnsubscribe && score < 3) {
    return {
      relevant: false,
      score,
      matchedSignals,
      rejectionReason: 'marketing-list-unsubscribe',
    };
  }

  // Stage 3: Reject transactional/irrelevant topics unless strongly GDG-related.
  for (const topic of IRRELEVANT_TOPIC_PATTERNS) {
    if (topic.pattern.test(combinedText) && score < 3) {
      return {
        relevant: false,
        score,
        matchedSignals,
        rejectionReason: `irrelevant-topic:${topic.label}`,
      };
    }
  }

  // Stage 4: Enforce minimum relevance threshold.
  const minScore = options?.minRelevanceScore ?? 1;
  if (score < minScore) {
    return {
      relevant: false,
      score,
      matchedSignals,
      rejectionReason: 'below-relevance-threshold',
    };
  }

  return {
    relevant: true,
    score,
    matchedSignals,
  };
}

/**
 * Converts a relevant ParsedEmail into sanitized, attachment-free text ready for
 * the AI processor.
 */
export function toAiProcessorInput(
  email: ParsedEmail,
  relevance: EmailRelevanceResult,
): PreparedEmailForAi {
  const sender = sanitizeRequiredText(email.sender, {
    fieldName: 'sender',
    maxLength: 200,
    singleLine: true,
  });

  const subject = sanitizeRequiredText(email.subject, {
    fieldName: 'subject',
    maxLength: DISCORD_EMBED_LIMITS.TITLE_MAX,
    singleLine: true,
  });

  const bodyText = sanitizeRequiredText(email.body, {
    fieldName: 'body',
    maxLength: DISCORD_EMBED_LIMITS.DESCRIPTION_MAX,
    singleLine: false,
  });

  return {
    emailId: email.id,
    sender,
    subject,
    bodyText,
    receivedAt: email.receivedAt,
    relevanceScore: relevance.score,
    matchedSignals: relevance.matchedSignals,
  };
}

/**
 * Filters a batch of parsed emails, discarding irrelevant items and returning only
 * sanitized text payloads for relevant emails.
 */
export function filterRelevantEmails(
  emails: readonly ParsedEmail[],
  options?: EmailFilterOptions,
): FilteredEmailBatch {
  const relevant: Array<{
    readonly email: ParsedEmail;
    readonly relevance: EmailRelevanceResult;
    readonly aiInput: PreparedEmailForAi;
  }> = [];
  const ignored: Array<{
    readonly emailId: string;
    readonly rejectionReason: string;
  }> = [];

  for (const email of emails) {
    const relevance = evaluateEmailRelevance(email, options);
    if (!relevance.relevant) {
      ignored.push({
        emailId: email.id,
        rejectionReason: relevance.rejectionReason ?? 'irrelevant',
      });
      continue;
    }

    relevant.push({
      email,
      relevance,
      aiInput: toAiProcessorInput(email, relevance),
    });
  }

  return { relevant, ignored };
}
