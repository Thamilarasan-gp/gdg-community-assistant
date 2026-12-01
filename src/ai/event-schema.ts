import type { Schema, Type as SchemaTypeEnum } from '@google/genai';

const SchemaType = {
  OBJECT: 'OBJECT',
  STRING: 'STRING',
  ARRAY: 'ARRAY',
} as const satisfies Record<'OBJECT' | 'STRING' | 'ARRAY', `${SchemaTypeEnum}`>;
import { PreparedEmailForAi } from '../gmail/filters.js';
import { DISCORD_EMBED_LIMITS, truncateText } from '../security/sanitizer.js';

export const EMAIL_CLASSIFICATION_CATEGORIES = [
  'GDG_EVENT',
  'GDG_ANNOUNCEMENT',
  'NOT_RELEVANT',
  'UNCERTAIN',
] as const;

export type EmailClassificationCategory = (typeof EMAIL_CLASSIFICATION_CATEGORIES)[number];

export const EVENT_FORMATS = ['ONLINE', 'OFFLINE', 'HYBRID'] as const;

export type EventFormat = (typeof EVENT_FORMATS)[number];

export const INFORMATION_CERTAINTIES = ['CONFIRMED', 'UNCERTAIN'] as const;

export type InformationCertainty = (typeof INFORMATION_CERTAINTIES)[number];

export interface ExtractedEventDetails {
  readonly eventName: string | null;
  readonly organizer: string | null;
  readonly eventDate: string | null;
  readonly startTime: string | null;
  readonly endTime: string | null;
  readonly venue: string | null;
  readonly format: EventFormat | null;
  readonly eventDescription: string | null;
  readonly registrationUrl: string | null;
  readonly sourceEmailSubject: string | null;
}

export interface EmailClassificationResult {
  readonly category: EmailClassificationCategory;
  readonly certainty: InformationCertainty;
  readonly uncertainFields: readonly string[];
  readonly confidenceNotes: string | null;
  readonly summary: string;
  readonly event: ExtractedEventDetails | null;
}

export class AiSchemaValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AiSchemaValidationError';
  }
}

/**
 * Gemini structured output JSON schema matching EmailClassificationResult.
 */
export const AI_CLASSIFICATION_SCHEMA: Schema = {
  type: SchemaType.OBJECT as SchemaTypeEnum,
  properties: {
    category: {
      type: SchemaType.STRING as SchemaTypeEnum,
      enum: [...EMAIL_CLASSIFICATION_CATEGORIES],
    },
    certainty: {
      type: SchemaType.STRING as SchemaTypeEnum,
      enum: [...INFORMATION_CERTAINTIES],
    },
    uncertainFields: {
      type: SchemaType.ARRAY as SchemaTypeEnum,
      items: { type: SchemaType.STRING as SchemaTypeEnum },
    },
    confidenceNotes: {
      type: SchemaType.STRING as SchemaTypeEnum,
      nullable: true,
    },
    summary: {
      type: SchemaType.STRING as SchemaTypeEnum,
    },
    event: {
      type: SchemaType.OBJECT as SchemaTypeEnum,
      nullable: true,
      properties: {
        eventName: { type: SchemaType.STRING as SchemaTypeEnum, nullable: true },
        organizer: { type: SchemaType.STRING as SchemaTypeEnum, nullable: true },
        eventDate: { type: SchemaType.STRING as SchemaTypeEnum, nullable: true },
        startTime: { type: SchemaType.STRING as SchemaTypeEnum, nullable: true },
        endTime: { type: SchemaType.STRING as SchemaTypeEnum, nullable: true },
        venue: { type: SchemaType.STRING as SchemaTypeEnum, nullable: true },
        format: {
          type: SchemaType.STRING as SchemaTypeEnum,
          enum: [...EVENT_FORMATS],
          nullable: true,
        },
        eventDescription: { type: SchemaType.STRING as SchemaTypeEnum, nullable: true },
        registrationUrl: { type: SchemaType.STRING as SchemaTypeEnum, nullable: true },
        sourceEmailSubject: { type: SchemaType.STRING as SchemaTypeEnum, nullable: true },
      },
      required: [
        'eventName',
        'organizer',
        'eventDate',
        'startTime',
        'endTime',
        'venue',
        'format',
        'eventDescription',
        'registrationUrl',
        'sourceEmailSubject',
      ],
    },
  },
  required: ['category', 'certainty', 'uncertainFields', 'confidenceNotes', 'summary', 'event'],
};

const PLACEHOLDER_STRINGS = new Set([
  '',
  'null',
  'none',
  'n/a',
  'na',
  'unknown',
  'unavailable',
  'unspecified',
  'not provided',
  'not specified',
  'not mentioned',
]);

const TENTATIVE_PATTERN = /\b(tbd|tba|tentative|to be announced|to be confirmed|pending|unconfirmed|might|possibly)\b/i;

const PERSONAL_EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const PHONE_NUMBER_PATTERN = /(?:\+?\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)|\d{2,4})[\s.-]?\d{3,4}[\s.-]?\d{3,4}\b/g;

/**
 * Removes unnecessary personal contact details (emails, phone numbers) and
 * normalizes whitespace in extracted prose.
 */
export function scrubPersonalInfo(text: string): string {
  return text
    .replace(PERSONAL_EMAIL_PATTERN, '[email-removed]')
    .replace(PHONE_NUMBER_PATTERN, (match) => (match.replace(/\D/g, '').length >= 7 ? '[phone-removed]' : match))
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function normalizeNullableString(value: unknown, maxLength: number, scrubPii = false): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new AiSchemaValidationError(`Expected string or null field, received ${typeof value}.`);
  }

  let cleaned = value.trim();
  if (PLACEHOLDER_STRINGS.has(cleaned.toLowerCase())) {
    return null;
  }

  if (scrubPii) {
    cleaned = scrubPersonalInfo(cleaned);
  }

  if (!cleaned) {
    return null;
  }

  return truncateText(cleaned, maxLength);
}

function normalizeFormat(value: unknown): EventFormat | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new AiSchemaValidationError('Event format must be a string or null.');
  }

  const upper = value.trim().toUpperCase();
  if (!upper || PLACEHOLDER_STRINGS.has(upper.toLowerCase())) {
    return null;
  }
  if (upper === 'ONLINE' || upper === 'OFFLINE' || upper === 'HYBRID') {
    return upper;
  }
  if (upper === 'VIRTUAL' || upper === 'REMOTE') {
    return 'ONLINE';
  }
  if (upper === 'IN-PERSON' || upper === 'IN PERSON' || upper === 'ONSITE') {
    return 'OFFLINE';
  }
  return null;
}

/**
 * Extracts all http(s) URLs present in the supplied email text.
 */
export function extractUrlsFromEmailText(text: string): string[] {
  const matches = text.match(/https?:\/\/[^\s<>"{}|\\^`[\]]+/gi) ?? [];
  return matches.map((u) => u.replace(/[),.;:!?]+$/, ''));
}

/**
 * Verifies a model-extracted registrationUrl is valid http(s) AND actually present
 * in the supplied email text. Prevents fabricated or injected URLs.
 */
export function validateGroundedUrl(
  candidateUrl: unknown,
  suppliedEmailText: string,
): string | null {
  if (candidateUrl === null || candidateUrl === undefined) {
    return null;
  }
  if (typeof candidateUrl !== 'string') {
    return null;
  }

  const trimmed = candidateUrl.trim().replace(/[),.;:!?]+$/, '');
  if (!trimmed || PLACEHOLDER_STRINGS.has(trimmed.toLowerCase())) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }

  const emailUrls = extractUrlsFromEmailText(suppliedEmailText);
  const normalizedCandidate = trimmed.replace(/\/+$/, '').toLowerCase();

  const isPresentInEmail = emailUrls.some(
    (emailUrl) => emailUrl.replace(/\/+$/, '').toLowerCase() === normalizedCandidate,
  );

  return isPresentInEmail ? trimmed : null;
}

function stripJsonCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return fenced?.[1]?.trim() ?? trimmed;
}

/**
 * Parses and strictly validates the AI JSON classification/extraction response
 * against schema rules, URL grounding, null handling, and PII minimization.
 */
export function parseAndValidateClassificationResponse(
  rawJsonText: string,
  sourceEmail: PreparedEmailForAi,
): EmailClassificationResult {
  if (typeof rawJsonText !== 'string' || !rawJsonText.trim()) {
    throw new AiSchemaValidationError('AI returned an empty classification response.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonCodeFences(rawJsonText));
  } catch {
    throw new AiSchemaValidationError('AI response is not valid JSON.');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AiSchemaValidationError('AI response JSON root must be an object.');
  }

  const record = parsed as Record<string, unknown>;
  const category = record['category'];
  if (
    typeof category !== 'string' ||
    !(EMAIL_CLASSIFICATION_CATEGORIES as readonly string[]).includes(category)
  ) {
    throw new AiSchemaValidationError(
      `Invalid classification category "${String(category)}".`,
    );
  }

  const rawCertainty = record['certainty'];
  let certainty: InformationCertainty =
    typeof rawCertainty === 'string' &&
    (INFORMATION_CERTAINTIES as readonly string[]).includes(rawCertainty)
      ? (rawCertainty as InformationCertainty)
      : 'UNCERTAIN';

  const uncertainFieldsSet = new Set<string>();
  if (Array.isArray(record['uncertainFields'])) {
    for (const item of record['uncertainFields']) {
      if (typeof item === 'string' && item.trim()) {
        uncertainFieldsSet.add(item.trim());
      }
    }
  }

  const summary =
    normalizeNullableString(record['summary'], DISCORD_EMBED_LIMITS.DESCRIPTION_MAX, true) ??
    `Classified email: ${sourceEmail.subject}`;

  let confidenceNotes = normalizeNullableString(record['confidenceNotes'], 500, true);

  let event: ExtractedEventDetails | null = null;
  const rawEvent = record['event'];
  const shouldHaveEvent = category === 'GDG_EVENT' || (category === 'UNCERTAIN' && rawEvent && typeof rawEvent === 'object');

  if (shouldHaveEvent && rawEvent !== null && rawEvent !== undefined) {
    if (typeof rawEvent !== 'object' || Array.isArray(rawEvent)) {
      throw new AiSchemaValidationError('Event field must be an object or null.');
    }

    const ev = rawEvent as Record<string, unknown>;
    const suppliedText = `${sourceEmail.subject}\n${sourceEmail.bodyText}`;

    const eventName = normalizeNullableString(ev['eventName'], DISCORD_EMBED_LIMITS.TITLE_MAX, false);
    const organizer = normalizeNullableString(ev['organizer'], 160, true);
    const eventDate = normalizeNullableString(ev['eventDate'], 100, false);
    const startTime = normalizeNullableString(ev['startTime'], 64, false);
    const endTime = normalizeNullableString(ev['endTime'], 64, false);
    const venue = normalizeNullableString(ev['venue'], 200, true);
    const format = normalizeFormat(ev['format']);
    const eventDescription = normalizeNullableString(
      ev['eventDescription'],
      DISCORD_EMBED_LIMITS.DESCRIPTION_MAX,
      true,
    );

    const rawUrl = ev['registrationUrl'];
    const registrationUrl = validateGroundedUrl(rawUrl, suppliedText);
    if (typeof rawUrl === 'string' && rawUrl.trim() && !PLACEHOLDER_STRINGS.has(rawUrl.trim().toLowerCase()) && registrationUrl === null) {
      uncertainFieldsSet.add('registrationUrl');
      certainty = 'UNCERTAIN';
      confidenceNotes = confidenceNotes
        ? `${confidenceNotes} Rejected ungrounded registrationUrl not found in email.`
        : 'Rejected ungrounded registrationUrl not found in email.';
    }

    const fieldChecks: ReadonlyArray<[string, string | null]> = [
      ['eventName', eventName],
      ['organizer', organizer],
      ['eventDate', eventDate],
      ['startTime', startTime],
      ['endTime', endTime],
      ['venue', venue],
      ['eventDescription', eventDescription],
    ];

    for (const [fieldName, fieldVal] of fieldChecks) {
      if (fieldVal && TENTATIVE_PATTERN.test(fieldVal)) {
        uncertainFieldsSet.add(fieldName);
        certainty = 'UNCERTAIN';
      }
    }

    event = {
      eventName,
      organizer,
      eventDate,
      startTime,
      endTime,
      venue,
      format,
      eventDescription,
      registrationUrl,
      sourceEmailSubject: sourceEmail.subject,
    };
  }

  if (category === 'UNCERTAIN') {
    certainty = 'UNCERTAIN';
  }

  return {
    category: category as EmailClassificationCategory,
    certainty,
    uncertainFields: [...uncertainFieldsSet],
    confidenceNotes,
    summary,
    event,
  };
}
