import { describe, expect, it } from 'vitest';
import { MimeParseError, parseGmailMessage } from '../src/gmail/mime-parser.js';

function toBase64Url(text: string): string {
  return Buffer.from(text, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

describe('parseGmailMessage', () => {
  it('extracts sender, subject, plain-text body, and ignores attachments', () => {
    const parsed = parseGmailMessage({
      id: 'msg-100',
      threadId: 'thr-100',
      internalDate: '1796140800000',
      payload: {
        mimeType: 'multipart/mixed',
        headers: [
          { name: 'From', value: 'GDG Lead <lead@gdg.community.dev>' },
          { name: 'Subject', value: 'DevFest Speaker Schedule' },
          { name: 'List-Unsubscribe', value: '<mailto:unsub@example.com>' },
        ],
        parts: [
          {
            mimeType: 'multipart/alternative',
            parts: [
              {
                mimeType: 'text/plain',
                body: { data: toBase64Url('Hi team,\nKeynote starts at 10:00 AM.') },
              },
              {
                mimeType: 'text/html',
                body: { data: toBase64Url('<p>Hi team,<br/>Keynote starts at 10:00 AM.</p>') },
              },
            ],
          },
          {
            mimeType: 'application/pdf',
            filename: 'speaker-deck.pdf',
            body: { attachmentId: 'ATT_12345', size: 204800 },
          },
          {
            mimeType: 'image/png',
            filename: 'poster.png',
            body: { attachmentId: 'ATT_67890', size: 102400 },
          },
        ],
      },
    });

    expect(parsed.id).toBe('msg-100');
    expect(parsed.sender).toBe('GDG Lead <lead@gdg.community.dev>');
    expect(parsed.subject).toBe('DevFest Speaker Schedule');
    expect(parsed.body).toBe('Hi team,\nKeynote starts at 10:00 AM.');
    expect(parsed.ignoredAttachmentCount).toBe(2);
    expect(JSON.stringify(parsed)).not.toContain('speaker-deck.pdf');
    expect(JSON.stringify(parsed)).not.toContain('ATT_12345');
  });

  it('converts HTML-only body to plain text and strips scripts', () => {
    const parsed = parseGmailMessage({
      id: 'msg-101',
      payload: {
        mimeType: 'text/html',
        headers: [
          { name: 'From', value: 'events@campus.edu' },
          { name: 'Subject', value: 'Workshop Venue Confirmation' },
        ],
        body: {
          data: toBase64Url(
            '<html><head><script>alert(1)</script></head><body><p>Room 302 is booked.</p><p>Bring laptops &amp; chargers.</p></body></html>',
          ),
        },
      },
    });

    expect(parsed.body).toContain('Room 302 is booked.');
    expect(parsed.body).toContain('Bring laptops & chargers.');
    expect(parsed.body).not.toContain('alert(1)');
    expect(parsed.body).not.toContain('<p>');
  });

  it('throws MimeParseError when message id or payload is missing', () => {
    expect(() => parseGmailMessage({ id: '' })).toThrow(MimeParseError);
    expect(() => parseGmailMessage({ id: 'msg-1' })).toThrow(MimeParseError);
  });
});
