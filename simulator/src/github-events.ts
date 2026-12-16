import type { Change } from './changes';
import type { RepositoryConfig } from './config';
import type { Rng } from './rng';

export type GitHubEventName = 'pull_request' | 'push' | 'check_run' | 'deployment';

/** One webhook delivery: the X-GitHub-Event / X-GitHub-Delivery headers plus the JSON body. */
export interface SimEvent {
  delivery_id: string;
  event: GitHubEventName;
  occurred_at: string;
  payload: Record<string, unknown>;
}

export function iso(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** Stable numeric user id per login, so payloads look like real GitHub users. */
function userId(login: string): number {
  let h = 0;
  for (const c of login) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return 10_000_000 + (h % 80_000_000);
}

function user(login: string, type: 'User' | 'Bot' = 'User'): Record<string, unknown> {
  return { login, id: userId(login), type, html_url: `https://github.com/${login}` };
}

const DEPLOY_BOT = 'github-actions[bot]';

/**
 * Builds GitHub webhook payloads for each change: pull_request opened,
 * check_run completed (x3), pull_request closed (merged), push to main,
 * deployment created. Field names and nesting follow GitHub's webhook
 * payloads. `pull_request.files` is a simulator extension: GitHub's webhook
 * omits the file list (it comes from the "list PR files" API), so the
 * simulator embeds that API's shape here.
 */
export function buildEvents(rng: Rng, repo: RepositoryConfig, changes: Change[]): SimEvent[] {
  const [owner, name] = repo.full_name.split('/') as [string, string];
  const repository = {
    id: repo.github_id,
    name,
    full_name: repo.full_name,
    private: true,
    owner: { login: owner, id: userId(owner), type: 'Organization' },
    html_url: `https://github.com/${repo.full_name}`,
    default_branch: 'main',
  };
  const out: { ev: SimEvent; at: number; seq: number }[] = [];
  let seq = 0;
  const emit = (event: GitHubEventName, at: number, payload: Record<string, unknown>) => {
    out.push({ ev: { delivery_id: rng.guid(), event, occurred_at: iso(at), payload }, at, seq: seq++ });
  };

  let mainSha = rng.hex(40);
  const ordered = [...changes].sort((a, b) => a.mergedAt - b.mergedAt || a.prNumber - b.prNumber);
  for (const c of ordered) {
    const baseSha = mainSha;
    const additions = c.files.reduce((s, f) => s + f.additions, 0);
    const deletions = c.files.reduce((s, f) => s + f.deletions, 0);
    const pr = (state: 'open' | 'closed', at: number) => ({
      id: c.prId,
      number: c.prNumber,
      html_url: `https://github.com/${repo.full_name}/pull/${c.prNumber}`,
      state,
      title: c.title,
      body: `Automated simulator change ${c.key}.`,
      user: user(c.author),
      created_at: iso(c.openedAt),
      updated_at: iso(at),
      closed_at: state === 'closed' ? iso(c.mergedAt) : null,
      merged_at: state === 'closed' ? iso(c.mergedAt) : null,
      merged: state === 'closed',
      merged_by: state === 'closed' ? user(c.author) : null,
      merge_commit_sha: state === 'closed' ? c.mergeSha : null,
      head: { label: `${owner}:${c.branch}`, ref: c.branch, sha: c.headSha },
      base: { label: `${owner}:main`, ref: 'main', sha: baseSha },
      commits: 1,
      additions,
      deletions,
      changed_files: c.files.length,
      files: c.files.map((f) => ({ ...f, changes: f.additions + f.deletions })),
    });

    emit('pull_request', c.openedAt, {
      action: 'opened',
      number: c.prNumber,
      pull_request: pr('open', c.openedAt),
      repository,
      sender: user(c.author),
    });

    for (const check of c.checks) {
      emit('check_run', check.completedAt, {
        action: 'completed',
        check_run: {
          id: check.id,
          name: check.name,
          head_sha: c.headSha,
          status: 'completed',
          conclusion: check.conclusion,
          started_at: iso(check.startedAt),
          completed_at: iso(check.completedAt),
          output: { title: `${check.name} ${check.conclusion}`, summary: '' },
          check_suite: { id: check.id + 7, head_branch: c.branch, head_sha: c.headSha },
          app: { id: 15368, slug: 'github-actions', name: 'GitHub Actions' },
          pull_requests: [
            { id: c.prId, number: c.prNumber, head: { ref: c.branch, sha: c.headSha }, base: { ref: 'main', sha: baseSha } },
          ],
        },
        repository,
        sender: user(DEPLOY_BOT, 'Bot'),
      });
    }

    emit('pull_request', c.mergedAt, {
      action: 'closed',
      number: c.prNumber,
      pull_request: pr('closed', c.mergedAt),
      repository,
      sender: user(c.author),
    });

    const pushAt = c.mergedAt + 2000;
    const commit = (id: string, message: string, at: number) => ({
      id,
      tree_id: rng.hex(40),
      distinct: true,
      message,
      timestamp: iso(at),
      url: `https://github.com/${repo.full_name}/commit/${id}`,
      author: { name: c.author, email: `${c.author}@example.com`, username: c.author },
      committer: { name: 'GitHub', email: 'noreply@github.com', username: 'web-flow' },
      added: c.files.filter((f) => f.status === 'added').map((f) => f.filename),
      removed: [],
      modified: c.files.filter((f) => f.status === 'modified').map((f) => f.filename),
    });
    const headCommit = commit(c.mergeSha, `Merge pull request #${c.prNumber} from ${owner}/${c.branch}\n\n${c.title}`, c.mergedAt);
    emit('push', pushAt, {
      ref: 'refs/heads/main',
      before: baseSha,
      after: c.mergeSha,
      created: false,
      deleted: false,
      forced: false,
      compare: `https://github.com/${repo.full_name}/compare/${baseSha.slice(0, 12)}...${c.mergeSha.slice(0, 12)}`,
      commits: [commit(c.headSha, c.title, c.openedAt), headCommit],
      head_commit: headCommit,
      pusher: { name: c.author, email: `${c.author}@example.com` },
      repository,
      sender: user(c.author),
    });
    mainSha = c.mergeSha;

    emit('deployment', c.deployAt, {
      action: 'created',
      deployment: {
        id: c.deploymentId,
        sha: c.mergeSha,
        ref: 'main',
        task: 'deploy',
        payload: {},
        environment: 'production',
        description: `Deploy #${c.prNumber}`,
        creator: user(DEPLOY_BOT, 'Bot'),
        created_at: iso(c.deployAt),
        updated_at: iso(c.deployAt),
        statuses_url: `https://api.github.com/repos/${repo.full_name}/deployments/${c.deploymentId}/statuses`,
        repository_url: `https://api.github.com/repos/${repo.full_name}`,
      },
      repository,
      sender: user(DEPLOY_BOT, 'Bot'),
    });
  }

  return out.sort((a, b) => a.at - b.at || a.seq - b.seq).map((o) => o.ev);
}
