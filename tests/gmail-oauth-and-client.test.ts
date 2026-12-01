import { describe, expect, it, vi } from 'vitest';
import { EnvironmentValidationError, validateGmailEnv } from '../src/config/env.js';
import { GmailApiError, GmailApiLike, GmailClient } from '../src/gmail/client.js';
import {
  GMAIL_READONLY_SCOPES,
  GmailAuthError,
  GmailOAuthClient,
  GmailOAuthFsDeps,
  authorizeGmail,
} from '../src/gmail/oauth.js';

describe('validateGmailEnv', () => {
  it('provides safe bounded defaults when Gmail env vars are omitted', () => {
    expect(validateGmailEnv({})).toEqual({
      credentialsPath: './credentials.json',
      tokenPath: './token.json',
      searchWindowHours: 24,
      maxResults: 10,
    });
  });

  it('rejects out-of-range search window or maxResults', () => {
    expect(() => validateGmailEnv({ GMAIL_SEARCH_WINDOW_HOURS: '0' })).toThrow(
      EnvironmentValidationError,
    );
    expect(() => validateGmailEnv({ GMAIL_SEARCH_WINDOW_HOURS: '500' })).toThrow(
      EnvironmentValidationError,
    );
    expect(() => validateGmailEnv({ GMAIL_MAX_RESULTS: '100' })).toThrow(
      EnvironmentValidationError,
    );
  });
});

describe('authorizeGmail', () => {
  it('enforces least-privilege read-only Gmail scope', () => {
    expect(GMAIL_READONLY_SCOPES).toEqual(['https://www.googleapis.com/auth/gmail.readonly']);
  });

  it('reuses saved token and refreshes access token without interactive flow', async () => {
    const getAccessTokenMock = vi.fn().mockResolvedValue({ token: 'refreshed-access-token' });
    const mockOAuthClient: GmailOAuthClient = {
      credentials: { refresh_token: 'saved-refresh-token' },
      getAccessToken: getAccessTokenMock,
    };

    const fsDeps: GmailOAuthFsDeps = {
      access: vi.fn().mockResolvedValue(undefined),
      readFile: vi.fn().mockResolvedValue(
        JSON.stringify({
          type: 'authorized_user',
          client_id: 'cid',
          client_secret: 'csec',
          refresh_token: 'saved-refresh-token',
        }),
      ),
      writeFile: vi.fn(),
    };
    const localAuthMock = vi.fn();

    const client = await authorizeGmail({
      credentialsPath: './credentials.json',
      tokenPath: './token.json',
      fsDeps,
      fromJson: () => mockOAuthClient,
      localAuthenticate: localAuthMock,
    });

    expect(client).toBe(mockOAuthClient);
    expect(getAccessTokenMock).toHaveBeenCalledTimes(1);
    expect(localAuthMock).not.toHaveBeenCalled();
  });

  it('runs interactive OAuth when token is missing and persists token with 0600 permissions', async () => {
    const writeFileMock = vi.fn().mockResolvedValue(undefined);
    const fsDeps: GmailOAuthFsDeps = {
      access: vi.fn().mockImplementation(async (targetPath: string) => {
        if (targetPath.endsWith('token.json')) {
          throw new Error('ENOENT');
        }
      }),
      readFile: vi.fn().mockResolvedValue(
        JSON.stringify({
          installed: { client_id: 'my-client-id', client_secret: 'my-client-secret' },
        }),
      ),
      writeFile: writeFileMock,
    };

    const mockOAuthClient: GmailOAuthClient = {
      credentials: { refresh_token: 'new-refresh-token' },
      getAccessToken: vi.fn().mockResolvedValue({ token: 'new-access-token' }),
    };

    const localAuthMock = vi.fn().mockResolvedValue(mockOAuthClient);

    const client = await authorizeGmail({
      credentialsPath: './credentials.json',
      tokenPath: './token.json',
      fsDeps,
      localAuthenticate: localAuthMock,
    });

    expect(client).toBe(mockOAuthClient);
    expect(localAuthMock).toHaveBeenCalledWith(
      expect.objectContaining({
        scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
      }),
    );
    expect(writeFileMock).toHaveBeenCalledWith(
      expect.stringContaining('token.json'),
      expect.stringContaining('"refresh_token": "new-refresh-token"'),
      { encoding: 'utf8', mode: 0o600 },
    );
  });

  it('fails clearly when credentials file is missing or interactive auth is disabled', async () => {
    const missingCredsFs: GmailOAuthFsDeps = {
      access: vi.fn().mockRejectedValue(new Error('ENOENT')),
      readFile: vi.fn(),
      writeFile: vi.fn(),
    };

    await expect(
      authorizeGmail({
        credentialsPath: './missing-creds.json',
        tokenPath: './token.json',
        fsDeps: missingCredsFs,
      }),
    ).rejects.toThrow(GmailAuthError);

    const noInteractiveFs: GmailOAuthFsDeps = {
      access: vi.fn().mockImplementation(async (targetPath: string) => {
        if (targetPath.endsWith('token.json')) {
          throw new Error('ENOENT');
        }
      }),
      readFile: vi.fn(),
      writeFile: vi.fn(),
    };

    await expect(
      authorizeGmail({
        credentialsPath: './credentials.json',
        tokenPath: './token.json',
        allowInteractiveAuth: false,
        fsDeps: noInteractiveFs,
      }),
    ).rejects.toThrow(/interactive OAuth is disabled/);
  });
});

describe('GmailClient', () => {
  it('caps maxResults to safe API limits and returns message IDs', async () => {
    const listMock = vi.fn().mockResolvedValue({
      data: { messages: [{ id: 'msg-1' }, { id: 'msg-2' }, { id: null }] },
    });
    const getMock = vi.fn().mockResolvedValue({
      data: { id: 'msg-1', payload: { headers: [] } },
    });

    const api: GmailApiLike = {
      users: { messages: { list: listMock, get: getMock } },
    };
    const client = new GmailClient(api);

    const ids = await client.listMessageIds({ query: 'after:1000', maxResults: 999 });
    expect(ids).toEqual(['msg-1', 'msg-2']);
    expect(listMock).toHaveBeenCalledWith({
      userId: 'me',
      q: 'after:1000',
      maxResults: 50,
    });

    const msg = await client.getMessage('msg-1');
    expect(msg.id).toBe('msg-1');
    expect(getMock).toHaveBeenCalledWith({ userId: 'me', id: 'msg-1', format: 'full' });
  });

  it('classifies Gmail 429 rate-limit errors as retryable GmailApiError', async () => {
    const api: GmailApiLike = {
      users: {
        messages: {
          list: vi.fn().mockRejectedValue({ status: 429, message: 'Rate Limit Exceeded' }),
          get: vi.fn(),
        },
      },
    };
    const client = new GmailClient(api);

    await expect(client.listMessageIds({ query: 'after:1000', maxResults: 10 })).rejects.toThrow(
      GmailApiError,
    );
  });
});
