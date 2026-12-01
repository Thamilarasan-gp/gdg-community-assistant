export const LOG_LEVELS = ['INFO', 'SUCCESS', 'WARNING', 'ERROR', 'GDG_EVENT'] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];

export type LogMetadataValue = string | number | boolean;

export type LogMetadata = Readonly<Record<string, LogMetadataValue>>;

/**
 * Structured log entry supported by the GDG Community Assistant Discord logger.
 * Intentionally excludes any destination channel ID, attachment, or raw email fields.
 */
export interface LogEntry {
  readonly level: LogLevel;
  readonly title: string;
  readonly description: string;
  readonly source: string;
  readonly status: string;
  readonly timestamp?: Date | string | undefined;
  readonly metadata?: LogMetadata | undefined;
}

/**
 * Payload for operational logs (INFO, SUCCESS, WARNING, ERROR).
 */
export interface OperationalLogInput {
  readonly level: Exclude<LogLevel, 'GDG_EVENT'>;
  readonly title: string;
  readonly description: string;
  readonly source: string;
  readonly status: string;
  readonly timestamp?: Date | string | undefined;
  readonly metadata?: LogMetadata | undefined;
}

/**
 * Payload for GDG event reports (always logged under GDG_EVENT level).
 */
export interface EventReportInput {
  readonly title: string;
  readonly description: string;
  readonly source: string;
  readonly status: string;
  readonly eventDate?: Date | string | undefined;
  readonly location?: string | undefined;
  readonly organizer?: string | undefined;
  readonly timestamp?: Date | string | undefined;
  readonly metadata?: LogMetadata | undefined;
}

export interface LogSendResult {
  readonly messageId: string;
  readonly channelId: string;
  readonly level: LogLevel;
  readonly timestamp: string;
}
