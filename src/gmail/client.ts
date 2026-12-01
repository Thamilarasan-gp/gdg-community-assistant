import { type gmail_v1, google } from 'googleapis';
import { BaseGmailClient, GmailApiLike } from './client-base.js';
import { GmailOAuthClient } from './oauth.js';

export * from './client-base.js';

/**
 * Node.js-compatible GmailClient accepting either a `GmailOAuthClient` (via `googleapis`)
 * or a structural `GmailApiLike`.
 */
export class GmailClient extends BaseGmailClient {
  constructor(authOrApi: GmailOAuthClient | GmailApiLike) {
    if ('users' in authOrApi) {
      super(authOrApi);
    } else {
      super(
        google.gmail({
          version: 'v1',
          auth: authOrApi as unknown as Exclude<gmail_v1.Options['auth'], undefined>,
        }) as unknown as GmailApiLike,
      );
    }
  }
}
