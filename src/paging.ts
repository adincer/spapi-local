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

/** Cuts one page out of a list, using a token that is tied to the other parameters. */
export function paginate<T>(
  items: T[],
  options: { query: Record<string, any>; tokenName: string; pageSize: number; now: number; ignore?: string[] },
): { page: T[]; nextToken?: string } {
  const { query, tokenName, pageSize, now } = options;
  if (pageSize < 1) throw invalidInput('The page size must be at least 1.');
  const scope = scopeOf(query, [tokenName, ...(options.ignore ?? [])]);
  let offset = 0;
  if (query[tokenName]) {
    const token = decodeToken(query[tokenName], tokenName, now);
    if (token.scope !== scope) throw invalidInput(`Use the same parameters as the request that returned the ${tokenName}.`);
    offset = token.offset;
  }
  const end = offset + pageSize;
  return {
    page: items.slice(offset, end),
    ...(end < items.length && { nextToken: encodeToken({ offset: end, scope }) }),
  };
}
