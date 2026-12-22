import { GitHubClient, GitHubError } from '../../src/auth/github-client';

/** Accepts one authorization code and returns a fixed user and repository list. */
export class FakeGitHubClient extends GitHubClient {
  validCode = 'good-code';
  user_ = { id: 4242, login: 'octo-dev' };
  repos: number[] = [900001];
  failAt: GitHubError['step'] | null = null;
  readonly exchanges: { code: string; codeVerifier: string; redirectUri: string }[] = [];

  async exchangeCode(input: { code: string; codeVerifier: string; redirectUri: string }): Promise<string> {
    this.exchanges.push(input);
    if (this.failAt === 'token' || input.code !== this.validCode) throw new GitHubError('token');
    return 'gho_fake_access_token';
  }

  async user(accessToken: string): Promise<{ id: number; login: string }> {
    if (this.failAt === 'user' || accessToken !== 'gho_fake_access_token') throw new GitHubError('user');
    return this.user_;
  }

  async repositoryIds(): Promise<number[]> {
    if (this.failAt === 'repos') throw new GitHubError('repos');
    return [...this.repos];
  }
}
