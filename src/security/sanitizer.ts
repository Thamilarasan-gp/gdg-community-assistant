export const DISCORD_EMBED_LIMITS = {
  TITLE_MAX: 256,
  DESCRIPTION_MAX: 4096,
  FIELD_NAME_MAX: 256,
  FIELD_VALUE_MAX: 1024,
  FOOTER_MAX: 2048,
  TOTAL_MAX: 6000,
  MAX_FIELDS: 25,
} as const;

export const INPUT_SAFETY_LIMITS = {
  SOURCE_MAX: 120,
  STATUS_MAX: 64,
  RAW_INPUT_MAX: 16000,
  MAX_METADATA_ENTRIES: 10,
} as const;

export class LogValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LogValidationError';
  }
}

// ASCII control characters (excluding \t, \n) and invisible Unicode / bidi override chars
const CONTROL_AND_INVISIBLE_CHARS =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

// HTML script/style blocks and tags commonly found in untrusted email bodies
const SCRIPT_OR_STYLE_BLOCK = /<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi;
const HTML_TAG_REGEX = /<\/?[a-z][^>]*>/gi;

// Credential / secret patterns that must never be leaked into Discord logs
const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:mfa\.[A-Za-z0-9_-]{20,}|[A-Za-z0-9_-]{24,28}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,})\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/gi,
  /\bBot\s+[A-Za-z0-9._-]{20,}\b/g,
  /\b(?:DISCORD_BOT_TOKEN|API_KEY|SECRET_KEY|ACCESS_TOKEN|PASSWORD)\s*[:=]\s*\S+/gi,
];

function stripUntrustedMarkupAndControlChars(raw: string): string {
  let text = raw.replace(/\r\n?/g, '\n');
  text = text.replace(CONTROL_AND_INVISIBLE_CHARS, '');
  text = text.replace(SCRIPT_OR_STYLE_BLOCK, ' ');
  text = text.replace(HTML_TAG_REGEX, ' ');

  for (const pattern of SECRET_PATTERNS) {
    text = text.replace(pattern, '[REDACTED]');
  }

  // Neutralize Discord mass mentions and user/role/channel mention tokens
  text = text
    .replace(/@everyone/gi, '@[everyone]')
    .replace(/@here/gi, '@[here]')
    .replace(/<@!?\d+>/g, '[user-mention]')
    .replace(/<@&\d+>/g, '[role-mention]')
    .replace(/<#\d+>/g, '[channel-mention]');

  // Collapse excessive blank lines/spaces while preserving single newlines for readability
  text = text
    .split('\n')
    .map((line) => line.replace(/[ \t]{2,}/g, ' ').trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return text;
}

/**
 * Truncates text cleanly to `maxLength` without exceeding the limit.
 */
export function truncateText(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }
  const suffix = '… [truncated]';
  if (maxLength <= suffix.length) {
    return value.slice(0, maxLength);
  }
  return `${value.slice(0, maxLength - suffix.length)}${suffix}`;
}

export interface SanitizeTextOptions {
  readonly fieldName: string;
  readonly maxLength: number;
  readonly singleLine?: boolean | undefined;
}

/**
 * Sanitizes untrusted text (including email-derived content), validates non-empty
 * output and raw upper-bound length, and bounds text to Discord limits.
 */
export function sanitizeRequiredText(raw: unknown, options: SanitizeTextOptions): string {
  if (typeof raw !== 'string') {
    throw new LogValidationError(`Field "${options.fieldName}" must be a string.`);
  }

  if (raw.length > INPUT_SAFETY_LIMITS.RAW_INPUT_MAX) {
    throw new LogValidationError(
      `Field "${options.fieldName}" exceeds maximum allowed raw input length (${INPUT_SAFETY_LIMITS.RAW_INPUT_MAX}).`,
    );
  }

  let sanitized = stripUntrustedMarkupAndControlChars(raw);
  if (options.singleLine) {
    sanitized = sanitized.replace(/\s+/g, ' ').trim();
  }

  if (!sanitized) {
    throw new LogValidationError(
      `Field "${options.fieldName}" must not be empty after sanitization.`,
    );
  }

  return truncateText(sanitized, options.maxLength);
}

/**
 * Rejects forbidden runtime fields such as arbitrary channel IDs, attachments,
 * or raw email payloads supplied via untyped external objects.
 */
export function assertNoForbiddenPayloadFields(payload: unknown): void {
  if (!payload || typeof payload !== 'object') {
    throw new LogValidationError('Log payload must be a non-null object.');
  }

  const forbiddenKeys = [
    'channelId',
    'targetChannelId',
    'destinationChannelId',
    'channel',
    'attachments',
    'files',
    'rawEmail',
    'emailBody',
    'forwardTo',
  ];

  const record = payload as Record<string, unknown>;
  for (const key of forbiddenKeys) {
    if (key in record && record[key] !== undefined) {
      throw new LogValidationError(
        `Security policy violation: field "${key}" is not allowed in log payloads.`,
      );
    }
  }
}
