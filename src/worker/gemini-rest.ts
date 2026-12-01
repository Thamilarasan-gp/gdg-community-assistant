import { redactSecret } from '../config/env.js';
import { BaseGeminiClient, GeminiModelsApiLike } from '../ai/gemini-core.js';
import { FetchLike } from './gmail-rest.js';

export interface WorkerGeminiClientOptions {
  readonly apiKey: string;
  readonly model?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchFn?: FetchLike | undefined;
}

function defaultFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return fetch(input, init);
}

class GeminiRestError extends Error {
  public readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/**
 * Creates a Workers-compatible GeminiClient backed by Web `fetch` against the
 * Gemini `generateContent` REST API (passing the API key via header, not URL).
 */
export function createWorkerGeminiClient(options: WorkerGeminiClientOptions): BaseGeminiClient {
  const apiKey = options.apiKey.trim();
  const model = options.model?.trim() || 'gemini-3.8-flash';
  const timeoutMs = options.timeoutMs ?? 15_000;
  const fetchFn = options.fetchFn ?? defaultFetch;

  const modelsApi: GeminiModelsApiLike = {
    async generateContent(params) {
      const targetModel = params.model || model;
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(targetModel)}:generateContent`;

      const signal =
        typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(timeoutMs)
          : undefined;

      const res = await fetchFn(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        ...(signal ? { signal } : {}),
        body: JSON.stringify({
          system_instruction: {
            parts: [{ text: params.config.systemInstruction }],
          },
          contents: [
            {
              role: 'user',
              parts: [{ text: params.contents }],
            },
          ],
          generationConfig: {
            responseMimeType: params.config.responseMimeType,
            responseSchema: params.config.responseSchema,
            temperature: params.config.temperature,
          },
        }),
      });

      if (!res.ok) {
        const rawErr = await res.text();
        const safeErr = rawErr.replaceAll(apiKey, redactSecret(apiKey)).slice(0, 300);
        throw new GeminiRestError(`Gemini REST HTTP ${res.status}: ${safeErr}`, res.status);
      }

      const data = (await res.json()) as {
        candidates?: Array<{
          content?: {
            parts?: Array<{ text?: string }>;
          };
        }>;
      };

      const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
      return { text };
    },
  };

  return new BaseGeminiClient({
    apiKey,
    model,
    timeoutMs: options.timeoutMs ?? 15_000,
    modelsApi,
  });
}
