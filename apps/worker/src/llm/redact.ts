/**
 * Replaces secret-looking strings before text is sent to an LLM or stored.
 * Commit SHAs and other plain hex ids are left alone.
 */
const PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, '[REDACTED:private_key]'],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, '[REDACTED:github_token]'],
  [/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}/g, '[REDACTED:api_key]'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED:aws_key]'],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, '[REDACTED:slack_token]'],
  [/\bAIza[0-9A-Za-z_-]{35}/g, '[REDACTED:google_key]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[REDACTED:jwt]'],
];

/** user:password@ in URLs. */
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+@/gi;
/** Authorization: Bearer <token>. */
const BEARER = /\b(Bearer\s+)[A-Za-z0-9._~+/-]{12,}=*/g;
/** NAME_WITH_SECRET = value / "token": "value" / password: value. */
const ASSIGNMENT =
  /((?:[A-Za-z0-9_.-]*(?:secret|token|passw(?:or)?d|pwd|api[_-]?key|access[_-]?key|private[_-]?key|credential)[A-Za-z0-9_.-]*)["']?\s*[:=]\s*)(["']?)([^\s"',;]{6,})\2/gi;

export interface RedactResult {
  text: string;
  redactions: number;
}

export function redactSecrets(input: string): RedactResult {
  let redactions = 0;
  let text = input;
  const count = (re: RegExp, fn: (...m: string[]) => string) => {
    text = text.replace(re, (...m: string[]) => {
      redactions++;
      return fn(...m);
    });
  };
  for (const [re, label] of PATTERNS) count(re, () => label);
  count(URL_CREDENTIALS, (_m, prefix) => `${prefix}[REDACTED]@`);
  count(BEARER, (_m, prefix) => `${prefix}[REDACTED]`);
  // Skip values that an earlier pattern already replaced.
  text = text.replace(ASSIGNMENT, (m: string, prefix: string, q: string, value: string) => {
    if (value.startsWith('[REDACTED')) return m;
    redactions++;
    return `${prefix}${q}[REDACTED]${q}`;
  });
  return { text, redactions };
}

export const redact = (s: string): string => redactSecrets(s).text;
