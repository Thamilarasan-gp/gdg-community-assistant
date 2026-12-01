import { buildLogEmbed } from '../discord/embeds.js';
import { DiscordLogSender } from '../discord/sender.js';
import { assertNoForbiddenPayloadFields } from '../security/sanitizer.js';
import {
  EventReportInput,
  LogEntry,
  LogLevel,
  LogMetadata,
  LogSendResult,
  OperationalLogInput,
} from '../types/logs.js';
import { formatIsoTimestamp } from '../utils/timestamp.js';

export type LogSummaryInput = Omit<LogEntry, 'level'>;

/**
 * High-level structured logging service for GDG on Campus community operations.
 * Formats structured INFO, SUCCESS, WARNING, ERROR, and GDG_EVENT entries into
 * sanitized Discord embeds and sends them exclusively via DiscordLogSender.
 */
export class CommunityLogger {
  private readonly sender: DiscordLogSender;

  constructor(sender: DiscordLogSender) {
    this.sender = sender;
  }

  /**
   * Validates, sanitizes, formats, and delivers a structured log entry.
   * Rejects payloads containing forbidden fields (e.g., channelId, attachments, rawEmail).
   */
  public async log(entry: LogEntry): Promise<LogSendResult> {
    assertNoForbiddenPayloadFields(entry);

    const timestamp = formatIsoTimestamp(entry.timestamp);
    const normalizedEntry: LogEntry = {
      ...entry,
      timestamp,
    };

    const embed = buildLogEmbed(normalizedEntry);
    const delivery = await this.sender.sendEmbed(embed);

    return {
      messageId: delivery.messageId,
      channelId: delivery.channelId,
      level: entry.level,
      timestamp,
    };
  }

  public async info(input: LogSummaryInput): Promise<LogSendResult> {
    return this.logWithLevel('INFO', input);
  }

  public async success(input: LogSummaryInput): Promise<LogSendResult> {
    return this.logWithLevel('SUCCESS', input);
  }

  public async warning(input: LogSummaryInput): Promise<LogSendResult> {
    return this.logWithLevel('WARNING', input);
  }

  public async error(input: LogSummaryInput): Promise<LogSendResult> {
    return this.logWithLevel('ERROR', input);
  }

  public async gdgEvent(input: LogSummaryInput): Promise<LogSendResult> {
    return this.logWithLevel('GDG_EVENT', input);
  }

  /**
   * Sends a structured operational log (INFO, SUCCESS, WARNING, or ERROR).
   */
  public async sendOperationalLog(input: OperationalLogInput): Promise<LogSendResult> {
    return this.log(input);
  }

  /**
   * Sends a structured GDG event report under the GDG_EVENT log level.
   */
  public async sendEventReport(report: EventReportInput): Promise<LogSendResult> {
    assertNoForbiddenPayloadFields(report);

    const metadata: Record<string, string | number | boolean> = {
      ...(report.metadata ?? {}),
    };

    if (report.eventDate !== undefined) {
      metadata['Event Date'] = formatIsoTimestamp(report.eventDate);
    }
    if (report.location !== undefined) {
      metadata['Location'] = report.location;
    }
    if (report.organizer !== undefined) {
      metadata['Organizer'] = report.organizer;
    }

    const combinedMetadata: LogMetadata | undefined =
      Object.keys(metadata).length > 0 ? metadata : undefined;

    return this.log({
      level: 'GDG_EVENT',
      title: report.title,
      description: report.description,
      source: report.source,
      status: report.status,
      timestamp: report.timestamp,
      metadata: combinedMetadata,
    });
  }

  private async logWithLevel(level: LogLevel, input: LogSummaryInput): Promise<LogSendResult> {
    assertNoForbiddenPayloadFields(input);
    return this.log({
      ...input,
      level,
    });
  }
}
