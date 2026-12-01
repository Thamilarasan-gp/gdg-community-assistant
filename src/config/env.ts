import dotenv from 'dotenv';

const SNOWFLAKE_REGEX = /^\d{17,20}$/;

const PLACEHOLDER_TOKENS = new Set([
  'your_discord_bot_token_here',
  'your_token_here',
  'changeme',
  'replace_me',
]);

export type NodeEnvironment = 'development' | 'production' | 'test';

export interface AppConfig {
  readonly discordBotToken: string;
  readonly discordLogsChannelId: string;
  readonly discordGuildId?: string | undefined;
  readonly discordAnnouncementsChannelId?: string | undefined;
  readonly nodeEnv: NodeEnvironment;
}

export interface GmailEnvConfig {
  readonly credentialsPath: string;
  readonly tokenPath: string;
  readonly searchWindowHours: number;
  readonly maxResults: number;
}

export interface GeminiEnvConfig {
  readonly apiKey: string;
  readonly model: string;
  readonly timeoutMs: number;
}

export class EnvironmentValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EnvironmentValidationError';
  }
}

/**
 * Redacts sensitive credential values for safe diagnostics.
 */
export function redactSecret(secret: string): string {
  if (!secret || secret.length <= 8) {
    return '[REDACTED]';
  }
  return `${secret.slice(0, 4)}...[REDACTED]`;
}

function validateSnowflake(name: string, rawValue: string | undefined): string {
  const value = rawValue?.trim() ?? '';
  if (!value) {
    throw new EnvironmentValidationError(`Missing required environment variable: ${name}`);
  }
  if (!SNOWFLAKE_REGEX.test(value)) {
    throw new EnvironmentValidationError(
      `Invalid ${name}: expected a Discord Snowflake ID (17-20 digits).`,
    );
  }
  return value;
}

function validateOptionalSnowflake(
  name: string,
  rawValue: string | undefined,
): string | undefined {
  const value = rawValue?.trim();
  if (!value) {
    return undefined;
  }
  if (!SNOWFLAKE_REGEX.test(value)) {
    throw new EnvironmentValidationError(
      `Invalid ${name}: expected a Discord Snowflake ID (17-20 digits).`,
    );
  }
  return value;
}

function validateBotToken(rawValue: string | undefined): string {
  const token = rawValue?.trim() ?? '';
  if (!token) {
    throw new EnvironmentValidationError(
      'Missing required environment variable: DISCORD_BOT_TOKEN',
    );
  }
  if (PLACEHOLDER_TOKENS.has(token.toLowerCase()) || /\s/.test(token) || token.length < 24) {
    throw new EnvironmentValidationError(
      'Invalid DISCORD_BOT_TOKEN: provide a valid Discord bot token without whitespace or placeholder values.',
    );
  }
  return token;
}

function validateNodeEnv(rawValue: string | undefined): NodeEnvironment {
  const value = (rawValue?.trim() || 'development').toLowerCase();
  if (value === 'development' || value === 'production' || value === 'test') {
    return value;
  }
  throw new EnvironmentValidationError(
    `Invalid NODE_ENV "${value}": expected development, production, or test.`,
  );
}

/**
 * Validates environment variables from a provided record (defaults to process.env).
 */
export function validateEnv(env: Record<string, string | undefined> = process.env): AppConfig {
  const discordBotToken = validateBotToken(env['DISCORD_BOT_TOKEN']);
  const discordLogsChannelId = validateSnowflake(
    'DISCORD_LOGS_CHANNEL_ID',
    env['DISCORD_LOGS_CHANNEL_ID'],
  );
  const discordGuildId = validateOptionalSnowflake('DISCORD_GUILD_ID', env['DISCORD_GUILD_ID']);
  const discordAnnouncementsChannelId = validateOptionalSnowflake(
    'DISCORD_ANNOUNCEMENTS_CHANNEL_ID',
    env['DISCORD_ANNOUNCEMENTS_CHANNEL_ID'],
  );
  const nodeEnv = validateNodeEnv(env['NODE_ENV']);

  if (
    discordAnnouncementsChannelId !== undefined &&
    discordAnnouncementsChannelId === discordLogsChannelId
  ) {
    throw new EnvironmentValidationError(
      'Security violation: DISCORD_LOGS_CHANNEL_ID must not match DISCORD_ANNOUNCEMENTS_CHANNEL_ID.',
    );
  }

  return Object.freeze({
    discordBotToken,
    discordLogsChannelId,
    discordGuildId,
    discordAnnouncementsChannelId,
    nodeEnv,
  });
}

/**
 * Loads `.env` (if present) and returns validated immutable configuration.
 */
export function loadEnv(options?: { dotenvPath?: string }): AppConfig {
  dotenv.config(options?.dotenvPath ? { path: options.dotenvPath } : undefined);
  return validateEnv(process.env);
}

function validateBoundedInt(
  name: string,
  rawValue: string | undefined,
  defaultValue: number,
  min: number,
  max: number,
): number {
  const trimmed = rawValue?.trim();
  if (!trimmed) {
    return defaultValue;
  }
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new EnvironmentValidationError(
      `Invalid ${name}: expected an integer between ${min} and ${max}.`,
    );
  }
  return parsed;
}

function validateFilePath(name: string, rawValue: string | undefined, defaultValue: string): string {
  const value = rawValue?.trim() || defaultValue;
  if (!value || value.includes('\0')) {
    throw new EnvironmentValidationError(`Invalid ${name}: expected a valid file path.`);
  }
  return value;
}

/**
 * Validates Gmail integration configuration with safe bounded defaults
 * (24-hour initial search window, max 10 messages per fetch).
 */
export function validateGmailEnv(
  env: Record<string, string | undefined> = process.env,
): GmailEnvConfig {
  return Object.freeze({
    credentialsPath: validateFilePath(
      'GMAIL_CREDENTIALS_PATH',
      env['GMAIL_CREDENTIALS_PATH'],
      './credentials.json',
    ),
    tokenPath: validateFilePath('GMAIL_TOKEN_PATH', env['GMAIL_TOKEN_PATH'], './token.json'),
    searchWindowHours: validateBoundedInt(
      'GMAIL_SEARCH_WINDOW_HOURS',
      env['GMAIL_SEARCH_WINDOW_HOURS'],
      24,
      1,
      168,
    ),
    maxResults: validateBoundedInt('GMAIL_MAX_RESULTS', env['GMAIL_MAX_RESULTS'], 10, 1, 50),
  });
}

/**
 * Loads `.env` (if present) and returns validated Gmail configuration.
 */
export function loadGmailEnv(options?: { dotenvPath?: string }): GmailEnvConfig {
  dotenv.config(options?.dotenvPath ? { path: options.dotenvPath } : undefined);
  return validateGmailEnv(process.env);
}

const GEMINI_PLACEHOLDER_KEYS = new Set([
  'your_gemini_api_key_here',
  'your_api_key_here',
  'changeme',
  'replace_me',
]);

/**
 * Validates Gemini AI configuration from a provided record (defaults to process.env).
 */
export function validateGeminiEnv(
  env: Record<string, string | undefined> = process.env,
): GeminiEnvConfig {
  const apiKey = env['GEMINI_API_KEY']?.trim() ?? '';
  if (!apiKey) {
    throw new EnvironmentValidationError('Missing required environment variable: GEMINI_API_KEY');
  }
  if (
    GEMINI_PLACEHOLDER_KEYS.has(apiKey.toLowerCase()) ||
    /\s/.test(apiKey) ||
    apiKey.length < 16
  ) {
    throw new EnvironmentValidationError(
      'Invalid GEMINI_API_KEY: provide a valid Gemini API key without whitespace or placeholder values.',
    );
  }

  const model = env['GEMINI_MODEL']?.trim() || 'gemini-3.8-flash';
  const timeoutMs = validateBoundedInt(
    'GEMINI_TIMEOUT_MS',
    env['GEMINI_TIMEOUT_MS'],
    15_000,
    1_000,
    120_000,
  );

  return Object.freeze({
    apiKey,
    model,
    timeoutMs,
  });
}

/**
 * Loads `.env` (if present) and returns validated Gemini configuration.
 */
export function loadGeminiEnv(options?: { dotenvPath?: string }): GeminiEnvConfig {
  dotenv.config(options?.dotenvPath ? { path: options.dotenvPath } : undefined);
  return validateGeminiEnv(process.env);
}
