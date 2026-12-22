import { Controller, Get, Inject, Logger, NotFoundException, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig, GitHubOAuthConfig } from '../config/env';
import { AccessStore } from './access-store';
import { Public } from './decorators';
import { GitHubClient, GitHubError } from './github-client';
import { signSessionJwt } from './jwt';
import {
  checkLoginState,
  clearStateCookie,
  newLoginState,
  readCookie,
  STATE_COOKIE,
  stateCookie,
} from './oauth-state';

/** Error codes shown on the dashboard login page (`/login?error=<code>`). */
export type LoginErrorCode = 'denied' | 'state' | 'github' | 'server';

/**
 * GitHub OAuth (authorization code + PKCE) that ends by issuing DevFlow's JWT.
 *
 *  GET /auth/github/login     sets a signed state cookie, redirects to GitHub
 *  GET /auth/github/callback  checks state, exchanges the code, records the user
 *                             and their memberships, redirects to
 *                             <DASHBOARD_URL>/login/callback#token=<jwt>
 *
 * The JWT travels in the URL fragment, which browsers never send to a server
 * or put in a Referer. The GitHub access token is used only inside the callback
 * and is not stored or logged. Rate limited in configureApp.
 */
@Public()
@Controller('auth/github')
export class AuthController {
  private readonly logger = new Logger('Auth');

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly github: GitHubClient,
    private readonly access: AccessStore,
  ) {}

  @Get('login')
  login(@Res() res: Response): void {
    const oauth = this.oauth();
    const s = newLoginState(this.config.jwtSecret);
    const url = new URL('https://github.com/login/oauth/authorize');
    url.searchParams.set('client_id', oauth.clientId);
    url.searchParams.set('redirect_uri', oauth.callbackUrl);
    url.searchParams.set('scope', oauth.scopes);
    url.searchParams.set('state', s.state);
    url.searchParams.set('code_challenge', s.codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('allow_signup', 'false');
    res.setHeader('Set-Cookie', stateCookie(s.cookie, this.secure(oauth)));
    res.setHeader('Cache-Control', 'no-store');
    res.redirect(302, url.toString());
  }

  @Get('callback')
  async callback(
    @Req() req: Request,
    @Res() res: Response,
    @Query('code') code: unknown,
    @Query('state') state: unknown,
    @Query('error') error: unknown,
  ): Promise<void> {
    const oauth = this.oauth();
    res.setHeader('Set-Cookie', clearStateCookie(this.secure(oauth)));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const fail = (code: LoginErrorCode, outcome: string): void => {
      this.logger.warn(`outcome=${outcome}`);
      res.redirect(302, `${this.config.dashboardUrl}/login?error=${code}`);
    };
    if (error !== undefined) return fail('denied', 'github_denied');
    const verifier = checkLoginState(readCookie(req.headers.cookie, STATE_COOKIE), state, this.config.jwtSecret);
    if (verifier === null) return fail('state', 'bad_state');
    if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(code)) return fail('state', 'bad_code');

    try {
      const accessToken = await this.github.exchangeCode({ code, codeVerifier: verifier, redirectUri: oauth.callbackUrl });
      const user = await this.github.user(accessToken);
      const repoGithubIds = await this.github.repositoryIds(accessToken);
      const { userId, role } = await this.access.recordLogin({
        githubId: user.id,
        repoGithubIds,
        admin: oauth.adminIds.has(user.id),
      });
      const token = signSessionJwt({ uid: userId, login: user.login, role }, this.config.jwtSecret);
      this.logger.log(`outcome=login github_user=${user.id} user=${userId} role=${role}`);
      res.redirect(302, `${this.config.dashboardUrl}/login/callback#token=${token}`);
    } catch (err) {
      if (err instanceof GitHubError) return fail('github', `github_${err.step}_failed`);
      // Error name only: database errors can contain connection details.
      return fail('server', `error=${err instanceof Error ? err.name : typeof err}`);
    }
  }

  private oauth(): GitHubOAuthConfig {
    if (!this.config.githubOAuth) throw new NotFoundException('GitHub login is not configured');
    return this.config.githubOAuth;
  }

  private secure(oauth: GitHubOAuthConfig): boolean {
    return oauth.callbackUrl.startsWith('https://');
  }
}
