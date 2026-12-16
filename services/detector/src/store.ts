import type { Point } from './detect';

/** The subset of `pg.Pool` the store uses. */
export interface Queryable {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: R[] }>;
}

export interface MetricStore {
  /** Points for one series with time in [from, to], ordered by time. */
  readSeries(serviceId: string, metric: string, from: Date, to: Date): Promise<Point[]>;
}

export class PgMetricStore implements MetricStore {
  constructor(private readonly db: Queryable) {}

  async readSeries(serviceId: string, metric: string, from: Date, to: Date): Promise<Point[]> {
    const { rows } = await this.db.query<{ t: number; value: number }>(
      `SELECT (extract(epoch FROM time) * 1000)::float8 AS t, value
         FROM metrics
        WHERE service_id = $1 AND name = $2 AND time >= $3 AND time <= $4
        ORDER BY time`,
      [serviceId, metric, from, to],
    );
    return rows.map((r) => ({ time: r.t, value: r.value }));
  }
}
