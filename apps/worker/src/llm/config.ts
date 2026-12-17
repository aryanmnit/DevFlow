import { ConfigError } from '../config';
import { MockProvider } from './mock-provider';
import { OpenAICompatibleProvider } from './openai-provider';
import type { LlmProvider } from './provider';

export const DEFAULT_LLM_BASE_URL = 'https://api.openai.com/v1';
export const DEFAULT_LLM_MODEL = 'gpt-4o-mini';

export type LlmConfig =
  | { provider: 'mock' }
  | { provider: 'openai'; apiKey: string; baseUrl: string; model: string };

/**
 * LLM_PROVIDER: "openai" (any OpenAI-compatible gateway, the default) or "mock".
 * The mock is used whenever LLM_API_KEY is unset. Errors never include values.
 */
export function loadLlmConfig(env: NodeJS.ProcessEnv): LlmConfig {
  const kind = (env.LLM_PROVIDER ?? '').trim().toLowerCase() || 'openai';
  if (kind !== 'openai' && kind !== 'mock') throw new ConfigError('LLM_PROVIDER', 'must be "openai" or "mock"');
  const apiKey = (env.LLM_API_KEY ?? '').trim();
  if (kind === 'mock' || apiKey === '') return { provider: 'mock' };
  const baseUrl = (env.LLM_BASE_URL ?? '').trim() || DEFAULT_LLM_BASE_URL;
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new ConfigError('LLM_BASE_URL', 'must be an http(s) URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new ConfigError('LLM_BASE_URL', 'must be an http(s) URL');
  const model = (env.LLM_MODEL ?? '').trim() || DEFAULT_LLM_MODEL;
  return { provider: 'openai', apiKey, baseUrl, model };
}

export function createProvider(cfg: LlmConfig): LlmProvider {
  return cfg.provider === 'mock'
    ? new MockProvider()
    : new OpenAICompatibleProvider({ apiKey: cfg.apiKey, baseUrl: cfg.baseUrl, model: cfg.model });
}
