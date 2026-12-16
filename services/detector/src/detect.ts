/**
 * Rolling median / MAD anomaly detection. Pure functions, no I/O.
 *
 * For every evaluated point the baseline is the trailing window of points
 * strictly before it. score = |observed - median| / (1.4826 * MAD), where
 * MAD is floored so a flat baseline (MAD = 0) does not divide by zero.
 * A point is "above" when score >= threshold. A run of at least
 * `minConsecutive` above points is an anomaly; qualifying runs separated by at
 * most `mergeGapPoints` points are merged into one anomaly.
 */

/** Scales MAD to a standard-deviation estimate for normally distributed data. */
export const MAD_SCALE = 1.4826;

export interface Point {
  time: number; // epoch ms
  value: number;
}

export interface DetectOptions {
  windowMs: number;
  minWindowPoints: number;
  threshold: number;
  minConsecutive: number;
  mergeGapPoints: number;
  /** MAD floor relative to |median|. */
  madFloorRatio: number;
  /** Absolute MAD floor; applies when the median is 0. Must be > 0. */
  madFloorAbs: number;
  /** Points kept before onset and after the end in the evidence window. */
  evidenceContextPoints: number;
  /** Cap on evidence points per anomaly. */
  maxEvidencePoints: number;
}

export const DEFAULT_OPTIONS: DetectOptions = {
  windowMs: 60 * 60_000,
  minWindowPoints: 60,
  threshold: 6,
  minConsecutive: 4,
  mergeGapPoints: 8,
  madFloorRatio: 0.05,
  madFloorAbs: 1e-4,
  evidenceContextPoints: 8,
  maxEvidencePoints: 240,
};

export interface EvidencePoint extends Point {
  score: number;
}

export interface DetectedAnomaly {
  score: number; // peak score in the anomaly
  onsetAt: number;
  endAt: number; // last above-threshold point
  baseline: number; // rolling median at onset
  mad: number; // raw MAD at onset
  scale: number; // 1.4826 * floored MAD at onset; used for resolution checks
  observed: number; // value at the peak score
  ongoing: boolean; // the last evaluated point is still above threshold
  evidence: {
    from: number;
    to: number;
    baselineFrom: number;
    points: EvidencePoint[];
  };
}

/** Median of an already sorted, non-empty array. */
export function medianSorted(sorted: readonly number[]): number {
  const n = sorted.length;
  if (n === 0) throw new Error('median of empty array');
  const mid = n >> 1;
  return n % 2 === 1 ? (sorted[mid] as number) : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

export function median(values: readonly number[]): number {
  return medianSorted([...values].sort((a, b) => a - b));
}

/** Median absolute deviation from `med`. */
export function mad(values: readonly number[], med: number = median(values)): number {
  return median(values.map((v) => Math.abs(v - med)));
}

export function madFloor(med: number, opts: Pick<DetectOptions, 'madFloorRatio' | 'madFloorAbs'>): number {
  return Math.max(opts.madFloorAbs, opts.madFloorRatio * Math.abs(med));
}

/** |observed - median| / (1.4826 * max(MAD, floor)). `floor` must be > 0. */
export function robustScore(observed: number, med: number, madValue: number, floor: number): number {
  if (!(floor > 0)) throw new Error('MAD floor must be positive');
  return Math.abs(observed - med) / (MAD_SCALE * Math.max(madValue, floor));
}

function lowerBound(arr: readonly number[], x: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if ((arr[m] as number) < x) lo = m + 1;
    else hi = m;
  }
  return lo;
}

/**
 * MAD of a sorted array around its median in O(n): the deviations on each
 * side of the median are already ordered, so merge them up to the middle.
 */
function madOfSorted(sorted: readonly number[], med: number): number {
  const n = sorted.length;
  const k = n >> 1; // index of the upper middle element in the merged order
  let left = lowerBound(sorted, med) - 1; // last index < med
  let right = left + 1; // first index >= med
  let prev = 0;
  let cur = 0;
  for (let i = 0; i <= k; i++) {
    prev = cur;
    const dl = left >= 0 ? med - (sorted[left] as number) : Infinity;
    const dr = right < n ? (sorted[right] as number) - med : Infinity;
    if (dl <= dr) {
      cur = dl;
      left--;
    } else {
      cur = dr;
      right++;
    }
  }
  return n % 2 === 1 ? cur : (prev + cur) / 2;
}

interface Scored {
  index: number;
  time: number;
  value: number;
  score: number;
  median: number;
  mad: number;
  scale: number;
}

/**
 * Scores every point with time in [from, to]. `points` must be sorted by time
 * and should include at least `windowMs` of history before `from`.
 */
export function scorePoints(points: readonly Point[], from: number, to: number, opts: DetectOptions): Scored[] {
  const out: Scored[] = [];
  const window: number[] = []; // sorted values of points in [t - windowMs, t)
  let head = 0; // oldest point index in the window
  let tail = 0; // next point index to add
  for (let i = 0; i < points.length; i++) {
    const p = points[i] as Point;
    if (p.time > to) break;
    while (tail < i) {
      const v = (points[tail] as Point).value;
      window.splice(lowerBound(window, v), 0, v);
      tail++;
    }
    while (head < tail && (points[head] as Point).time < p.time - opts.windowMs) {
      const v = (points[head] as Point).value;
      window.splice(lowerBound(window, v), 1);
      head++;
    }
    if (p.time < from || window.length < opts.minWindowPoints) continue;
    const med = medianSorted(window);
    const m = madOfSorted(window, med);
    const floored = Math.max(m, madFloor(med, opts));
    out.push({
      index: i,
      time: p.time,
      value: p.value,
      score: robustScore(p.value, med, m, floored),
      median: med,
      mad: m,
      scale: MAD_SCALE * floored,
    });
  }
  return out;
}

/** Finds anomalies among points with time in [from, to]. */
export function detect(
  points: readonly Point[],
  from: number,
  to: number,
  opts: DetectOptions = DEFAULT_OPTIONS,
): DetectedAnomaly[] {
  const scored = scorePoints(points, from, to, opts);
  // Qualifying runs as [start, end] indices into `scored`.
  const runs: [number, number][] = [];
  let start = -1;
  for (let i = 0; i <= scored.length; i++) {
    const above = i < scored.length && (scored[i] as Scored).score >= opts.threshold;
    if (above && start < 0) start = i;
    if (!above && start >= 0) {
      if (i - start >= opts.minConsecutive) runs.push([start, i - 1]);
      start = -1;
    }
  }
  const groups: [number, number][] = [];
  for (const run of runs) {
    const last = groups[groups.length - 1];
    if (last && run[0] - last[1] - 1 <= opts.mergeGapPoints) last[1] = run[1];
    else groups.push([run[0], run[1]]);
  }
  return groups.map(([s, e]) => {
    const onset = scored[s] as Scored;
    let peak = onset;
    for (let i = s; i <= e; i++) if ((scored[i] as Scored).score > peak.score) peak = scored[i] as Scored;
    const lo = Math.max(0, onset.index - opts.evidenceContextPoints);
    const end = scored[e] as Scored;
    const hi = Math.min(points.length - 1, end.index + opts.evidenceContextPoints, lo + opts.maxEvidencePoints - 1);
    const byIndex = new Map(scored.slice(Math.max(0, s - opts.evidenceContextPoints), e + opts.evidenceContextPoints + 1).map((x) => [x.index, x.score]));
    const evidencePoints: EvidencePoint[] = [];
    for (let i = lo; i <= hi; i++) {
      const p = points[i] as Point;
      evidencePoints.push({ time: p.time, value: p.value, score: byIndex.get(i) ?? 0 });
    }
    return {
      score: peak.score,
      onsetAt: onset.time,
      endAt: end.time,
      baseline: onset.median,
      mad: onset.mad,
      scale: onset.scale,
      observed: peak.value,
      ongoing: e === scored.length - 1,
      evidence: {
        from: onset.time,
        to: end.time,
        baselineFrom: onset.time - opts.windowMs,
        points: evidencePoints,
      },
    };
  });
}
