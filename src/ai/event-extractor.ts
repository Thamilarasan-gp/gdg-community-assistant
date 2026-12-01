import { PreparedEmailForAi } from '../gmail/filters.js';
import { LogEntry, LogMetadataValue } from '../types/logs.js';
import { EmailClassifier } from './classifier.js';
import {
  EmailClassificationResult,
  ExtractedEventDetails,
  InformationCertainty,
} from './event-schema.js';

export interface EventExtractionOutcome {
  readonly classification: EmailClassificationResult;
  readonly hasConfirmedEvent: boolean;
  readonly missingRequiredEventFields: readonly string[];
  readonly logEntry: LogEntry | null;
}

const CORE_EVENT_FIELDS: ReadonlyArray<keyof ExtractedEventDetails> = [
  'eventName',
  'eventDate',
  'startTime',
  'venue',
  'format',
];

function computeMissingEventFields(event: ExtractedEventDetails | null): string[] {
  if (!event) {
    return [...CORE_EVENT_FIELDS];
  }
  return CORE_EVENT_FIELDS.filter((field) => event[field] === null);
}

function buildEventMetadata(
  event: ExtractedEventDetails,
  certainty: InformationCertainty,
  uncertainFields: readonly string[],
): Record<string, LogMetadataValue> {
  const metadata: Record<string, LogMetadataValue> = {
    Certainty: certainty,
    'Source Subject': event.sourceEmailSubject ?? 'Unavailable',
  };

  const optionalPairs: ReadonlyArray<[string, string | null]> = [
    ['Organizer', event.organizer],
    ['Event Date', event.eventDate],
    ['Start Time', event.startTime],
    ['End Time', event.endTime],
    ['Venue', event.venue],
    ['Format', event.format],
    ['Registration URL', event.registrationUrl],
  ];

  for (const [label, value] of optionalPairs) {
    if (value !== null) {
      metadata[label] = value;
    }
  }

  if (uncertainFields.length > 0) {
    metadata['Uncertain Fields'] = uncertainFields.join(', ');
  }

  return metadata;
}

/**
 * Converts a validated AI classification into an attachment-free, channel-agnostic
 * Discord LogEntry (returning null for NOT_RELEVANT emails).
 */
export function classificationToLogEntry(
  result: EmailClassificationResult,
  sourceEmail: PreparedEmailForAi,
): LogEntry | null {
  if (result.category === 'NOT_RELEVANT') {
    return null;
  }

  if (result.category === 'GDG_EVENT' && result.event) {
    return {
      level: 'GDG_EVENT',
      title: result.event.eventName ?? sourceEmail.subject,
      description: result.event.eventDescription ?? result.summary,
      source: 'gmail-ai-extractor',
      status: result.certainty,
      timestamp: sourceEmail.receivedAt,
      metadata: buildEventMetadata(result.event, result.certainty, result.uncertainFields),
    };
  }

  if (result.category === 'GDG_ANNOUNCEMENT') {
    return {
      level: 'INFO',
      title: sourceEmail.subject,
      description: result.summary,
      source: 'gmail-ai-classifier',
      status: 'GDG_ANNOUNCEMENT',
      timestamp: sourceEmail.receivedAt,
      metadata: {
        Certainty: result.certainty,
      },
    };
  }

  // UNCERTAIN category -> WARNING for manual review in private logs channel
  const metadata: Record<string, LogMetadataValue> = {
    Certainty: 'UNCERTAIN',
  };
  if (result.uncertainFields.length > 0) {
    metadata['Uncertain Fields'] = result.uncertainFields.join(', ');
  }

  return {
    level: 'WARNING',
    title: `[Needs Review] ${sourceEmail.subject}`,
    description: result.summary,
    source: 'gmail-ai-classifier',
    status: 'UNCERTAIN',
    timestamp: sourceEmail.receivedAt,
    metadata,
  };
}

/**
 * Orchestrates email classification, event extraction, confirmation checks, and
 * structured log conversion without ever inventing missing fields.
 */
export class GdgEventExtractor {
  private readonly classifier: EmailClassifier;

  constructor(classifier: EmailClassifier) {
    this.classifier = classifier;
  }

  public async extract(email: PreparedEmailForAi): Promise<EventExtractionOutcome> {
    const classification = await this.classifier.classifyEmail(email);
    const missingRequiredEventFields = computeMissingEventFields(classification.event);
    const hasConfirmedEvent =
      classification.category === 'GDG_EVENT' &&
      classification.certainty === 'CONFIRMED' &&
      classification.event !== null &&
      missingRequiredEventFields.length === 0;

    return {
      classification,
      hasConfirmedEvent,
      missingRequiredEventFields,
      logEntry: classificationToLogEntry(classification, email),
    };
  }

  public async extractBatch(
    emails: readonly PreparedEmailForAi[],
  ): Promise<EventExtractionOutcome[]> {
    const outcomes: EventExtractionOutcome[] = [];
    for (const email of emails) {
      outcomes.push(await this.extract(email));
    }
    return outcomes;
  }
}
