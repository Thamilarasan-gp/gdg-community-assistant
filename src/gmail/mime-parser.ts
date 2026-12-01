import { INPUT_SAFETY_LIMITS } from '../security/sanitizer.js';
import { GmailMessageHeader, GmailMessagePart, GmailMessagePayload } from './client-base.js';

export const MAX_PARSED_BODY_CHARS = 12_000;

export class MimeParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MimeParseError';
  }
}

export interface EmailHeadersMetadata {
  readonly listUnsubscribe?: string | undefined;
  readonly autoSubmitted?: string | undefined;
  readonly precedence?: string | undefined;
}

/**
 * Attachment-free parsed representation of a Gmail message containing only
 * extracted sender, subject, text body, and filtering header metadata.
 */
export interface ParsedEmail {
  readonly id: string;
  readonly threadId: string;
  readonly sender: string;
  readonly subject: string;
  readonly body: string;
  readonly receivedAt: string;
  readonly headers: EmailHeadersMetadata;
  readonly ignoredAttachmentCount: number;
}

function getHeader(
  headers: readonly GmailMessageHeader[] | undefined,
  targetName: string,
): string | undefined {
  if (!headers) {
    return undefined;
  }
  const loweredTarget = targetName.toLowerCase();
  for (const header of headers) {
    if (header.name?.trim().toLowerCase() === loweredTarget) {
      const value = header.value?.trim();
      if (value) {
        return value;
      }
    }
  }
  return undefined;
}

function decodeBase64Url(encoded: string): string {
  const normalized = encoded.replace(/-/g, '+').replace(/_/g, '/');
  const padLength = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + '='.repeat(padLength);
  return Buffer.from(padded, 'base64').toString('utf8');
}

function decodeBasicHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

function htmlToPlainText(html: string): string {
  let text = html.replace(/<(script|style|head)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  text = text.replace(/<\s*(br|hr)\b[^>]*\/?>/gi, '\n');
  text = text.replace(/<\/(p|div|li|tr|h[1-6]|blockquote)>/gi, '\n');
  text = text.replace(/<[^>]+>/g, ' ');
  text = decodeBasicHtmlEntities(text);
  return text;
}

function normalizeBodyText(raw: string): string {
  const normalized = raw
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .split('\n')
    .map((line) => line.replace(/[ \t]{2,}/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (normalized.length <= MAX_PARSED_BODY_CHARS) {
    return normalized;
  }
  return `${normalized.slice(0, MAX_PARSED_BODY_CHARS - 14)}… [truncated]`;
}

function isAttachmentPart(part: GmailMessagePart): boolean {
  if (part.filename && part.filename.trim().length > 0) {
    return true;
  }
  if (part.body?.attachmentId && part.body.attachmentId.trim().length > 0) {
    return true;
  }
  const disposition = getHeader(part.headers, 'Content-Disposition')?.toLowerCase() ?? '';
  if (disposition.startsWith('attachment')) {
    return true;
  }
  const mime = (part.mimeType ?? '').toLowerCase();
  if (
    mime.startsWith('application/') ||
    mime.startsWith('image/') ||
    mime.startsWith('audio/') ||
    mime.startsWith('video/')
  ) {
    return true;
  }
  return false;
}

interface CollectedBodyParts {
  readonly plainTexts: string[];
  readonly htmlTexts: string[];
  ignoredAttachmentCount: number;
}

function collectTextParts(part: GmailMessagePart, acc: CollectedBodyParts): void {
  if (isAttachmentPart(part)) {
    acc.ignoredAttachmentCount += 1;
    return;
  }

  const mime = (part.mimeType ?? '').toLowerCase();
  const data = part.body?.data;

  if (data && mime === 'text/plain') {
    acc.plainTexts.push(decodeBase64Url(data));
  } else if (data && mime === 'text/html') {
    acc.htmlTexts.push(decodeBase64Url(data));
  }

  if (part.parts && part.parts.length > 0) {
    for (const child of part.parts) {
      collectTextParts(child, acc);
    }
  }
}

function resolveReceivedTimestamp(
  dateHeader: string | undefined,
  internalDate: string | null | undefined,
): string {
  if (internalDate && /^\d+$/.test(internalDate.trim())) {
    const ms = Number(internalDate.trim());
    if (Number.isFinite(ms)) {
      return new Date(ms).toISOString();
    }
  }
  if (dateHeader) {
    const parsed = new Date(dateHeader);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString();
    }
  }
  return new Date().toISOString();
}

/**
 * Extracts sender, subject, and plain-text body from a Gmail message payload.
 * Strictly ignores and never stores or forwards any email attachments.
 */
export function parseGmailMessage(message: GmailMessagePayload): ParsedEmail {
  const id = message.id?.trim();
  if (!id) {
    throw new MimeParseError('Gmail message is missing a valid id.');
  }

  const payload = message.payload;
  if (!payload) {
    throw new MimeParseError(`Gmail message "${id}" is missing its MIME payload.`);
  }

  const headers = payload.headers;
  const sender = (getHeader(headers, 'From') ?? '').slice(0, INPUT_SAFETY_LIMITS.SOURCE_MAX).trim();
  const subject = (getHeader(headers, 'Subject') ?? '(No Subject)').trim();
  const dateHeader = getHeader(headers, 'Date');

  const collected: CollectedBodyParts = {
    plainTexts: [],
    htmlTexts: [],
    ignoredAttachmentCount: 0,
  };
  collectTextParts(payload, collected);

  const rawBody =
    collected.plainTexts.length > 0
      ? collected.plainTexts.join('\n\n')
      : collected.htmlTexts.map(htmlToPlainText).join('\n\n');

  const body = normalizeBodyText(rawBody);

  return {
    id,
    threadId: message.threadId?.trim() || id,
    sender,
    subject,
    body,
    receivedAt: resolveReceivedTimestamp(dateHeader, message.internalDate),
    headers: {
      listUnsubscribe: getHeader(headers, 'List-Unsubscribe'),
      autoSubmitted: getHeader(headers, 'Auto-Submitted'),
      precedence: getHeader(headers, 'Precedence'),
    },
    ignoredAttachmentCount: collected.ignoredAttachmentCount,
  };
}
