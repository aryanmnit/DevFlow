import { planLive } from '../src/live';

describe('planLive', () => {
  const now = Date.parse('2026-03-01T12:00:07Z');

  it('shifts the first scenario so its alert lands about lead + 1 min from now', () => {
    const plan = planLive(now, 120_000, 1000);
    const alert = Date.parse(plan.incident.reported_at);
    // onset ~ now + lead (aligned to 15 s), alert 4 ticks later
    expect(alert - now).toBeGreaterThanOrEqual(120_000 + 60_000 - 15_000);
    expect(alert - now).toBeLessThanOrEqual(120_000 + 60_000 + 15_000);
  });

  it('keeps only the warm-up and the first scenario', () => {
    const plan = planLive(now, 120_000, 1000);
    const end = plan.incident.window.to;
    const times = plan.metricsCsv
      .trim()
      .split('\n')
      .slice(1)
      .map((l) => l.split(',')[0]!);
    expect(Date.parse(times[0]!)).toBe(Date.parse(plan.start));
    expect(times.every((t) => t <= end)).toBe(true);
    expect(plan.events.length).toBeGreaterThan(0);
    expect(plan.events.every((e) => e.occurred_at <= end)).toBe(true);
  });
});
