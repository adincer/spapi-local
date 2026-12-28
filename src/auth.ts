import { createHash, randomBytes } from 'node:crypto';
import type { Clock } from './clock.ts';
import { denied } from './errors.ts';

export const TOKEN_LIFETIME_SECONDS = 3600;

/**
 * Stands in for Login with Amazon. Tokens issued here expire after an hour of server
 * time. In lenient mode any other non-empty token is accepted too, so a client with a
 * hard-coded test token still works.
 */
export class Auth {
  private readonly expiry = new Map<string, number>();
  private readonly callers = new Map<string, string>();
  private readonly clock: Clock;
  private readonly strict: boolean;

  constructor(clock: Clock, strict: boolean) {
    this.clock = clock;
    this.strict = strict;
  }

  issue(prefix: string, caller: string): { token: string; expiresIn: number } {
    const token = `${prefix}|local-${randomBytes(24).toString('base64url')}`;
    this.expiry.set(token, this.clock.now() + TOKEN_LIFETIME_SECONDS * 1000);
    this.callers.set(token, caller);
    return { token, expiresIn: TOKEN_LIFETIME_SECONDS };
  }

  /** Returns a stable name for the caller, used to keep rate limits apart. */
  authenticate(token: string | undefined): string {
    if (!token) throw denied('Access token is missing in the request header.');
    const expiresAt = this.expiry.get(token);
    if (expiresAt === undefined) {
      if (this.strict) throw denied('The access token you provided is revoked, malformed or invalid.');
      return fingerprint(token);
    }
    if (this.clock.now() >= expiresAt) throw denied('The access token you provided has expired.');
    return this.callers.get(token)!;
  }

  /** Handles `POST /auth/o2/token`. */
  exchange(form: Record<string, unknown>): { status: number; body: unknown } {
    const text = (name: string) => (typeof form[name] === 'string' ? (form[name] as string) : '');
    const fail = (error: string, error_description: string) => ({ status: 400, body: { error, error_description } });
    if (!text('client_id') || !text('client_secret')) {
      return fail('invalid_request', 'The request is missing a required parameter : client_id or client_secret');
    }
    const grant = text('grant_type');
    if (grant === 'refresh_token') {
      const refreshToken = text('refresh_token');
      if (!refreshToken) return fail('invalid_request', 'The request is missing a required parameter : refresh_token');
      const { token, expiresIn } = this.issue('Atza', fingerprint(`${text('client_id')} ${refreshToken}`));
      return {
        status: 200,
        body: { access_token: token, refresh_token: refreshToken, token_type: 'bearer', expires_in: expiresIn },
      };
    }
    if (grant === 'client_credentials') {
      if (!text('scope')) return fail('invalid_scope', 'The request is missing a required parameter : scope');
      const { token, expiresIn } = this.issue('Atc', fingerprint(text('client_id')));
      return { status: 200, body: { access_token: token, token_type: 'bearer', expires_in: expiresIn } };
    }
    return fail('unsupported_grant_type', 'The authorization grant type is not supported by the authorization server');
  }

  reset(): void {
    this.expiry.clear();
    this.callers.clear();
  }
}

const fingerprint = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);
