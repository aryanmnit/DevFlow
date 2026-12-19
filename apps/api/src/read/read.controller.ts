import {
  BadRequestException,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  Post,
  Query,
  ServiceUnavailableException,
} from '@nestjs/common';
import { type Analytics, computeAnalytics } from '../analytics/analytics';
import { CurrentUser, Public, Roles } from '../auth/decorators';
import { type AuthUser, canAccessRepo } from '../auth/jwt';
import { Enqueuer } from '../queue/enqueuer';
import { isConnectionError } from '../webhooks/webhooks.service';
import { checkRange, optionalDate, optionalId, optionalLimit, parseId } from './params';
import {
  type DeadLetterRow,
  type DeploymentRow,
  type IncidentDetail,
  type IncidentListRow,
  type MetricPoint,
  ReadStore,
  type ServiceRow,
} from './read-store';

/** Default chart window when /metrics gets no range: the 6 hours up to the latest point. */
const DEFAULT_METRIC_WINDOW_MS = 6 * 60 * 60_000;
const MAX_METRIC_RANGE_MS = 31 * 24 * 60 * 60_000;
/** Buckets are sized so a chart gets at most about this many points per series. */
const TARGET_POINTS = 360;
const RESOLUTION_S = 15;

/** Maps database outages to 503 with a fixed message (no connection details). */
async function db<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (isConnectionError(err)) throw new ServiceUnavailableException('Database unavailable');
    throw err;
  }
}

/** A repo filter the caller may not read is answered as "nothing found", never with other repos' data. */
function repoFilter(user: AuthUser, raw: unknown): { repo: string | null; denied: boolean } {
  const repo = optionalId(raw, 'repo');
  return { repo, denied: repo !== null && !canAccessRepo(user, repo) };
}

export function bucketSeconds(from: Date, to: Date): number {
  const span = (to.getTime() - from.getTime()) / 1000;
  return Math.max(RESOLUTION_S, Math.ceil(span / TARGET_POINTS / RESOLUTION_S) * RESOLUTION_S);
}

@Controller()
export class ReadController {
  constructor(
    private readonly store: ReadStore,
    private readonly enqueuer: Enqueuer,
  ) {}

  @Public()
  @Get('health')
  async health(): Promise<{ status: 'ok' }> {
    await db(() => this.store.ping());
    return { status: 'ok' };
  }

  @Get('me')
  me(@CurrentUser() user: AuthUser): Pick<AuthUser, 'sub' | 'role' | 'repos' | 'exp'> {
    return { sub: user.sub, role: user.role, repos: user.repos, exp: user.exp };
  }

  @Get('services')
  services(@CurrentUser() user: AuthUser): Promise<ServiceRow[]> {
    return db(() => this.store.services(user.repos));
  }

  @Get('incidents')
  async incidents(
    @CurrentUser() user: AuthUser,
    @Query('status') status: unknown,
    @Query('repo') repoRaw: unknown,
    @Query('limit') limitRaw: unknown,
  ): Promise<IncidentListRow[]> {
    if (status !== undefined && status !== 'open' && status !== 'resolved') {
      throw new BadRequestException('Invalid status');
    }
    const { repo, denied } = repoFilter(user, repoRaw);
    const limit = optionalLimit(limitRaw, 200, 1000);
    if (denied) return [];
    return db(() =>
      this.store.incidents({ status: (status as 'open' | 'resolved' | undefined) ?? null, repo, limit }, user.repos),
    );
  }

  @Get('incidents/:id')
  async incident(@CurrentUser() user: AuthUser, @Param('id') raw: string): Promise<IncidentDetail> {
    const id = parseId(raw, 'incident id');
    const found = await db(() => this.store.incident(id, user.repos));
    if (!found) throw new NotFoundException('Incident not found');
    return found;
  }

  @Post('incidents/:id/summarize')
  @Roles('admin')
  @HttpCode(HttpStatus.ACCEPTED)
  async summarize(
    @CurrentUser() user: AuthUser,
    @Param('id') raw: string,
  ): Promise<{ status: 'queued'; incidentId: string }> {
    const id = parseId(raw, 'incident id');
    const found = await db(() => this.store.incident(id, user.repos));
    if (!found) throw new NotFoundException('Incident not found');
    try {
      await this.enqueuer.requestSummary(id);
    } catch {
      // Fixed message: the underlying error may contain the Redis URL.
      throw new ServiceUnavailableException('Queue unavailable');
    }
    return { status: 'queued', incidentId: id };
  }

  @Get('deployments')
  async deployments(
    @CurrentUser() user: AuthUser,
    @Query('repo') repoRaw: unknown,
    @Query('from') fromRaw: unknown,
    @Query('to') toRaw: unknown,
    @Query('limit') limitRaw: unknown,
  ): Promise<DeploymentRow[]> {
    const { repo, denied } = repoFilter(user, repoRaw);
    const from = optionalDate(fromRaw, 'from');
    const to = optionalDate(toRaw, 'to');
    checkRange(from, to);
    const limit = optionalLimit(limitRaw, 500, 5000);
    if (denied) return [];
    return db(() => this.store.deployments({ repo, from, to, limit }, user.repos));
  }

  @Get('metrics')
  async metrics(
    @CurrentUser() user: AuthUser,
    @Query('service') serviceRaw: unknown,
    @Query('from') fromRaw: unknown,
    @Query('to') toRaw: unknown,
  ): Promise<{ from: string | null; to: string | null; bucketSeconds: number; points: MetricPoint[] }> {
    const service = optionalId(serviceRaw, 'service');
    let from = optionalDate(fromRaw, 'from');
    let to = optionalDate(toRaw, 'to');
    checkRange(from, to);
    if (to === null) {
      to = from
        ? new Date(from.getTime() + DEFAULT_METRIC_WINDOW_MS)
        : await db(() => this.store.latestMetricTime(service, user.repos));
    }
    if (to === null) return { from: null, to: null, bucketSeconds: RESOLUTION_S, points: [] };
    from ??= new Date(to.getTime() - DEFAULT_METRIC_WINDOW_MS);
    if (to.getTime() - from.getTime() > MAX_METRIC_RANGE_MS) {
      throw new BadRequestException('Range too large (max 31 days)');
    }
    const bucket = bucketSeconds(from, to);
    const f = from;
    const t = to;
    const points = await db(() => this.store.metrics({ service, from: f, to: t, bucketSeconds: bucket }, user.repos));
    return { from: from.toISOString(), to: to.toISOString(), bucketSeconds: bucket, points };
  }

  @Get('analytics')
  async analytics(
    @CurrentUser() user: AuthUser,
    @Query('repo') repoRaw: unknown,
    @Query('from') fromRaw: unknown,
    @Query('to') toRaw: unknown,
  ): Promise<Analytics> {
    const { repo, denied } = repoFilter(user, repoRaw);
    const from = optionalDate(fromRaw, 'from');
    const to = optionalDate(toRaw, 'to');
    checkRange(from, to);
    if (denied) {
      return computeAnalytics({ from, to, deployments: [], topSuspects: [], pullRequests: [], incidents: [] });
    }
    const input = await db(() => this.store.analyticsInput(repo, from, to, user.repos));
    return computeAnalytics(input);
  }

  @Get('dlq')
  deadLetters(@CurrentUser() user: AuthUser): Promise<DeadLetterRow[]> {
    return db(() => this.store.deadLetters(user.repos));
  }
}
