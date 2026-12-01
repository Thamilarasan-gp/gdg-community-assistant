import { describe, expect, it } from 'vitest';
import { buildLogEmbed } from '../src/discord/embeds.js';
import {
  DISCORD_EMBED_LIMITS,
  LogValidationError,
  assertNoForbiddenPayloadFields,
  sanitizeRequiredText,
} from '../src/security/sanitizer.js';
import { LOG_LEVELS } from '../src/types/logs.js';

describe('sanitizer', () => {
  it('sanitizes untrusted email-derived HTML, scripts, control chars, and mass mentions', () => {
    const dirty =
      '<div>Hello\u200B @everyone and @here! <script>alert("xss")</script>Check <@123456789012345678> <#987654321098765432> <@&555555555555555555>\u0007</div>';

    const clean = sanitizeRequiredText(dirty, {
      fieldName: 'description',
      maxLength: DISCORD_EMBED_LIMITS.DESCRIPTION_MAX,
    });

    expect(clean).not.toContain('<script>');
    expect(clean).not.toContain('alert("xss")');
    expect(clean).not.toContain('<div>');
    expect(clean).not.toContain('@everyone');
    expect(clean).not.toContain('@here');
    expect(clean).not.toContain('<@123456789012345678>');
    expect(clean).not.toContain('\u200B');
    expect(clean).not.toContain('\u0007');
    expect(clean).toContain('@[everyone]');
    expect(clean).toContain('@[here]');
    expect(clean).toContain('[user-mention]');
    expect(clean).toContain('[channel-mention]');
    expect(clean).toContain('[role-mention]');
  });

  it('redacts accidental credential leaks inside log text', () => {
    const dirty =
      'Failed auth with Bearer secret_token_1234567890 and DISCORD_BOT_TOKEN=abc1234567890xyz';
    const clean = sanitizeRequiredText(dirty, {
      fieldName: 'description',
      maxLength: DISCORD_EMBED_LIMITS.DESCRIPTION_MAX,
    });

    expect(clean).not.toContain('secret_token_1234567890');
    expect(clean).not.toContain('abc1234567890xyz');
    expect(clean).toContain('[REDACTED]');
  });

  it('truncates text exceeding Discord embed limits', () => {
    const longText = 'A'.repeat(500);
    const clean = sanitizeRequiredText(longText, {
      fieldName: 'title',
      maxLength: DISCORD_EMBED_LIMITS.TITLE_MAX,
      singleLine: true,
    });

    expect(clean.length).toBeLessThanOrEqual(DISCORD_EMBED_LIMITS.TITLE_MAX);
    expect(clean).toContain('[truncated]');
  });

  it('rejects empty or markup-only inputs and oversized raw inputs', () => {
    expect(() =>
      sanitizeRequiredText('   \n\t  ', { fieldName: 'title', maxLength: 100 }),
    ).toThrow(LogValidationError);

    expect(() =>
      sanitizeRequiredText('<script>evil()</script>', { fieldName: 'description', maxLength: 100 }),
    ).toThrow(LogValidationError);

    expect(() =>
      sanitizeRequiredText('x'.repeat(16_001), { fieldName: 'description', maxLength: 4096 }),
    ).toThrow(LogValidationError);
  });

  it('rejects forbidden external channel or attachment fields', () => {
    expect(() =>
      assertNoForbiddenPayloadFields({
        title: 'Test',
        channelId: '999999999999999999',
      }),
    ).toThrow(LogValidationError);

    expect(() =>
      assertNoForbiddenPayloadFields({
        title: 'Test',
        attachments: [{ filename: 'secret.pdf' }],
      }),
    ).toThrow(LogValidationError);

    expect(() =>
      assertNoForbiddenPayloadFields({
        title: 'Test',
        rawEmail: 'From: user@example.com',
      }),
    ).toThrow(LogValidationError);
  });
});

describe('buildLogEmbed', () => {
  it.each(LOG_LEVELS)('builds valid Discord embed for %s level', (level) => {
    const embed = buildLogEmbed({
      level,
      title: 'System Check',
      description: 'Verification passed cleanly.',
      source: 'unit-test',
      status: 'OK',
      timestamp: '2026-12-01T10:00:00.000Z',
    });

    const json = embed.toJSON();
    expect(json.title).toContain('System Check');
    expect(json.description).toBe('Verification passed cleanly.');
    expect(json.timestamp).toBe('2026-12-01T10:00:00.000Z');
    expect(json.fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'Source', value: 'unit-test' }),
        expect.objectContaining({ name: 'Status', value: 'OK' }),
      ]),
    );
    expect(json.footer?.text).toContain('Private Logs');
  });

  it('enforces total embed character limit across description and metadata', () => {
    const metadata: Record<string, string> = {};
    for (let i = 0; i < 6; i += 1) {
      metadata[`Field${i}`] = 'V'.repeat(900);
    }

    const embed = buildLogEmbed({
      level: 'INFO',
      title: 'Large Payload Test',
      description: 'D'.repeat(3500),
      source: 'mail-parser',
      status: 'TRUNCATED',
      metadata,
    });

    const json = embed.toJSON();
    const fieldsSize = (json.fields ?? []).reduce(
      (sum, field) => sum + field.name.length + field.value.length,
      0,
    );
    const totalLength =
      (json.title?.length ?? 0) +
      (json.description?.length ?? 0) +
      fieldsSize +
      (json.footer?.text.length ?? 0);

    expect(totalLength).toBeLessThanOrEqual(DISCORD_EMBED_LIMITS.TOTAL_MAX);
  });
});
