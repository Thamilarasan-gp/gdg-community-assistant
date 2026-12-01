import type { Schema } from '@google/genai';
import { redactSecret } from '../config/env.js';

export class GeminiApiError extends Error {
  public readonly statusCode?: number | undefined;
  public readonly retryable: boolean;

  constructor(message: string, options?: { statusCode?: number | undefined; retryable?: boolean }) {
    super(message);
    this.name = 'GeminiApiError';
    this.statusCode = options?.statusCode;
    this.retryable = options?.retryable ?? false;
  }
}

export interface GeminiGenerateJsonRequest {
  readonly systemInstruction: string;
  readonly prompt: string;
  readonly responseSchema: Schema;
  readonly temperature?: number | undefined;
}

export interface GeminiModelsApiLike {
  generateContent(params: {
    model: string;
    contents: string;
    config: {
      systemInstruction: string;
      responseMimeType: 'application/json';
      responseSchema: Schema;
      temperature: number;
    };
  }): Promise<{ text?: string | undefined }>;
}

export const DEFAULT_FALLBACK_MODELS = [
  'gemini-3.6-flash',
  'gemini-flash-lite-latest',
  'gemini-3.1-flash-lite',
  'gemini-flash-latest',
] as const;

export interface BaseGeminiClientOptions {
  readonly apiKey: string;
  readonly model?: string | undefined;
  readonly fallbackModels?: readonly string[] | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxRetries?: number | undefined;
  readonly baseBackoffMs?: number | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  readonly modelsApi: GeminiModelsApiLike;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractStatusCode(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') {
    return undefined;
  }
  const candidate = error as { status?: unknown; code?: unknown };
  if (typeof candidate.status === 'number') {
    return candidate.status;
  }
  if (typeof candidate.code === 'number') {
    return candidate.code;
  }
  return undefined;
}

/**
 * Pure TypeScript Gemini structured-JSON client (zero `@google/genai` runtime dependency;
 * safe for Cloudflare Workers when paired with a `fetch`-backed `GeminiModelsApiLike`).
 */
export class BaseGeminiClient {
  private readonly apiKey: string;
  private readonly model: string;
  private readonly fallbackModels: readonly string[];
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly modelsApi: GeminiModelsApiLike;

  constructor(options: BaseGeminiClientOptions) {
    if (!options.apiKey || !options.apiKey.trim()) {
      throw new GeminiApiError('GEMINI_API_KEY is required to initialize GeminiClient.');
    }

    this.apiKey = options.apiKey.trim();
    this.model = options.model?.trim() || 'gemini-3.8-flash';
    this.fallbackModels = (options.fallbackModels ?? DEFAULT_FALLBACK_MODELS).filter(
      (m) => m.trim() && m.trim() !== this.model,
    );
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.maxRetries = options.maxRetries ?? 0;
    this.baseBackoffMs = options.baseBackoffMs ?? 500;
    this.sleep = options.sleep ?? defaultSleep;
    this.modelsApi = options.modelsApi;
  }

  public getModel(): string {
    return this.model;
  }

  public async generateStructuredJson(request: GeminiGenerateJsonRequest): Promise<string> {
    const candidateModels = [this.model, ...this.fallbackModels];
    let lastError: GeminiApiError | undefined;

    for (const targetModel of candidateModels) {
      let attempt = 0;

      while (true) {
        let timerId: ReturnType<typeof setTimeout> | undefined;

        const callPromise = this.modelsApi.generateContent({
          model: targetModel,
          contents: request.prompt,
          config: {
            systemInstruction: request.systemInstruction,
            responseMimeType: 'application/json',
            responseSchema: request.responseSchema,
            temperature: request.temperature ?? 0.1,
          },
        });

        const timeoutPromise = new Promise<never>((_, reject) => {
          timerId = setTimeout(() => {
            reject(
              new GeminiApiError(`Gemini request timed out after ${this.timeoutMs}ms.`, {
                statusCode: 504,
                retryable: true,
              }),
            );
          }, this.timeoutMs);
        });

        try {
          const response = await Promise.race([callPromise, timeoutPromise]);
          const text = response.text?.trim();
          if (!text) {
            throw new GeminiApiError('Gemini returned an empty response payload.');
          }
          return text;
        } catch (error) {
          const wrapped = this.toSafeError(error);
          lastError = wrapped;
          if (!wrapped.retryable) {
            throw wrapped;
          }
          if (attempt >= this.maxRetries) {
            break;
          }
          const waitMs = this.baseBackoffMs * 2 ** attempt;
          attempt += 1;
          await this.sleep(waitMs);
        } finally {
          if (timerId !== undefined) {
            clearTimeout(timerId);
          }
        }
      }
    }

    throw lastError ?? new GeminiApiError('Gemini API request failed across all candidate models.');
  }

  private toSafeError(error: unknown): GeminiApiError {
    if (error instanceof GeminiApiError) {
      return error;
    }
    const isAbortTimeout =
      error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    const statusCode = isAbortTimeout ? 504 : extractStatusCode(error);
    const retryable =
      isAbortTimeout ||
      statusCode === 429 ||
      (statusCode !== undefined && statusCode >= 500 && statusCode < 600);
    const rawMessage = error instanceof Error ? error.message : 'Unknown Gemini API failure';
    const safeMessage = rawMessage.replaceAll(this.apiKey, redactSecret(this.apiKey));

    return new GeminiApiError(`Gemini API request failed: ${safeMessage}`, {
      statusCode,
      retryable,
    });
  }
}
