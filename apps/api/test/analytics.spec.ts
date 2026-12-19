import { changeFailureRate, computeAnalytics, mean, median, type AnalyticsInput } from '../src/analytics/analytics';
import { bucketSeconds } from '../src/read/read.controller';

const d = (iso: string) => new Date(iso);

function input(overrides: Partial<AnalyticsInput> = {}): AnalyticsInput {
  return { from: null, to: null, deployments: [], topSuspects: [], pullRequests: [], incidents: [], ...overrides };
}

describe('mean and median', () => {
  it('handles empty, odd and even inputs', () => {
    expect(mean([])).toBeNull();
    expect(median([])).toBeNull();
    expect(mean([1, 2, 6])).toBe(3);
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });
});

describe('changeFailureRate', () => {
  const deployments = ['10', '11', '12', '13'].map((eventId) => ({ eventId, startedAt: d('2025-01-06T00:00:00Z') }));

  it('counts deployments that are an incident top suspect at or above the threshold', () => {
    const r = changeFailureRate(deployments, [
      { incidentId: '1', eventId: '10', score: 0.81, threshold: 0.3 },
      { incidentId: '2', eventId: '11', score: 0.3, threshold: 0.3 }, // equal to threshold counts
      { incidentId: '3', eventId: '12', score: 0.29, threshold: 0.3 }, // below: "no deployment"
      { incidentId: '4', eventId: '10', score: 0.7, threshold: 0.3 }, // same deployment twice counts once
      { incidentId: '5', eventId: '99', score: 0.9, threshold: 0.3 }, // not in range
    ]);
    expect(r).toEqual({ failed: 2, total: 4, rate: 0.5 });
  });

  it('is null with no deployments', () => {
    expect(changeFailureRate([], [])).toEqual({ failed: 0, total: 0, rate: null });
  });
});

describe('computeAnalytics', () => {
  it('computes deployment frequency over the requested range with a daily series', () => {
    const r = computeAnalytics(
      input({
        from: d('2025-01-06T00:00:00Z'),
        to: d('2025-01-10T00:00:00Z'),
        deployments: [
          { eventId: '1', startedAt: d('2025-01-06T03:00:00Z') },
          { eventId: '2', startedAt: d('2025-01-06T09:00:00Z') },
          { eventId: '3', startedAt: d('2025-01-08T09:00:00Z') },
          { eventId: '4', startedAt: d('2025-01-12T09:00:00Z') }, // outside the range
        ],
      }),
    );
    expect(r.deploymentFrequency).toEqual({
      total: 3,
      days: 4,
      perDay: 0.75,
      daily: [
        { date: '2025-01-06', count: 2 },
        { date: '2025-01-08', count: 1 },
      ],
    });
  });

  it('uses at least one day when no range is given', () => {
    const r = computeAnalytics(
      input({ deployments: [{ eventId: '1', startedAt: d('2025-01-06T03:00:00Z') }, { eventId: '2', startedAt: d('2025-01-06T04:00:00Z') }] }),
    );
    expect(r.deploymentFrequency.days).toBe(1);
    expect(r.deploymentFrequency.perDay).toBe(2);
  });

  it('measures PR review time from created_at to merged_at', () => {
    const r = computeAnalytics(
      input({
        pullRequests: [
          { createdAt: d('2025-01-06T00:00:00Z'), mergedAt: d('2025-01-06T01:00:00Z') }, // 1 h
          { createdAt: d('2025-01-06T00:00:00Z'), mergedAt: d('2025-01-06T03:00:00Z') }, // 3 h
          { createdAt: d('2025-01-06T00:00:00Z'), mergedAt: d('2025-01-06T08:00:00Z') }, // 8 h
          { createdAt: d('2025-01-06T05:00:00Z'), mergedAt: d('2025-01-06T04:00:00Z') }, // merged before created: ignored
        ],
      }),
    );
    expect(r.prReviewTime).toEqual({ count: 3, meanHours: 4, medianHours: 3 });
  });

  it('measures resolution time from opened_at to resolved_at and counts unresolved incidents', () => {
    const r = computeAnalytics(
      input({
        incidents: [
          { openedAt: d('2025-01-06T00:00:00Z'), resolvedAt: d('2025-01-06T00:10:00Z') },
          { openedAt: d('2025-01-06T00:00:00Z'), resolvedAt: d('2025-01-06T00:30:00Z') },
          { openedAt: d('2025-01-06T00:00:00Z'), resolvedAt: null },
        ],
      }),
    );
    expect(r.resolutionTime).toEqual({ count: 2, unresolved: 1, meanMinutes: 20, medianMinutes: 20 });
  });

  it('filters PRs by merged_at and incidents by opened_at', () => {
    const r = computeAnalytics(
      input({
        from: d('2025-01-06T00:00:00Z'),
        to: d('2025-01-07T00:00:00Z'),
        pullRequests: [
          { createdAt: d('2025-01-05T22:00:00Z'), mergedAt: d('2025-01-06T00:00:00Z') },
          { createdAt: d('2025-01-06T22:00:00Z'), mergedAt: d('2025-01-07T02:00:00Z') },
        ],
        incidents: [
          { openedAt: d('2025-01-05T23:00:00Z'), resolvedAt: d('2025-01-06T01:00:00Z') },
          { openedAt: d('2025-01-06T01:00:00Z'), resolvedAt: d('2025-01-06T01:05:00Z') },
        ],
      }),
    );
    expect(r.prReviewTime.count).toBe(1);
    expect(r.prReviewTime.meanHours).toBe(2);
    expect(r.resolutionTime).toMatchObject({ count: 1, meanMinutes: 5 });
  });

  it('returns nulls, not NaN, for an empty dataset', () => {
    const r = computeAnalytics(input());
    expect(r.deploymentFrequency).toEqual({ total: 0, days: 0, perDay: null, daily: [] });
    expect(r.changeFailureRate.rate).toBeNull();
    expect(r.prReviewTime.meanHours).toBeNull();
    expect(r.resolutionTime.medianMinutes).toBeNull();
  });
});

describe('metric bucket size', () => {
  it('keeps raw 15 s points for short ranges and caps points for long ones', () => {
    expect(bucketSeconds(d('2025-01-06T00:00:00Z'), d('2025-01-06T01:00:00Z'))).toBe(15);
    // 6 h / 360 points = 60 s
    expect(bucketSeconds(d('2025-01-06T00:00:00Z'), d('2025-01-06T06:00:00Z'))).toBe(60);
    // 2 days / 360 = 480 s
    expect(bucketSeconds(d('2025-01-06T00:00:00Z'), d('2025-01-08T00:00:00Z'))).toBe(480);
  });
});
