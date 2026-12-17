/** One chat request: a system prompt and a single user message. */
export interface LlmRequest {
  system: string;
  user: string;
}

export interface LlmCompletion {
  /** Raw model text. Never logged. */
  text: string;
  /** Model name reported by the gateway, else the configured one. */
  model: string;
  /** False when the gateway rejected response_format json_object and the call was retried without it. */
  jsonMode: boolean;
}

export interface LlmProvider {
  /** Configured model name ("mock" for the mock provider). */
  readonly model: string;
  readonly kind: 'openai' | 'mock';
  complete(req: LlmRequest): Promise<LlmCompletion>;
}

export type LlmErrorCode = 'timeout' | 'rate_limited' | 'server_error' | 'client_error' | 'connection' | 'empty_response';

/**
 * Provider failure. Carries a code and HTTP status only: gateway messages can
 * echo the request, so they are never kept or logged.
 */
export class LlmError extends Error {
  constructor(
    public readonly code: LlmErrorCode,
    public readonly status?: number,
  ) {
    super(`LLM request failed: ${code}${status === undefined ? '' : ` (${status})`}`);
    this.name = 'LlmError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}
