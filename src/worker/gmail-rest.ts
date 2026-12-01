import { redactSecret } from '../config/env.js';
import {
  BaseGmailClient,
  GmailApiLike,
  GmailListMessagesResponse,
  GmailMessagePayload,
} from '../gmail/client-base.js';
import { GmailAuthError } from '../gmail/oauth-errors.js';

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface RefreshGmailTokenOptions {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly refreshToken: string;
  readonly fetchFn?: FetchLike | undefined;
}

const GMAIL_FETCH_TIMEOUT_MS = 15_000;

function withTimeoutSignal(init: RequestInit): RequestInit {
  if (init.signal || typeof AbortSignal === 'undefined' || typeof AbortSignal.timeout !== 'function') {
    return init;
  }
  return { ...init, signal: AbortSignal.timeout(GMAIL_FETCH_TIMEOUT_MS) };
}

function defaultFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return fetch(input, init);
}

class HttpStatusError extends Error {
  public readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/**
 * Exchanges a Google OAuth2 refresh token for a short-lived Gmail access token
 * using standard Web `fetch` (Workers-compatible, no `fs` or Node SDKs).
 */
export async function refreshGmailAccessToken(
  options: RefreshGmailTokenOptions,
): Promise<string> {
  const clientId = options.clientId.trim();
  const clientSecret = options.clientSecret.trim();
  const refreshToken = options.refreshToken.trim();

  if (!clientId || !clientSecret || !refreshToken) {
    throw new GmailAuthError(
      'Missing GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, or GOOGLE_REFRESH_TOKEN.',
    );
  }

  const fetchFn = options.fetchFn ?? defaultFetch;
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  });

  const response = await fetchFn(
    'https://oauth2.googleapis.com/token',
    withTimeoutSignal({
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    }),
  );

  if (!response.ok) {
    const rawErr = await response.text();
    const redactedErr = rawErr
      .replaceAll(clientSecret, redactSecret(clientSecret))
      .replaceAll(refreshToken, redactSecret(refreshToken));
    throw new GmailAuthError(
      `Failed to refresh Gmail OAuth access token (HTTP ${response.status}): ${redactedErr.slice(0, 200)}`,
    );
  }

  const data = (await response.json()) as { access_token?: unknown };
  if (typeof data.access_token !== 'string' || !data.access_token.trim()) {
    throw new GmailAuthError('Google OAuth token endpoint did not return an access_token.');
  }

  return data.access_token;
}

/**
 * Creates a Workers-compatible GmailClient backed by `fetch` against Gmail REST v1.
 * Strictly omits attachment endpoints so attachments are never downloaded.
 */
export function createWorkerGmailClient(
  accessToken: string,
  fetchFn: FetchLike = defaultFetch,
): BaseGmailClient {
  const token = accessToken.trim();
  if (!token) {
    throw new GmailAuthError('Gmail access token must not be empty.');
  }

  const api: GmailApiLike = {
    users: {
      messages: {
        async list(params) {
          const url = new URL('https://gmail.googleapis.com/gmail/v1/users/me/messages');
          if (params.q) {
            url.searchParams.set('q', params.q);
          }
          if (params.maxResults !== undefined) {
            url.searchParams.set('maxResults', String(params.maxResults));
          }
          for (const label of params.labelIds ?? []) {
            url.searchParams.append('labelIds', label);
          }

          const res = await fetchFn(
            url.toString(),
            withTimeoutSignal({
              method: 'GET',
              headers: { Authorization: `Bearer ${token}` },
            }),
          );
          if (!res.ok) {
            throw new HttpStatusError(`Gmail list error: ${res.statusText}`, res.status);
          }
          const data = (await res.json()) as GmailListMessagesResponse;
          return { data };
        },

        async get(params) {
          const url = new URL(
            `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(params.id)}`,
          );
          url.searchParams.set('format', params.format);

          const res = await fetchFn(
            url.toString(),
            withTimeoutSignal({
              method: 'GET',
              headers: { Authorization: `Bearer ${token}` },
            }),
          );
          if (!res.ok) {
            throw new HttpStatusError(`Gmail get error: ${res.statusText}`, res.status);
          }
          const data = (await res.json()) as GmailMessagePayload;
          return { data };
        },
      },
    },
  };

  return new BaseGmailClient(api);
}
