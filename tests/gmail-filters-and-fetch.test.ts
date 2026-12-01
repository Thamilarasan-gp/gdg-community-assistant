import { describe, expect, it, vi } from 'vitest';
import { GmailApiLike, GmailClient } from '../src/gmail/client.js';
import { fetchRecentRelevantEmails } from '../src/gmail/fetch-emails.js';
import {
  buildRecentEmailQuery,
  evaluateEmailRelevance,
  filterRelevantEmails,
} from '../src/gmail/filters.js';
import { ParsedEmail } from '../src/gmail/mime-parser.js';

function toBase64Url(text: string): string {
  return Buffer.from(text, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function makeParsedEmail(overrides?: Partial<ParsedEmail>): ParsedEmail {
  return {
    id: overrides?.id ?? 'email-1',
    threadId: overrides?.threadId ?? 'thread-1',
    sender: overrides?.sender ?? 'coordinator@campus.edu',
    subject: overrides?.subject ?? 'GDG on Campus Flutter Workshop RSVP',
    body: overrides?.body ?? 'Please confirm the auditorium booking for Saturday workshop.',
    receivedAt: overrides?.receivedAt ?? '2026-12-01T12:00:00.000Z',
    headers: overrides?.headers ?? {},
    ignoredAttachmentCount: overrides?.ignoredAttachmentCount ?? 0,
  };
}

describe('buildRecentEmailQuery', () => {
  it('builds a bounded recent search window query excluding spam, trash, promotions, and social', () => {
    const fixedNow = new Date('2026-12-01T12:00:00.000Z');
    const query = buildRecentEmailQuery({ windowHours: 24, now: fixedNow });

    const expectedAfter = Math.floor(
      (fixedNow.getTime() - 24 * 60 * 60 * 1000) / 1000,
    );
    expect(query).toBe(
      `after:${expectedAfter} -in:spam -in:trash -category:promotions -category:social`,
    );
  });

  it('clamps search window hours between 1 and 168', () => {
    const fixedNow = new Date('2026-12-01T12:00:00.000Z');
    const minQuery = buildRecentEmailQuery({ windowHours: 0, now: fixedNow });
    const maxQuery = buildRecentEmailQuery({ windowHours: 500, now: fixedNow });

    expect(minQuery).toContain(
      `after:${Math.floor((fixedNow.getTime() - 3600 * 1000) / 1000)}`,
    );
    expect(maxQuery).toContain(
      `after:${Math.floor((fixedNow.getTime() - 168 * 3600 * 1000) / 1000)}`,
    );
  });
});

describe('evaluateEmailRelevance & filterRelevantEmails', () => {
  it('accepts relevant GDG community and event emails', () => {
    const gdgEmail = makeParsedEmail();
    const res = evaluateEmailRelevance(gdgEmail);

    expect(res.relevant).toBe(true);
    expect(res.score).toBeGreaterThanOrEqual(3);
    expect(res.matchedSignals).toContain('gdg-brand');
  });

  it('allows trusted GDG platform noreply senders', () => {
    const bevyEmail = makeParsedEmail({
      sender: 'GDG Community <noreply@gdg.community.dev>',
      subject: 'New RSVP milestone reached',
      body: 'Your chapter event now has 120 registrations.',
    });

    const res = evaluateEmailRelevance(bevyEmail);
    expect(res.relevant).toBe(true);
    expect(res.matchedSignals).toContain('allowlisted-sender');
  });

  it('ignores OTPs, marketing newsletters, bulk auto-replies, and unrelated emails', () => {
    const otpEmail = makeParsedEmail({
      id: 'otp-1',
      sender: 'noreply@bank.example.com',
      subject: 'Your verification code',
      body: 'Use OTP code 449911 to sign in.',
    });

    const newsletterEmail = makeParsedEmail({
      id: 'news-1',
      sender: 'digest@techstore.example.com',
      subject: 'Flash sale 50% off today',
      body: 'Check out our weekend deals!',
      headers: { listUnsubscribe: '<mailto:unsub@techstore.example.com>' },
    });

    const autoReplyEmail = makeParsedEmail({
      id: 'auto-1',
      sender: 'someone@example.com',
      subject: 'Out of office',
      body: 'I am currently away on vacation.',
      headers: { autoSubmitted: 'auto-replied' },
    });

    const batch = filterRelevantEmails([makeParsedEmail(), otpEmail, newsletterEmail, autoReplyEmail]);
    expect(batch.relevant).toHaveLength(1);
    expect(batch.relevant[0]?.aiInput.emailId).toBe('email-1');
    expect(batch.ignored).toHaveLength(3);
  });
});

describe('fetchRecentRelevantEmails', () => {
  it('fetches recent emails, strips attachments, filters noise, and returns sanitized text for AI', async () => {
    const listMock = vi.fn().mockResolvedValue({
      data: { messages: [{ id: 'relevant-1' }, { id: 'irrelevant-2' }] },
    });

    const getMock = vi.fn().mockImplementation(async ({ id }: { id: string }) => {
      if (id === 'relevant-1') {
        return {
          data: {
            id: 'relevant-1',
            threadId: 't-1',
            internalDate: '1796140800000',
            payload: {
              mimeType: 'multipart/mixed',
              headers: [
                { name: 'From', value: 'Speaker <speaker@dev.example>' },
                { name: 'Subject', value: 'GDG Study Jam Slides & Prep' },
              ],
              parts: [
                {
                  mimeType: 'text/plain',
                  body: {
                    data: toBase64Url(
                      'Hello @everyone! Here is the Build with AI workshop agenda. <script>bad()</script>',
                    ),
                  },
                },
                {
                  mimeType: 'application/pdf',
                  filename: 'slides.pdf',
                  body: { attachmentId: 'ATT_999', size: 99999 },
                },
              ],
            },
          },
        };
      }

      return {
        data: {
          id: 'irrelevant-2',
          threadId: 't-2',
          internalDate: '1796140800000',
          payload: {
            mimeType: 'text/plain',
            headers: [
              { name: 'From', value: 'no-reply@shop.example' },
              { name: 'Subject', value: 'Order confirmation #12345' },
            ],
            body: { data: toBase64Url('Your package has shipped.') },
          },
        },
      };
    });

    const api: GmailApiLike = {
      users: { messages: { list: listMock, get: getMock } },
    };
    const gmailClient = new GmailClient(api);

    const result = await fetchRecentRelevantEmails({
      gmailClient,
      searchWindowHours: 24,
      maxResults: 10,
    });

    expect(result.fetchedCount).toBe(2);
    expect(result.relevantEmails).toHaveLength(1);
    expect(result.ignoredCount).toBe(1);
    expect(result.ignoredAttachmentCount).toBe(1);

    const aiPayload = result.relevantEmails[0]!;
    expect(aiPayload.emailId).toBe('relevant-1');
    expect(aiPayload.bodyText).toContain('Build with AI workshop agenda');
    expect(aiPayload.bodyText).toContain('@[everyone]');
    expect(aiPayload.bodyText).not.toContain('<script>');
    expect(JSON.stringify(aiPayload)).not.toContain('slides.pdf');
    expect(JSON.stringify(aiPayload)).not.toContain('ATT_999');
  });
});
