import { EVIDENCE_END, EVIDENCE_START } from './prompt';
import type { LlmCompletion, LlmProvider, LlmRequest } from './provider';

export const MOCK_MODEL = 'mock';

interface Evidence {
  threshold?: number | null;
  anomaly?: { id?: string; service?: string; metric?: string } | null;
  suspects?: { id: string; score: number }[];
}

/**
 * Deterministic stand-in for an LLM, used by tests and when LLM_API_KEY is
 * unset. It reads only the trusted evidence block and restates the engine's
 * answer: the top suspect if it reaches the threshold, else null with low
 * confidence. It checks the pipeline (prompt, parsing, validation, storage);
 * its output says nothing about AI accuracy.
 */
export class MockProvider implements LlmProvider {
  readonly kind = 'mock' as const;
  readonly model = MOCK_MODEL;

  constructor(private readonly respond?: (req: LlmRequest) => string) {}

  async complete(req: LlmRequest): Promise<LlmCompletion> {
    return { text: this.respond ? this.respond(req) : mockAnswer(req.user), model: this.model, jsonMode: true };
  }
}

function readEvidence(user: string): Evidence {
  const i = user.indexOf(EVIDENCE_START);
  const j = user.indexOf(EVIDENCE_END, i);
  if (i < 0 || j < 0) return {};
  try {
    return JSON.parse(user.slice(i + EVIDENCE_START.length, j)) as Evidence;
  } catch {
    return {};
  }
}

export function mockAnswer(user: string): string {
  const ev = readEvidence(user);
  const top = ev.suspects?.[0];
  const anomalyId = ev.anomaly?.id;
  const where = `${ev.anomaly?.service ?? 'the service'} ${ev.anomaly?.metric ?? 'metric'}`;
  const supported = top !== undefined && top.score >= (ev.threshold ?? 0);
  const cites = (id: string) => [id, ...(anomalyId ? [anomalyId] : [])];
  return JSON.stringify({
    summary: supported
      ? `An anomaly in ${where} followed deployment ${top.id}.`
      : `An anomaly in ${where} has no deployment that reaches the correlation threshold.`,
    likely_cause: supported
      ? { suspect_id: top.id, reasoning: `Highest correlation score (${top.score.toFixed(3)}).` }
      : { suspect_id: null, reasoning: 'No suspect is supported by the evidence.' },
    evidence: supported ? [{ claim: 'The top-ranked deployment preceded the anomaly.', cites: cites(top.id) }] : [],
    confidence: !supported ? 'low' : top.score >= 0.7 ? 'high' : 'medium',
    unknowns: ['Mock provider: no model reasoning was performed.'],
    next_steps: supported ? [`Inspect the changes in ${top.id}.`] : ['Check upstream dependencies and infrastructure.'],
  });
}
