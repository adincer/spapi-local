import { invalidInput } from './errors.ts';

interface Token {
  offset: number;
  expires?: number;
  /** The request that produced the token, so a changed filter can be rejected. */
  scope: string;
}

export function encodeToken(token: Token): string {
  return Buffer.from(JSON.stringify(token)).toString('base64url');
}

export function decodeToken(text: string, name: string, now: number): Token {
  let token: Token;
  try {
    token = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
  } catch {
    throw invalidInput(`Invalid ${name}.`);
  }
  if (!Number.isInteger(token?.offset) || token.offset < 0 || typeof token.scope !== 'string') throw invalidInput(`Invalid ${name}.`);
  if (token.expires !== undefined && now >= token.expires) throw invalidInput(`The ${name} has expired.`);
  return token;
}

/** A stable description of the filters in a request, leaving out the named ones. */
export function scopeOf(query: Record<string, unknown>, ignore: string[]): string {
  return JSON.stringify(
    Object.entries(query)
      .filter(([name]) => !ignore.includes(name))
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  );
}
