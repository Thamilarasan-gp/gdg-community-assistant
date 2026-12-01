import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { google } from 'googleapis';
import { GmailAuthError } from './oauth-errors.js';

export { GmailAuthError };

/**
 * Structural OAuth2 client interface compatible with `googleapis` OAuth2Client
 * and test doubles.
 */
export interface GmailOAuthClient {
  readonly credentials: {
    readonly refresh_token?: string | null | undefined;
    readonly access_token?: string | null | undefined;
  };
  getAccessToken(): Promise<{ token?: string | null | undefined }>;
}

/**
 * Least-privilege Gmail scope: read-only access only.
 * Never request gmail.modify, gmail.send, or full mail.google.com access.
 */
export const GMAIL_READONLY_SCOPES = ['https://www.googleapis.com/auth/gmail.readonly'] as const;

const OAUTH_LOOPBACK_TIMEOUT_MS = 180_000;

interface InstalledOrWebClientFile {
  readonly installed?: {
    readonly client_id?: string;
    readonly client_secret?: string;
    readonly redirect_uris?: readonly string[];
  };
  readonly web?: {
    readonly client_id?: string;
    readonly client_secret?: string;
    readonly redirect_uris?: readonly string[];
  };
}

export interface GmailOAuthFsDeps {
  readFile(filePath: string, encoding: 'utf8'): Promise<string>;
  writeFile(
    filePath: string,
    data: string,
    options: { encoding: 'utf8'; mode?: number },
  ): Promise<void>;
  access(filePath: string): Promise<void>;
}

export interface GmailOAuthOptions {
  readonly credentialsPath: string;
  readonly tokenPath: string;
  readonly allowInteractiveAuth?: boolean | undefined;
  readonly fsDeps?: GmailOAuthFsDeps | undefined;
  readonly localAuthenticate?: ((options: {
    scopes: string[];
    keyfilePath: string;
  }) => Promise<GmailOAuthClient>) | undefined;
  readonly fromJson?: ((json: Record<string, unknown>) => GmailOAuthClient) | undefined;
}

const defaultFsDeps: GmailOAuthFsDeps = {
  readFile: (filePath, encoding) => fs.readFile(filePath, encoding),
  writeFile: (filePath, data, options) => fs.writeFile(filePath, data, options),
  access: (filePath) => fs.access(filePath),
};

async function fileExists(fsDeps: GmailOAuthFsDeps, filePath: string): Promise<boolean> {
  try {
    await fsDeps.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function openUrlInBrowser(url: string): void {
  if (process.platform === 'win32') {
    const child = execFile('rundll32.exe', ['url.dll,FileProtocolHandler', url], () => {});
    child.unref();
    return;
  }
  const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open';
  const child = execFile(cmd, [url], () => {});
  child.unref();
}

/**
 * Runs a transparent loopback OAuth2 authorization flow using `google.auth.OAuth2`
 * and `node:http` (with CSRF `state`, `prompt: 'consent'`, and explicit terminal URL).
 */
async function runLoopbackOAuth(options: {
  readonly scopes: readonly string[];
  readonly keyfilePath: string;
  readonly fsDeps: GmailOAuthFsDeps;
}): Promise<GmailOAuthClient> {
  const rawCredentials = await options.fsDeps.readFile(options.keyfilePath, 'utf8');
  const parsed = JSON.parse(rawCredentials) as InstalledOrWebClientFile;
  const key = parsed.installed ?? parsed.web;
  const isInstalledClient = Boolean(parsed.installed);

  if (!key?.client_id || !key?.client_secret) {
    throw new GmailAuthError(
      'Gmail OAuth credentials file is missing "installed" or "web" client metadata.',
    );
  }

  let configuredRedirect: URL | undefined;
  if (key.redirect_uris && key.redirect_uris.length > 0) {
    try {
      configuredRedirect = new URL(key.redirect_uris[0] ?? 'http://localhost');
    } catch {
      configuredRedirect = undefined;
    }
  }

  const callbackPathname = isInstalledClient
    ? '/oauth2callback'
    : configuredRedirect?.pathname || '/oauth2callback';
  const listenPort = isInstalledClient
    ? 0
    : configuredRedirect?.port
      ? Number(configuredRedirect.port)
      : 3000;

  const expectedState = crypto.randomBytes(16).toString('hex');

  return new Promise<GmailOAuthClient>((resolve, reject) => {
    let settled = false;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;

    const finish = (fn: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
      }
      server.close();
      fn();
    };

    const server = http.createServer(async (req, res) => {
      try {
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (reqUrl.pathname !== callbackPathname) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Not found');
          return;
        }

        const errorParam = reqUrl.searchParams.get('error');
        if (errorParam) {
          res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Authorization rejected. You may close this tab.');
          finish(() => reject(new GmailAuthError(`Google OAuth rejected: ${errorParam}`)));
          return;
        }

        const stateParam = reqUrl.searchParams.get('state') ?? '';
        const stateBuf = Buffer.from(stateParam, 'utf8');
        const expectedBuf = Buffer.from(expectedState, 'utf8');
        if (
          stateBuf.length !== expectedBuf.length ||
          !crypto.timingSafeEqual(stateBuf, expectedBuf)
        ) {
          res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Invalid OAuth state parameter.');
          finish(() => reject(new GmailAuthError('OAuth state mismatch on loopback callback.')));
          return;
        }

        const code = reqUrl.searchParams.get('code');
        if (!code) {
          res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Missing authorization code.');
          finish(() => reject(new GmailAuthError('Missing authorization code in OAuth callback.')));
          return;
        }

        const address = server.address();
        const port = typeof address === 'object' && address ? address.port : listenPort;
        const redirectHost = isInstalledClient
          ? '127.0.0.1'
          : configuredRedirect?.hostname || 'localhost';
        const redirectUri = `http://${redirectHost}:${port}${callbackPathname}`;

        const oauth2Client = new google.auth.OAuth2(
          key.client_id,
          key.client_secret,
          redirectUri,
        );
        const { tokens } = await oauth2Client.getToken({ code, redirect_uri: redirectUri });
        oauth2Client.setCredentials(tokens);

        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          '<html><body><h2>Gmail authorization succeeded.</h2><p>You can close this tab and return to your terminal.</p></body></html>',
        );

        finish(() => resolve(oauth2Client as unknown as GmailOAuthClient));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('OAuth token exchange failed. Check terminal output.');
        finish(() =>
          reject(
            err instanceof GmailAuthError
              ? err
              : new GmailAuthError(
                  `OAuth callback error: ${err instanceof Error ? err.message : 'Unknown error'}`,
                ),
          ),
        );
      }
    });

    server.on('error', (err) => {
      finish(() =>
        reject(new GmailAuthError(`Failed to start local OAuth server: ${err.message}`)),
      );
    });

    const bindHost = isInstalledClient ? '127.0.0.1' : 'localhost';
    server.listen(listenPort, bindHost, () => {
      const address = server.address();
      if (!address || typeof address !== 'object') {
        finish(() => reject(new GmailAuthError('Failed to resolve loopback OAuth port.')));
        return;
      }

      const redirectHost = isInstalledClient
        ? '127.0.0.1'
        : configuredRedirect?.hostname || 'localhost';
      const redirectUri = `http://${redirectHost}:${address.port}${callbackPathname}`;

      const oauth2Client = new google.auth.OAuth2(key.client_id, key.client_secret, redirectUri);
      const authorizeUrl = oauth2Client.generateAuthUrl({
        access_type: 'offline',
        prompt: 'consent',
        scope: [...options.scopes],
        state: expectedState,
      });

      console.info(`\nOpen this URL in your browser to authorize Gmail (read-only):\n${authorizeUrl}\n`);
      openUrlInBrowser(authorizeUrl);
    });

    timeoutId = setTimeout(() => {
      finish(() =>
        reject(new GmailAuthError('Timed out waiting for Gmail OAuth browser consent.')),
      );
    }, OAUTH_LOOPBACK_TIMEOUT_MS);
  });
}

async function loadSavedClient(
  tokenPath: string,
  fsDeps: GmailOAuthFsDeps,
  fromJson: (json: Record<string, unknown>) => GmailOAuthClient,
): Promise<GmailOAuthClient | null> {
  if (!(await fileExists(fsDeps, tokenPath))) {
    return null;
  }

  let parsed: unknown;
  try {
    const raw = await fsDeps.readFile(tokenPath, 'utf8');
    parsed = JSON.parse(raw);
  } catch {
    throw new GmailAuthError(`Saved Gmail token file at "${tokenPath}" is unreadable or invalid JSON.`);
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new GmailAuthError(`Saved Gmail token file at "${tokenPath}" must contain a JSON object.`);
  }

  const client = fromJson(parsed as Record<string, unknown>);
  if (client.credentials.refresh_token) {
    try {
      await client.getAccessToken();
    } catch {
      return null;
    }
  }
  return client;
}

async function saveAuthorizedCredentials(
  client: GmailOAuthClient,
  credentialsPath: string,
  tokenPath: string,
  fsDeps: GmailOAuthFsDeps,
): Promise<void> {
  const refreshToken = client.credentials.refresh_token;
  if (!refreshToken) {
    throw new GmailAuthError(
      'Google OAuth did not return a refresh_token. Revoke previous app access in your Google Account security settings and retry.',
    );
  }

  const rawCredentials = await fsDeps.readFile(credentialsPath, 'utf8');
  const parsed = JSON.parse(rawCredentials) as InstalledOrWebClientFile;
  const key = parsed.installed ?? parsed.web;
  if (!key?.client_id || !key?.client_secret) {
    throw new GmailAuthError(
      'Gmail OAuth credentials file is missing "installed" or "web" client metadata.',
    );
  }

  const payload = JSON.stringify(
    {
      type: 'authorized_user',
      client_id: key.client_id,
      client_secret: key.client_secret,
      refresh_token: refreshToken,
    },
    null,
    2,
  );

  await fsDeps.writeFile(tokenPath, payload, { encoding: 'utf8', mode: 0o600 });
}

/**
 * Authenticates with Gmail using OAuth2 and the read-only `gmail.readonly` scope.
 * Loads cached tokens when available, refreshes expired access tokens, and never
 * logs or exposes client secrets or refresh tokens in errors.
 */
export async function authorizeGmail(options: GmailOAuthOptions): Promise<GmailOAuthClient> {
  const credentialsPath = path.resolve(options.credentialsPath);
  const tokenPath = path.resolve(options.tokenPath);
  const fsDeps = options.fsDeps ?? defaultFsDeps;
  const fromJson =
    options.fromJson ??
    ((json: Record<string, unknown>) => {
      if (
        typeof json['client_id'] === 'string' &&
        typeof json['client_secret'] === 'string' &&
        typeof json['refresh_token'] === 'string'
      ) {
        const oauth2 = new google.auth.OAuth2(json['client_id'], json['client_secret']);
        oauth2.setCredentials({ refresh_token: json['refresh_token'] });
        return oauth2 as unknown as GmailOAuthClient;
      }
      return google.auth.fromJSON(json) as unknown as GmailOAuthClient;
    });
  const localAuthenticate =
    options.localAuthenticate ??
    ((authOpts: { scopes: string[]; keyfilePath: string }) =>
      runLoopbackOAuth({
        scopes: authOpts.scopes,
        keyfilePath: authOpts.keyfilePath,
        fsDeps,
      }));

  const savedClient = await loadSavedClient(tokenPath, fsDeps, fromJson);
  if (savedClient) {
    return savedClient;
  }

  if (!(await fileExists(fsDeps, credentialsPath))) {
    throw new GmailAuthError(
      `Gmail OAuth credentials file not found at "${credentialsPath}". Configure GMAIL_CREDENTIALS_PATH in .env.`,
    );
  }

  if (options.allowInteractiveAuth === false) {
    throw new GmailAuthError(
      `No valid Gmail token found at "${tokenPath}" and interactive OAuth is disabled.`,
    );
  }

  try {
    const client = await localAuthenticate({
      scopes: [...GMAIL_READONLY_SCOPES],
      keyfilePath: credentialsPath,
    });

    await saveAuthorizedCredentials(client, credentialsPath, tokenPath, fsDeps);
    return client;
  } catch (error) {
    if (error instanceof GmailAuthError) {
      throw error;
    }
    const reason = error instanceof Error ? error.message : 'Unknown OAuth failure';
    throw new GmailAuthError(`Failed to authenticate with Gmail OAuth2: ${reason}`);
  }
}
