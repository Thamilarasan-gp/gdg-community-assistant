export const DEFAULT_KV_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days
export const DISPATCH_LOCK_TTL_SECONDS = 60 * 60; // 1 hour guard against post-send KV failure duplicates

export type EmailProcessingState = 'DISPATCHING' | 'COMPLETED' | 'FAILED';

export interface KvNamespaceLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

export interface ProcessedEmailRecord {
  readonly emailId: string;
  readonly state?: EmailProcessingState | undefined;
  readonly category: string;
  readonly status: string;
  readonly processedAt: string;
  readonly discordMessageId?: string | undefined;
}

export interface ProcessedEmailStoreOptions {
  readonly ttlSeconds?: number | undefined;
  readonly dispatchLockTtlSeconds?: number | undefined;
  readonly maxWriteRetries?: number | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Cloudflare KV deduplication store ensuring each Gmail message ID is classified
 * and logged at most once across 10-minute cron invocations.
 *
 * Idempotency & delivery uncertainty note:
 * - Before sending to Discord, `markDispatching()` writes a short-lived lock record.
 * - If Discord delivery fails, `markRetryableFailure()` marks `FAILED` so the next cron retries.
 * - After Discord delivery succeeds, `markCompleted()` retries KV writes with backoff.
 * - Because Discord REST and Cloudflare KV do not share distributed atomic transactions
 *   and KV is eventually consistent (~60s globally), an immediate crash between Discord
 *   delivery and KV write, or overlapping runs within KV propagation delay, carries an
 *   unavoidable residual duplicate-delivery risk.
 */
export class ProcessedEmailStore {
  private readonly kv: KvNamespaceLike;
  private readonly ttlSeconds: number;
  private readonly dispatchLockTtlSeconds: number;
  private readonly maxWriteRetries: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(kv: KvNamespaceLike, ttlSecondsOrOptions?: number | ProcessedEmailStoreOptions) {
    this.kv = kv;
    if (typeof ttlSecondsOrOptions === 'number') {
      this.ttlSeconds = ttlSecondsOrOptions;
      this.dispatchLockTtlSeconds = DISPATCH_LOCK_TTL_SECONDS;
      this.maxWriteRetries = 2;
      this.sleep = defaultSleep;
    } else {
      this.ttlSeconds = ttlSecondsOrOptions?.ttlSeconds ?? DEFAULT_KV_TTL_SECONDS;
      this.dispatchLockTtlSeconds =
        ttlSecondsOrOptions?.dispatchLockTtlSeconds ?? DISPATCH_LOCK_TTL_SECONDS;
      this.maxWriteRetries = ttlSecondsOrOptions?.maxWriteRetries ?? 2;
      this.sleep = ttlSecondsOrOptions?.sleep ?? defaultSleep;
    }
  }

  private buildKey(emailId: string): string {
    return `email:v1:${emailId.trim()}`;
  }

  /**
   * Returns true if the email has already completed processing OR currently holds
   * an active `DISPATCHING` lock (preventing duplicate Discord notifications).
   * Returns false for unseen or previously `FAILED` emails so they can be retried.
   */
  public async shouldSkip(emailId: string): Promise<boolean> {
    const trimmed = emailId.trim();
    if (!trimmed) {
      return false;
    }

    const raw = await this.kv.get(this.buildKey(trimmed));
    if (raw === null) {
      return false;
    }

    try {
      const parsed = JSON.parse(raw) as Partial<ProcessedEmailRecord>;
      if (parsed.state === 'FAILED') {
        return false;
      }
      return true;
    } catch {
      // Legacy non-JSON entry present -> treat as processed to avoid duplicate sends.
      return true;
    }
  }

  /**
   * Backwards-compatible alias for `shouldSkip`.
   */
  public async hasProcessed(emailId: string): Promise<boolean> {
    return this.shouldSkip(emailId);
  }

  /**
   * Records an in-flight `DISPATCHING` idempotency guard before calling Discord REST API.
   */
  public async markDispatching(emailId: string, processedAt: string): Promise<void> {
    const trimmed = emailId.trim();
    if (!trimmed) {
      return;
    }

    await this.putWithRetry(
      this.buildKey(trimmed),
      JSON.stringify({
        emailId: trimmed,
        state: 'DISPATCHING',
        category: 'PENDING',
        status: 'DISPATCHING',
        processedAt,
      } satisfies ProcessedEmailRecord),
      this.dispatchLockTtlSeconds,
    );
  }

  /**
   * Marks an email as `COMPLETED` with retries on transient KV write errors.
   */
  public async markCompleted(record: ProcessedEmailRecord): Promise<void> {
    const trimmed = record.emailId.trim();
    if (!trimmed) {
      return;
    }

    await this.putWithRetry(
      this.buildKey(trimmed),
      JSON.stringify({
        ...record,
        emailId: trimmed,
        state: 'COMPLETED',
      } satisfies ProcessedEmailRecord),
      this.ttlSeconds,
    );
  }

  /**
   * Backwards-compatible alias for `markCompleted`.
   */
  public async markProcessed(record: ProcessedEmailRecord): Promise<void> {
    await this.markCompleted(record);
  }

  /**
   * Records a `FAILED` state when processing/Discord delivery fails BEFORE delivery
   * succeeds, ensuring the email is NOT marked completed and will retry next cron.
   */
  public async markRetryableFailure(
    emailId: string,
    status: string,
    processedAt: string,
  ): Promise<void> {
    const trimmed = emailId.trim();
    if (!trimmed) {
      return;
    }

    await this.kv.put(
      this.buildKey(trimmed),
      JSON.stringify({
        emailId: trimmed,
        state: 'FAILED',
        category: 'RETRYABLE_ERROR',
        status,
        processedAt,
      } satisfies ProcessedEmailRecord),
      { expirationTtl: this.dispatchLockTtlSeconds },
    );
  }

  private async putWithRetry(key: string, value: string, expirationTtl: number): Promise<void> {
    let attempt = 0;
    while (true) {
      try {
        await this.kv.put(key, value, { expirationTtl });
        return;
      } catch (error) {
        if (attempt >= this.maxWriteRetries) {
          throw error;
        }
        attempt += 1;
        await this.sleep(150 * 2 ** (attempt - 1));
      }
    }
  }
}
