# GDG Community Assistant

A private, security-hardened GDG on Campus community automation pipeline built with TypeScript, Gmail API, Gemini AI, Discord REST/Gateway, Cloudflare Workers, and Cloudflare KV.

## Production Workflow

```text
Cloudflare Cron Trigger (*/10 * * * *)
    ↓
Gmail API (read-only, bounded search window, no attachments)
    ↓
Email Filtering & MIME Text Extraction
    ↓
Cloudflare KV Deduplication (PROCESSED_EMAILS)
    ↓
Gemini AI Classification + Strict Event Schema Validation
    ↓
Private Channel Authorization (ChannelGuard)
    ↓
Discord Bot REST API -> Private #bot-logs
```

## Architecture

```text
src/
├── ai/                     # Gemini client, prompt isolation, classifier, schema validation
├── cli/                    # Local Gmail OAuth setup (gmail-auth.ts) & flow tester (test-flow.ts)
├── config/                 # Environment variable validation & secret redaction
├── discord/                # Discord Gateway client, embeds, and sender
├── gmail/                  # Gmail OAuth2, API client, MIME parser, relevance filters
├── security/               # Single-channel ChannelGuard & untrusted content sanitizer
├── services/               # CommunityLogger service
├── types/                  # Structured log interfaces
├── utils/                  # UTC ISO-8601 timestamp helpers
├── worker/                 # Cloudflare Workers REST adapters (Gmail, Gemini, Discord) & KV store
├── index.ts                # Local Node.js entrypoint
└── worker.ts               # Cloudflare Worker scheduled() entrypoint
```

## Security Controls

1. **Strict Single-Channel Authorization**: Only `DISCORD_LOGS_CHANNEL_ID` is permitted (`ChannelGuard`). Any other channel ID, malformed ID, DM channel, or `#announcements` (`GuildAnnouncement`) channel is rejected.
2. **Private Channel Enforcement**: Runtime checks (both Gateway and Discord REST) reject channels accessible to `@everyone` (`ViewChannel` / `SendMessages`), reject execution if the bot holds `Administrator`, and fail closed if guild permissions cannot be verified.
3. **No Attachment or Email Forwarding**: Gmail MIME parsing skips all attachments (`filename`, `attachmentId`, binary MIME types), and `LogEntry` / `ChannelGuard` reject `channelId`, `attachments`, `files`, or `rawEmail`.
4. **Prompt Injection & PII Protection**: Untrusted email text is isolated inside `<UNTRUSTED_EMAIL_DATA>` boundaries, spoofed delimiter tags are escaped, extracted `registrationUrl` values are grounded verbatim against the source email, and personal emails/phone numbers are scrubbed.
5. **Least-Privilege Scopes**: Gmail uses `https://www.googleapis.com/auth/gmail.readonly` only; Discord Gateway uses `GatewayIntentBits.Guilds` only; Cloudflare Worker uses stateless Discord REST v10 with `allowed_mentions: { parse: [] }`.

## Duplicate Prevention & Delivery Uncertainty (Cloudflare KV + Discord)

`ProcessedEmailStore` (`PROCESSED_EMAILS`) uses a 3-state idempotency model (`DISPATCHING` → `COMPLETED`, or `FAILED` on pre-send errors):

- Before calling Discord REST, a short-lived `DISPATCHING` lock (`1h` TTL) is written to KV.
- If Gemini or Discord fails **before** delivery, the email is marked `FAILED` so the next 10-minute cron retries it.
- After Discord delivery succeeds, `COMPLETED` (`30d` TTL) is written with exponential-backoff retries. If KV still fails after retries, the `DISPATCHING` lock remains in place to suppress immediate duplicates and a structured `discord_sent_kv_mark_failed` error is logged.
- **Unavoidable Distributed Uncertainty**: Discord REST and Cloudflare KV do not support cross-system atomic transactions, and Cloudflare KV is eventually consistent (~60s globally). Consequently, an immediate Worker crash between Discord `POST /messages` and KV write, overlapping manual/cron triggers during KV propagation, or a KV outage exceeding the 1-hour lock window carries a residual risk of duplicate notification.

## Local Setup & Testing

### 1. Install Dependencies

```bash
npm install
```

### 2. Configure Local Environment (`.env`)

Copy `.env.example` to `.env` (never commit `.env`):

- `DISCORD_BOT_TOKEN`: Discord bot token (without `Administrator` permission)
- `DISCORD_LOGS_CHANNEL_ID`: Private `#bot-logs` channel Snowflake ID
- `GEMINI_API_KEY`: Gemini API key
- `GEMINI_MODEL`: Optional (defaults to `gemini-3.8-flash` with automatic Flash fallback)
- `GMAIL_CREDENTIALS_PATH`: Path to OAuth Desktop client file (defaults to `./credentials.json`)
- `GMAIL_TOKEN_PATH`: Path to saved OAuth token file (defaults to `./token.json`)
- `GMAIL_SEARCH_WINDOW_HOURS`: Initial bounded search window in hours (default `24`, range `1..168`)
- `GMAIL_MAX_RESULTS`: Max messages per fetch (default `10`, range `1..50`)

### 3. Authorize Gmail & Test Local Flow

```bash
# Build TypeScript
npm run build

# Complete one-time read-only Gmail OAuth in your browser (creates token.json)
npm run gmail:auth

# Run live Gmail -> Filter -> Gemini -> Discord #bot-logs test
npm run test:flow
```

### 4. Run Automated Checks

```bash
npm run typecheck
npm test
npm run cf:dry-run
```

## Cloudflare Workers Deployment

### 1. Configure `wrangler.jsonc` & Local Worker Secrets

- Ensure `kv_namespaces[0].id` in `wrangler.jsonc` matches your `PROCESSED_EMAILS` KV namespace ID and `vars.DISCORD_LOGS_CHANNEL_ID` is set.
- Regenerate binding types after any `wrangler.jsonc` change:

```bash
npm run cf:types
```

- For local `workerd` testing (`npm run cf:dev`), copy `.dev.vars.example` to `.dev.vars` and populate `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` (from `token.json`), `GEMINI_API_KEY`, and `DISCORD_BOT_TOKEN`:

```bash
npm run cf:dev
# In another terminal:
curl "http://localhost:8787/__scheduled?cron=*/10+*+*+*+*"
```

### 2. Authenticate Wrangler & Upload Production Secrets

```bash
npx wrangler login
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put GOOGLE_REFRESH_TOKEN
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put DISCORD_BOT_TOKEN
```

### 3. Deploy

```bash
npx wrangler deploy
```
