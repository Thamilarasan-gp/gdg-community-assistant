import { GoogleGenAI } from '@google/genai';
import {
  BaseGeminiClient,
  BaseGeminiClientOptions,
  GeminiApiError,
  GeminiModelsApiLike,
} from './gemini-core.js';

export * from './gemini-core.js';

export interface GeminiClientOptions extends Omit<BaseGeminiClientOptions, 'modelsApi'> {
  readonly modelsApi?: GeminiModelsApiLike | undefined;
}

/**
 * Node/SDK wrapper around `@google/genai` that delegates to `BaseGeminiClient`.
 */
export class GeminiClient extends BaseGeminiClient {
  constructor(options: GeminiClientOptions) {
    if (!options.apiKey || !options.apiKey.trim()) {
      throw new GeminiApiError('GEMINI_API_KEY is required to initialize GeminiClient.');
    }

    const modelsApi =
      options.modelsApi ??
      (new GoogleGenAI({ apiKey: options.apiKey.trim() }).models as unknown as GeminiModelsApiLike);

    super({ ...options, modelsApi });
  }
}
