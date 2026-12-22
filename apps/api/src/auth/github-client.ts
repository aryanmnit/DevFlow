/** The GitHub calls the OAuth callback needs. Abstract class so tests can bind a fake. */
export abstract class GitHubClient {
  /** Exchanges an authorization code (with its PKCE verifier) for a user access token. */
  abstract exchangeCode(input: { code: string; codeVerifier: string; redirectUri: string }): Promise<string>;
  /** The authenticated user. */
  abstract user(accessToken: string): Promise<{ id: number; login: string }>;
  /** GitHub ids of repositories the user can access (owner, collaborator or organization member). */
  abstract repositoryIds(accessToken: string): Promise<number[]>;
}

/** Raised for any failed GitHub call. The message is fixed and never contains a token or a code. */
export class GitHubError extends Error {
  constructor(readonly step: 'token' | 'user' | 'repos') {
    super(`GitHub ${step} request failed`);
    this.name = 'GitHubError';
  }
}

const TIMEOUT_MS = 10_000;
/** 10 pages of 100: enough for any user DevFlow is meant for; the rest are ignored. */
const MAX_REPO_PAGES = 10;

export class HttpGitHubClient extends GitHubClient {
  constructor(
    private readonly clientId: string,
    private readonly clientSecret: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {
    super();
  }

  async exchangeCode(input: { code: string; codeVerifier: string; redirectUri: string }): Promise<string> {
    const body = await this.json('token', 'https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: this.clientId,
        client_secret: this.clientSecret,
        code: input.code,
        redirect_uri: input.redirectUri,
        code_verifier: input.codeVerifier,
      }),
    });
    const token = (body as { access_token?: unknown }).access_token;
    if (typeof token !== 'string' || token.length === 0) throw new GitHubError('token');
    return token;
  }

  async user(accessToken: string): Promise<{ id: number; login: string }> {
    const body = (await this.json('user', 'https://api.github.com/user', this.api(accessToken))) as Record<string, unknown>;
    if (typeof body.id !== 'number' || !Number.isSafeInteger(body.id) || body.id < 1) throw new GitHubError('user');
    if (typeof body.login !== 'string' || !/^[A-Za-z0-9-]{1,39}$/.test(body.login)) throw new GitHubError('user');
    return { id: body.id, login: body.login };
  }

  async repositoryIds(accessToken: string): Promise<number[]> {
    const ids: number[] = [];
    for (let page = 1; page <= MAX_REPO_PAGES; page++) {
      const url = `https://api.github.com/user/repos?per_page=100&page=${page}&affiliation=owner,collaborator,organization_member`;
      const body = await this.json('repos', url, this.api(accessToken));
      if (!Array.isArray(body)) throw new GitHubError('repos');
      for (const r of body) {
        const id = (r as { id?: unknown }).id;
        if (typeof id === 'number' && Number.isSafeInteger(id)) ids.push(id);
      }
      if (body.length < 100) break;
    }
    return ids;
  }

  private api(accessToken: string): RequestInit {
    return {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${accessToken}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'devflow',
      },
    };
  }

  private async json(step: GitHubError['step'], url: string, init: RequestInit): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetchFn(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error' });
    } catch {
      throw new GitHubError(step);
    }
    if (!res.ok) throw new GitHubError(step);
    try {
      return await res.json();
    } catch {
      throw new GitHubError(step);
    }
  }
}
