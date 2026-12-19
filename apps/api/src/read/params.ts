import { BadRequestException } from '@nestjs/common';

/** Positive integer that fits in a Postgres BIGINT. */
export const ID_PATTERN = /^[1-9][0-9]{0,18}$/;

/** Query values arrive as string, string[] (repeated key) or nested objects; only a single string is accepted. */
function single(raw: unknown, name: string): string | null {
  if (raw === undefined || raw === '') return null;
  if (typeof raw !== 'string') throw new BadRequestException(`Invalid ${name}`);
  return raw;
}

export function parseId(raw: unknown, name: string): string {
  const v = single(raw, name);
  if (v === null || !ID_PATTERN.test(v)) throw new BadRequestException(`Invalid ${name}`);
  return v;
}

export function optionalId(raw: unknown, name: string): string | null {
  const v = single(raw, name);
  if (v === null) return null;
  if (!ID_PATTERN.test(v)) throw new BadRequestException(`Invalid ${name}`);
  return v;
}

/** ISO 8601 date or date-time. */
export function optionalDate(raw: unknown, name: string): Date | null {
  const v = single(raw, name);
  if (v === null) return null;
  if (v.length > 40 || !/^\d{4}-\d{2}-\d{2}/.test(v)) throw new BadRequestException(`Invalid ${name}`);
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw new BadRequestException(`Invalid ${name}`);
  return new Date(t);
}

export function optionalLimit(raw: unknown, fallback: number, max: number): number {
  const v = single(raw, 'limit');
  if (v === null) return fallback;
  if (!/^\d{1,6}$/.test(v)) throw new BadRequestException('Invalid limit');
  const n = Number(v);
  if (n < 1 || n > max) throw new BadRequestException('Invalid limit');
  return n;
}

export function checkRange(from: Date | null, to: Date | null): void {
  if (from && to && from > to) throw new BadRequestException('from must not be after to');
}
