/**
 * Minimal structured logger that writes one `key=value` line per call.
 *
 * Field values are restricted to primitives so callers cannot pass event
 * payloads or other objects. Callers are responsible for never logging
 * connection strings or credentials.
 */
export type LogValue = string | number | boolean | null | undefined;
export type LogFields = Readonly<Record<string, LogValue>>;
export type LogLevel = 'info' | 'warn' | 'error';

export type LogSink = (level: LogLevel, line: string) => void;

const SAFE_KEY = /^[A-Za-z0-9_.-]+$/;
const BARE_VALUE = /^[A-Za-z0-9_.:/@+-]+$/;

function formatValue(value: LogValue): string {
  if (value === undefined || value === null) return 'null';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'string') {
    // Quote anything that could break the key=value format (spaces, '=', quotes, newlines).
    return value !== '' && BARE_VALUE.test(value) ? value : JSON.stringify(value);
  }
  // Unreachable for well-typed callers; refuse to serialize anything else.
  return '"[unsupported]"';
}

export function formatLogLine(level: LogLevel, msg: string, fields: LogFields = {}): string {
  const parts = [`level=${level}`, `msg=${formatValue(msg)}`];
  for (const [key, value] of Object.entries(fields)) {
    if (!SAFE_KEY.test(key)) continue;
    parts.push(`${key}=${formatValue(value)}`);
  }
  return parts.join(' ');
}

const defaultSink: LogSink = (level, line) => {
  if (level === 'info') {
    process.stdout.write(`${line}\n`);
  } else {
    process.stderr.write(`${line}\n`);
  }
};

export class Logger {
  constructor(private readonly sink: LogSink = defaultSink) {}

  info(msg: string, fields?: LogFields): void {
    this.sink('info', formatLogLine('info', msg, fields));
  }

  warn(msg: string, fields?: LogFields): void {
    this.sink('warn', formatLogLine('warn', msg, fields));
  }

  error(msg: string, fields?: LogFields): void {
    this.sink('error', formatLogLine('error', msg, fields));
  }
}
