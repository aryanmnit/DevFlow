import type { CitationAllowList } from './evidence';

export type Confidence = 'low' | 'medium' | 'high';

export interface IncidentSummary {
  summary: string;
  likely_cause: { suspect_id: string | null; reasoning: string };
  evidence: { claim: string; cites: string[] }[];
  confidence: Confidence;
  unknowns: string[];
  next_steps: string[];
}

const MAX_TEXT = 4000;
const MAX_ITEMS = 30;
const MAX_CITES = 20;

export class SummaryParseError extends Error {
  constructor(public readonly kind: 'invalid_json' | 'invalid_schema') {
    super(kind);
    this.name = 'SummaryParseError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Parses model text as JSON: plain, inside a ``` fence, or the outermost {...}. */
export function extractJson(text: string): unknown {
  const tries = [text.trim()];
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fence) tries.push(fence[1]!.trim());
  const i = text.indexOf('{');
  const j = text.lastIndexOf('}');
  if (i >= 0 && j > i) tries.push(text.slice(i, j + 1));
  for (const t of tries) {
    try {
      return JSON.parse(t);
    } catch {
      // try the next form
    }
  }
  throw new SummaryParseError('invalid_json');
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const exactKeys = (o: Record<string, unknown>, keys: string[]) =>
  Object.keys(o).length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(o, k));
const text = (v: unknown, allowEmpty = false): v is string =>
  typeof v === 'string' && v.length <= MAX_TEXT && (allowEmpty || v.trim() !== '');
const textList = (v: unknown, max = MAX_ITEMS): v is string[] => Array.isArray(v) && v.length <= max && v.every((x) => text(x));

/** Problems with the shape, empty when valid. Unknown keys are rejected at every level. */
export function schemaErrors(v: unknown): string[] {
  if (!isObj(v)) return ['not an object'];
  const errs: string[] = [];
  if (!exactKeys(v, ['summary', 'likely_cause', 'evidence', 'confidence', 'unknowns', 'next_steps'])) errs.push('top-level keys');
  if (!text(v.summary)) errs.push('summary');
  const lc = v.likely_cause;
  if (!isObj(lc) || !exactKeys(lc, ['suspect_id', 'reasoning']) || !(lc.suspect_id === null || text(lc.suspect_id)) || !text(lc.reasoning)) {
    errs.push('likely_cause');
  }
  if (
    !Array.isArray(v.evidence) ||
    v.evidence.length > MAX_ITEMS ||
    !v.evidence.every((e) => isObj(e) && exactKeys(e, ['claim', 'cites']) && text(e.claim) && textList(e.cites, MAX_CITES))
  ) {
    errs.push('evidence');
  }
  if (v.confidence !== 'low' && v.confidence !== 'medium' && v.confidence !== 'high') errs.push('confidence');
  if (!textList(v.unknowns)) errs.push('unknowns');
  if (!textList(v.next_steps)) errs.push('next_steps');
  return errs;
}

/** Parses and validates model text. Throws SummaryParseError. */
export function parseSummary(raw: string): IncidentSummary {
  const v = extractJson(raw);
  if (schemaErrors(v).length > 0) throw new SummaryParseError('invalid_schema');
  // Rebuild so only known keys are kept.
  const s = v as unknown as IncidentSummary;
  return {
    summary: s.summary,
    likely_cause: { suspect_id: s.likely_cause.suspect_id, reasoning: s.likely_cause.reasoning },
    evidence: s.evidence.map((e) => ({ claim: e.claim, cites: [...e.cites] })),
    confidence: s.confidence,
    unknowns: [...s.unknowns],
    next_steps: [...s.next_steps],
  };
}

export interface CitationCheck {
  valid: boolean;
  /** Distinct ids not in the allow-list (and a suspect_id that is not a listed suspect). */
  unknown: string[];
  /** Every cite plus a non-null suspect_id. */
  total: number;
  /** How many of `total` were not allowed. */
  invalid: number;
}

export function validateCitations(s: IncidentSummary, allow: CitationAllowList): CitationCheck {
  const unknown = new Set<string>();
  let total = 0;
  let invalid = 0;
  for (const e of s.evidence) {
    for (const c of e.cites) {
      total++;
      if (!allow.all.has(c)) {
        invalid++;
        unknown.add(c);
      }
    }
  }
  const sid = s.likely_cause.suspect_id;
  if (sid !== null) {
    total++;
    if (!allow.suspects.has(sid)) {
      invalid++;
      unknown.add(sid);
    }
  }
  return { valid: invalid === 0, unknown: [...unknown], total, invalid };
}
