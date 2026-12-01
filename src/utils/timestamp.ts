export class InvalidTimestampError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidTimestampError';
  }
}

/**
 * Converts an optional Date or ISO string into a validated Date instance.
 * Defaults to the current UTC time when omitted.
 */
export function toValidDate(input?: Date | string): Date {
  if (input === undefined) {
    return new Date();
  }

  const parsed = input instanceof Date ? new Date(input.getTime()) : new Date(input.trim());
  if (Number.isNaN(parsed.getTime())) {
    throw new InvalidTimestampError('Invalid timestamp provided for log entry.');
  }

  return parsed;
}

/**
 * Formats an optional Date or date string into an ISO-8601 UTC timestamp string.
 */
export function formatIsoTimestamp(input?: Date | string): string {
  return toValidDate(input).toISOString();
}
