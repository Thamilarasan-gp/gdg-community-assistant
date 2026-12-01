import {
  DISCORD_EMBED_LIMITS,
  INPUT_SAFETY_LIMITS,
  LogValidationError,
  sanitizeRequiredText,
  truncateText,
} from '../security/sanitizer.js';
import { LOG_LEVELS, LogEntry, LogLevel, LogMetadata } from '../types/logs.js';
import { toValidDate } from '../utils/timestamp.js';

export interface DiscordEmbedField {
  readonly name: string;
  readonly value: string;
  readonly inline: boolean;
}

export interface DiscordEmbedPayload {
  readonly color: number;
  readonly title: string;
  readonly description: string;
  readonly fields: DiscordEmbedField[];
  readonly timestamp: string;
  readonly footer: { readonly text: string };
}

interface LevelStyle {
  readonly color: number;
  readonly label: string;
}

const LEVEL_STYLE_MAP: Record<LogLevel, LevelStyle> = {
  INFO: { color: 0x3b82f6, label: 'INFO' },
  SUCCESS: { color: 0x22c55e, label: 'SUCCESS' },
  WARNING: { color: 0xf59e0b, label: 'WARNING' },
  ERROR: { color: 0xef4444, label: 'ERROR' },
  GDG_EVENT: { color: 0x4285f4, label: 'GDG EVENT' },
};

const FOOTER_TEXT = 'GDG Community Assistant • Private Logs';

function isValidLogLevel(level: unknown): level is LogLevel {
  return typeof level === 'string' && (LOG_LEVELS as readonly string[]).includes(level);
}

function sanitizeMetadataFields(metadata: LogMetadata | undefined): DiscordEmbedField[] {
  if (!metadata) {
    return [];
  }

  const entries = Object.entries(metadata);
  if (entries.length > INPUT_SAFETY_LIMITS.MAX_METADATA_ENTRIES) {
    throw new LogValidationError(
      `Metadata exceeds maximum allowed entries (${INPUT_SAFETY_LIMITS.MAX_METADATA_ENTRIES}).`,
    );
  }

  return entries.map(([rawKey, rawValue]) => {
    const name = sanitizeRequiredText(rawKey, {
      fieldName: 'metadata.key',
      maxLength: DISCORD_EMBED_LIMITS.FIELD_NAME_MAX,
      singleLine: true,
    });
    const value = sanitizeRequiredText(String(rawValue), {
      fieldName: `metadata.${name}`,
      maxLength: DISCORD_EMBED_LIMITS.FIELD_VALUE_MAX,
      singleLine: false,
    });
    return { name, value, inline: true };
  });
}

function calculateEmbedLength(
  title: string,
  description: string,
  fields: ReadonlyArray<DiscordEmbedField>,
  footer: string,
): number {
  const fieldsTotal = fields.reduce((sum, f) => sum + f.name.length + f.value.length, 0);
  return title.length + description.length + fieldsTotal + footer.length;
}

/**
 * Validates, sanitizes, and formats a structured LogEntry into a plain Discord API v10
 * embed payload without requiring `discord.js` at runtime (safe for Cloudflare Workers).
 */
export function buildLogEmbedPayload(entry: LogEntry): DiscordEmbedPayload {
  if (!isValidLogLevel(entry.level)) {
    throw new LogValidationError(
      `Unsupported log level "${String(entry.level)}". Expected one of: ${LOG_LEVELS.join(', ')}.`,
    );
  }

  const style = LEVEL_STYLE_MAP[entry.level];
  const prefix = `[${style.label}] `;

  const sanitizedTitleBody = sanitizeRequiredText(entry.title, {
    fieldName: 'title',
    maxLength: DISCORD_EMBED_LIMITS.TITLE_MAX - prefix.length,
    singleLine: true,
  });
  const title = `${prefix}${sanitizedTitleBody}`;

  const source = sanitizeRequiredText(entry.source, {
    fieldName: 'source',
    maxLength: INPUT_SAFETY_LIMITS.SOURCE_MAX,
    singleLine: true,
  });

  const status = sanitizeRequiredText(entry.status, {
    fieldName: 'status',
    maxLength: INPUT_SAFETY_LIMITS.STATUS_MAX,
    singleLine: true,
  });

  let description = sanitizeRequiredText(entry.description, {
    fieldName: 'description',
    maxLength: DISCORD_EMBED_LIMITS.DESCRIPTION_MAX,
    singleLine: false,
  });

  const baseFields: DiscordEmbedField[] = [
    { name: 'Source', value: source, inline: true },
    { name: 'Status', value: status, inline: true },
    { name: 'Level', value: style.label, inline: true },
  ];

  const extraFields = sanitizeMetadataFields(entry.metadata);
  const fields = [...baseFields, ...extraFields].slice(0, DISCORD_EMBED_LIMITS.MAX_FIELDS);
  const timestamp = toValidDate(entry.timestamp).toISOString();

  const overhead = calculateEmbedLength(title, '', fields, FOOTER_TEXT);
  const maxDescriptionBudget = DISCORD_EMBED_LIMITS.TOTAL_MAX - overhead;
  if (maxDescriptionBudget <= 0) {
    throw new LogValidationError(
      'Embed fields exceed Discord total embed character budget (6000 characters).',
    );
  }
  if (description.length > maxDescriptionBudget) {
    description = truncateText(description, maxDescriptionBudget);
  }

  return {
    color: style.color,
    title,
    description,
    fields,
    timestamp,
    footer: { text: FOOTER_TEXT },
  };
}
