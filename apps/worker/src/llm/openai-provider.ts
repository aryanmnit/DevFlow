import OpenAI from 'openai';
import { LlmError, type LlmCompletion, type LlmProvider, type LlmRequest } from './provider';

export const LLM_TIMEOUT_MS = 60_000;
export const LLM_MAX_OUTPUT_TOKENS = 1500;
export const LLM_TEMPERATURE = 0;
/** Retries after a 429 (exponential backoff with jitter, or Retry-After when sent). */
export const LLM_MAX_RATE_LIMIT_RETRIES = 4;
export const LLM_BACKOFF_BASE_MS = 1000;
export const LLM_BACKOFF_MAX_MS = 30_000;

export interface ChatParams {
  model: string;
  messages: { role: 'system' | 'user'; content: string }[];
  temperature: number;
  max_tokens: number;
  response_format?: { type: 'json_object' };
}

export interface ChatResponse {
  model?: string;
  choices: { message?: { content?: string | null } | null }[];
}

/** The subset of `client.chat.completions.create` the provider calls; injectable for tests. */
export type ChatCreate = (params: ChatParams, options: { timeout: number }) => Promise<ChatResponse>;

export interface OpenAICompatibleOptions {
  apiKey: string;
  baseUrl: string;
  model: string;
  /** Test hooks. */
  create?: ChatCreate;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function statusOf(err: unknown): number | undefined {
  const s = (err as { status?: unknown })?.status;
  return typeof s === 'number' ? s : undefined;
}

function retryAfterMs(err: unknown): number | null {
  const headers = (err as { headers?: unknown })?.headers;
  const raw = headers instanceof Headers ? headers.get('retry-after') : null;
  if (raw === null) return null;
  const secs = Number(raw);
  return Number.isFinite(secs) && secs >= 0 ? Math.min(secs * 1000, LLM_BACKOFF_MAX_MS) : null;
}

/** Maps any SDK or network error to an LlmError without keeping its message. */
function toLlmError(err: unknown): LlmError {
  if (err instanceof LlmError) return err;
  if (err instanceof OpenAI.APIConnectionTimeoutError) return new LlmError('timeout');
  if (err instanceof OpenAI.APIConnectionError) return new LlmError('connection');
  const status = statusOf(err);
  if (status === 429) return new LlmError('rate_limited', status);
  if (status !== undefined && status >= 500) return new LlmError('server_error', status);
  if (status !== undefined) return new LlmError('client_error', status);
  return new LlmError('connection');
}

/**
 * Chat completions against any OpenAI-compatible gateway.
 *
 * Asks for response_format json_object; a 400/422 in JSON mode is taken as the
 * gateway rejecting it, and the call (and later calls) go without it. A 5xx
 * is retried once; a 429 is retried with backoff. The SDK's own retries are
 * off so these are the only ones.
 */
export class OpenAICompatibleProvider implements LlmProvider {
  readonly kind = 'openai' as const;
  readonly model: string;
  private jsonMode = true;
  private readonly create: ChatCreate;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;

  constructor(opts: OpenAICompatibleOptions) {
    this.model = opts.model;
    this.sleep = opts.sleep ?? defaultSleep;
    this.random = opts.random ?? Math.random;
    if (opts.create) {
      this.create = opts.create;
    } else {
      const client = new OpenAI({ apiKey: opts.apiKey, baseURL: opts.baseUrl, timeout: LLM_TIMEOUT_MS, maxRetries: 0 });
      this.create = async (params, options) => (await client.chat.completions.create(params, options)) as ChatResponse;
    }
  }

  private params(req: LlmRequest, jsonMode: boolean): ChatParams {
    return {
      model: this.model,
      messages: [
        { role: 'system', content: req.system },
        { role: 'user', content: req.user },
      ],
      temperature: LLM_TEMPERATURE,
      max_tokens: LLM_MAX_OUTPUT_TOKENS,
      ...(jsonMode ? { response_format: { type: 'json_object' as const } } : {}),
    };
  }

  private backoff(attempt: number, err: unknown): number {
    const header = retryAfterMs(err);
    if (header !== null) return header;
    const exp = Math.min(LLM_BACKOFF_BASE_MS * 2 ** attempt, LLM_BACKOFF_MAX_MS);
    return Math.round(exp / 2 + this.random() * (exp / 2));
  }

  async complete(req: LlmRequest): Promise<LlmCompletion> {
    let jsonMode = this.jsonMode;
    let serverRetries = 0;
    let rateRetries = 0;
    for (;;) {
      try {
        const res = await this.create(this.params(req, jsonMode), { timeout: LLM_TIMEOUT_MS });
        const text = res.choices[0]?.message?.content;
        if (typeof text !== 'string' || text.trim() === '') throw new LlmError('empty_response');
        return { text, model: typeof res.model === 'string' && res.model !== '' ? res.model : this.model, jsonMode };
      } catch (err) {
        const status = statusOf(err);
        if (jsonMode && (status === 400 || status === 422)) {
          jsonMode = false;
          this.jsonMode = false;
          continue;
        }
        if (status === 429 && rateRetries < LLM_MAX_RATE_LIMIT_RETRIES) {
          await this.sleep(this.backoff(rateRetries++, err));
          continue;
        }
        if (status !== undefined && status >= 500 && serverRetries < 1) {
          serverRetries++;
          continue;
        }
        throw toLlmError(err);
      }
    }
  }
}
