export const GMAIL_API_LIMITS = {
  MIN_RESULTS: 1,
  MAX_RESULTS: 50,
} as const;

export class GmailApiError extends Error {
  public readonly statusCode?: number | undefined;
  public readonly retryable: boolean;

  constructor(message: string, options?: { statusCode?: number | undefined; retryable?: boolean }) {
    super(message);
    this.name = 'GmailApiError';
    this.statusCode = options?.statusCode;
    this.retryable = options?.retryable ?? false;
  }
}

export interface GmailMessageHeader {
  readonly name?: string | null | undefined;
  readonly value?: string | null | undefined;
}

export interface GmailMessagePart {
  readonly partId?: string | null | undefined;
  readonly mimeType?: string | null | undefined;
  readonly filename?: string | null | undefined;
  readonly headers?: readonly GmailMessageHeader[] | undefined;
  readonly body?: {
    readonly attachmentId?: string | null | undefined;
    readonly size?: number | null | undefined;
    readonly data?: string | null | undefined;
  } | undefined;
  readonly parts?: readonly GmailMessagePart[] | undefined;
}

export interface GmailMessagePayload {
  readonly id?: string | null | undefined;
  readonly threadId?: string | null | undefined;
  readonly internalDate?: string | null | undefined;
  readonly labelIds?: readonly string[] | undefined;
  readonly payload?: GmailMessagePart | undefined;
}

export interface GmailListMessagesResponse {
  readonly messages?: ReadonlyArray<{ readonly id?: string | null | undefined }> | undefined;
}

/**
 * Minimal structural interface over Gmail v1 messages API.
 * Intentionally omits `users.messages.attachments` so attachments are never fetched.
 */
export interface GmailApiLike {
  readonly users: {
    readonly messages: {
      list(params: {
        userId: string;
        q?: string;
        maxResults?: number;
        labelIds?: string[];
      }): Promise<{ data: GmailListMessagesResponse }>;
      get(params: {
        userId: string;
        id: string;
        format: 'full' | 'metadata';
      }): Promise<{ data: GmailMessagePayload }>;
    };
  };
}

export interface ListMessagesOptions {
  readonly query: string;
  readonly maxResults: number;
  readonly labelIds?: readonly string[] | undefined;
}

function extractStatusCode(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') {
    return undefined;
  }
  const candidate = error as { status?: unknown; code?: unknown; response?: { status?: unknown } };
  if (typeof candidate.status === 'number') {
    return candidate.status;
  }
  if (typeof candidate.code === 'number') {
    return candidate.code;
  }
  if (typeof candidate.response?.status === 'number') {
    return candidate.response.status;
  }
  return undefined;
}

function toSafeGmailApiError(action: string, error: unknown): GmailApiError {
  const statusCode = extractStatusCode(error);
  const retryable =
    statusCode === 429 || (statusCode !== undefined && statusCode >= 500 && statusCode < 600);
  const baseMessage = error instanceof Error ? error.message : 'Unknown Gmail API error';
  const statusPart = statusCode !== undefined ? ` (HTTP ${statusCode})` : '';

  return new GmailApiError(`Gmail API ${action} failed${statusPart}: ${baseMessage}`, {
    statusCode,
    retryable,
  });
}

/**
 * Pure TypeScript read-only Gmail API wrapper (zero `googleapis` runtime dependency;
 * safe for Cloudflare Workers when paired with a `fetch`-backed `GmailApiLike`).
 */
export class BaseGmailClient {
  protected readonly api: GmailApiLike;

  constructor(api: GmailApiLike) {
    this.api = api;
  }

  /**
   * Lists message IDs matching the bounded query and maxResults cap (1..50).
   */
  public async listMessageIds(options: ListMessagesOptions): Promise<string[]> {
    const query = options.query.trim();
    if (!query) {
      throw new GmailApiError('Gmail search query must not be empty.');
    }

    const boundedMax = Math.min(
      Math.max(Math.trunc(options.maxResults), GMAIL_API_LIMITS.MIN_RESULTS),
      GMAIL_API_LIMITS.MAX_RESULTS,
    );

    try {
      const response = await this.api.users.messages.list({
        userId: 'me',
        q: query,
        maxResults: boundedMax,
        ...(options.labelIds ? { labelIds: [...options.labelIds] } : {}),
      });

      const messages = response.data.messages ?? [];
      return messages
        .map((item) => item.id?.trim())
        .filter((id): id is string => Boolean(id));
    } catch (error) {
      throw toSafeGmailApiError('messages.list', error);
    }
  }

  /**
   * Retrieves a single Gmail message payload (headers and MIME parts) without
   * fetching any attachment bodies.
   */
  public async getMessage(messageId: string): Promise<GmailMessagePayload> {
    const trimmedId = messageId.trim();
    if (!trimmedId) {
      throw new GmailApiError('Gmail messageId must not be empty.');
    }

    try {
      const response = await this.api.users.messages.get({
        userId: 'me',
        id: trimmedId,
        format: 'full',
      });
      return response.data;
    } catch (error) {
      throw toSafeGmailApiError('messages.get', error);
    }
  }
}
