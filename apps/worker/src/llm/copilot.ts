import type { Logger } from '../logger';
import { buildEvidence } from './evidence';
import { buildPrompt } from './prompt';
import { LlmError, type LlmProvider } from './provider';
import { parseSummary, SummaryParseError, validateCitations, type CitationCheck, type IncidentSummary } from './schema';
import type { CopilotStore } from './store';

/**
 * validated: stored, every citation is in the evidence.
 * unverified: stored with validated = false (an unknown citation).
 * invalid_json / invalid_schema: the response was not usable; nothing stored.
 * provider_error: the call failed; nothing stored.
 * not_found: no such incident.
 */
export type CopilotOutcome = 'validated' | 'unverified' | 'invalid_json' | 'invalid_schema' | 'provider_error' | 'not_found';

export interface CopilotResult {
  incidentId: string;
  outcome: CopilotOutcome;
  model: string;
  summary: IncidentSummary | null;
  citations: CitationCheck | null;
  summaryId: string | null;
}

export interface CopilotDeps {
  store: CopilotStore;
  provider: LlmProvider;
  logger: Logger;
}

/**
 * Builds the evidence, asks the provider for a structured summary, validates
 * its shape and citations, and stores it. Logs outcomes only: never the key,
 * prompt or response body. Store errors propagate.
 */
export class IncidentCopilot {
  constructor(private readonly deps: CopilotDeps) {}

  get model(): string {
    return this.deps.provider.model;
  }

  async summarize(incidentId: string): Promise<CopilotResult> {
    const { store, provider, logger } = this.deps;
    const base = { incidentId, model: provider.model, summary: null, citations: null, summaryId: null };
    const raw = await store.loadIncident(incidentId);
    if (!raw) {
      logger.warn('copilot skipped', { incidentId, outcome: 'not_found' });
      return { ...base, outcome: 'not_found' };
    }
    const { evidence, allow } = buildEvidence(raw);
    const started = Date.now();
    let completion;
    try {
      completion = await provider.complete(buildPrompt(evidence));
    } catch (err) {
      const e = err instanceof LlmError ? err : null;
      logger.error('copilot failed', {
        incidentId,
        outcome: 'provider_error',
        model: provider.model,
        code: e?.code ?? (err instanceof Error ? err.name : typeof err),
        status: e?.status,
        ms: Date.now() - started,
      });
      return { ...base, outcome: 'provider_error' };
    }
    let summary: IncidentSummary;
    try {
      summary = parseSummary(completion.text);
    } catch (err) {
      const outcome = err instanceof SummaryParseError ? err.kind : 'invalid_json';
      logger.warn('copilot response rejected', { incidentId, outcome, model: completion.model, jsonMode: completion.jsonMode });
      return { ...base, model: completion.model, outcome };
    }
    const citations = validateCitations(summary, allow);
    const summaryId = await store.insertSummary(incidentId, summary, citations.valid, completion.model);
    const outcome: CopilotOutcome = citations.valid ? 'validated' : 'unverified';
    logger.info('copilot summary stored', {
      incidentId,
      summaryId,
      outcome,
      model: completion.model,
      jsonMode: completion.jsonMode,
      citations: citations.total,
      unknownCitations: citations.invalid,
      ms: Date.now() - started,
    });
    return { incidentId, outcome, model: completion.model, summary, citations, summaryId };
  }
}
