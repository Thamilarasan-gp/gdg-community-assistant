import { describe, expect, it } from 'vitest';
import { EnvironmentValidationError, redactSecret, validateEnv } from '../src/config/env.js';

const VALID_TOKEN = 'fake_discord_bot_token_for_unit_tests_only_123456';
const VALID_LOGS_ID = '111111111111111111';
const VALID_GUILD_ID = '222222222222222222';
const VALID_ANNOUNCEMENTS_ID = '333333333333333333';

describe('validateEnv', () => {
  it('accepts valid environment configuration', () => {
    const config = validateEnv({
      DISCORD_BOT_TOKEN: VALID_TOKEN,
      DISCORD_LOGS_CHANNEL_ID: VALID_LOGS_ID,
      DISCORD_GUILD_ID: VALID_GUILD_ID,
      DISCORD_ANNOUNCEMENTS_CHANNEL_ID: VALID_ANNOUNCEMENTS_ID,
      NODE_ENV: 'production',
    });

    expect(config).toEqual({
      discordBotToken: VALID_TOKEN,
      discordLogsChannelId: VALID_LOGS_ID,
      discordGuildId: VALID_GUILD_ID,
      discordAnnouncementsChannelId: VALID_ANNOUNCEMENTS_ID,
      nodeEnv: 'production',
    });
  });

  it('defaults NODE_ENV to development when omitted', () => {
    const config = validateEnv({
      DISCORD_BOT_TOKEN: VALID_TOKEN,
      DISCORD_LOGS_CHANNEL_ID: VALID_LOGS_ID,
    });

    expect(config.nodeEnv).toBe('development');
    expect(config.discordGuildId).toBeUndefined();
  });

  it('rejects missing or placeholder bot tokens', () => {
    expect(() =>
      validateEnv({
        DISCORD_LOGS_CHANNEL_ID: VALID_LOGS_ID,
      }),
    ).toThrow(EnvironmentValidationError);

    expect(() =>
      validateEnv({
        DISCORD_BOT_TOKEN: 'your_discord_bot_token_here',
        DISCORD_LOGS_CHANNEL_ID: VALID_LOGS_ID,
      }),
    ).toThrow(EnvironmentValidationError);

    expect(() =>
      validateEnv({
        DISCORD_BOT_TOKEN: 'invalid token with spaces',
        DISCORD_LOGS_CHANNEL_ID: VALID_LOGS_ID,
      }),
    ).toThrow(EnvironmentValidationError);
  });

  it('rejects missing or non-snowflake DISCORD_LOGS_CHANNEL_ID', () => {
    expect(() =>
      validateEnv({
        DISCORD_BOT_TOKEN: VALID_TOKEN,
      }),
    ).toThrow(EnvironmentValidationError);

    expect(() =>
      validateEnv({
        DISCORD_BOT_TOKEN: VALID_TOKEN,
        DISCORD_LOGS_CHANNEL_ID: 'not-a-snowflake',
      }),
    ).toThrow(EnvironmentValidationError);
  });

  it('rejects matching DISCORD_LOGS_CHANNEL_ID and DISCORD_ANNOUNCEMENTS_CHANNEL_ID', () => {
    expect(() =>
      validateEnv({
        DISCORD_BOT_TOKEN: VALID_TOKEN,
        DISCORD_LOGS_CHANNEL_ID: VALID_LOGS_ID,
        DISCORD_ANNOUNCEMENTS_CHANNEL_ID: VALID_LOGS_ID,
      }),
    ).toThrow(/DISCORD_ANNOUNCEMENTS_CHANNEL_ID/);
  });

  it('rejects invalid NODE_ENV values', () => {
    expect(() =>
      validateEnv({
        DISCORD_BOT_TOKEN: VALID_TOKEN,
        DISCORD_LOGS_CHANNEL_ID: VALID_LOGS_ID,
        NODE_ENV: 'staging',
      }),
    ).toThrow(EnvironmentValidationError);
  });
});

describe('redactSecret', () => {
  it('never exposes full tokens', () => {
    expect(redactSecret('short')).toBe('[REDACTED]');
    const masked = redactSecret(VALID_TOKEN);
    expect(masked).toContain('[REDACTED]');
    expect(masked).not.toContain(VALID_TOKEN);
  });
});
