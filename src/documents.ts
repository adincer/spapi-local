import { gzipSync } from 'node:zlib';
import type { Context } from './context.ts';

/** Presigned links from the real API last five minutes, so these do too. */
export const LINK_LIFETIME_MS = 5 * 60_000;
export const DOCUMENTS_PATH = '/_local/documents/';

export interface StoredDocument {
  contentType: string;
  /** Base64, or undefined until the client uploads something. */
  content?: string;
  gzip?: boolean;
}

export function createDocument(
  { store }: Pick<Context, 'store'>,
  input: { contentType: string; content?: string; gzip?: boolean },
): string {
  const id = `amzn1.spdoc.local.${store.digits(18)}`;
  const document: StoredDocument = { contentType: input.contentType, gzip: input.gzip };
  if (input.content !== undefined) {
    const bytes = Buffer.from(input.content, 'utf8');
    document.content = (input.gzip ? gzipSync(bytes) : bytes).toString('base64');
  }
  store.put('document', id, document);
  return id;
}

export function documentLink(id: string, { origin, clock }: Pick<Context, 'origin' | 'clock'>): string {
  return `${origin}${DOCUMENTS_PATH}${id}?expires=${clock.now() + LINK_LIFETIME_MS}`;
}
