import type { Task } from '../catch-up.ts';
import type { Context, Handlers } from '../context.ts';
import { createDocument, documentLink } from '../documents.ts';
import { invalidInput, notFound } from '../errors.ts';
import { notify, SELLER_ID } from '../notifications.ts';
import { paginate } from '../paging.ts';
import type { Json } from '../spec.ts';
import { OUTCOMES, statusOf, timing, type Job, type Outcome } from './jobs.ts';

type Base = Pick<Context, 'store' | 'clock'>;

/** What a Data Kiosk query returns. */
export interface QueryResult {
  /** Text to look for in a query, such as `salesAndTrafficByAsin`. Every query matches when absent. */
  match?: string;
  /** Written one per line, as Amazon does. */
  rows?: Json[];
  outcome?: Outcome;
}

type Query = Pick<Job, 'id' | 'created' | 'processingMs' | 'outcome' | 'finished' | 'cancelled'> & {
  query: string;
  documentId?: string;
};

const KIND = 'query';
const RETENTION_MS = 90 * 86_400_000;

export function setQueryResult(input: QueryResult, { store }: Pick<Base, 'store'>): void {
  const { match = '', rows, outcome } = input;
  const unknown = Object.keys(input).filter((name) => !['match', 'rows', 'outcome'].includes(name));
  if (unknown.length > 0) throw invalidInput(`Unknown field: ${unknown.join(', ')}.`);
  if (typeof match !== 'string') throw invalidInput('match must be text.');
  if (rows !== undefined && !Array.isArray(rows)) throw invalidInput('rows must be a list.');
  if (outcome !== undefined && !OUTCOMES.includes(outcome)) throw invalidInput(`outcome must be one of ${OUTCOMES.join(', ')}.`);
  // Set again, so the newest result is found first.
  store.delete('query-result', match);
  store.put('query-result', match, input);
}

const resultFor = (query: string, { store }: Base): QueryResult | undefined =>
  store.list<QueryResult>('query-result').reverse().find(({ match }) => !match || query.includes(match));

function finish(query: Query, at: number, base: Base): void {
  const { rows } = resultFor(query.query, base) ?? {};
  query.finished = true;
  // Without data there is no document, as with Amazon.
  if (query.outcome === 'DONE' && rows?.length) {
    query.documentId = createDocument(base, { contentType: 'application/x-ndjson', content: rows.map((row) => `${JSON.stringify(row)}\n`).join('') });
  } else if (query.outcome === 'FATAL') {
    const errors = [{ message: 'This query was told to fail by its result settings.' }];
    query.documentId = createDocument(base, { contentType: 'application/json', content: JSON.stringify({ errors }) });
  }
  base.store.put(KIND, query.id, query);
  announce(query, query.outcome, at, base);
}

function announce(query: Query, processingStatus: string, at: number, base: Base): void {
  const payload = {
    accountId: `amzn1.merchant.o.${SELLER_ID}`,
    queryId: query.id,
    query: query.query,
    processingStatus,
    ...documentField(processingStatus, query.documentId),
  };
  notify('DATA_KIOSK_QUERY_PROCESSING_FINISHED', payload, base, { at });
}

const documentField = (status: string, id: string | undefined) =>
  id && status === 'DONE' ? { dataDocumentId: id } : id && status === 'FATAL' ? { errorDocumentId: id } : {};

export const queryTasks = (base: Base): Task[] =>
  base.store
    .list<Query>(KIND)
    .filter((query) => !query.finished && !query.cancelled && query.outcome !== 'STUCK')
    .map((query) => {
      const due = query.created + query.processingMs;
      return { due, run: () => finish(query, due, base) };
    });

function find(id: string, { store }: Context): Query {
  const query = store.get<Query>(KIND, id);
  if (!query) throw notFound(`Query ${id} was not found.`);
  return query;
}

function view(query: Query, context: Context): Json {
  const status = statusOf(query, context.clock.now());
  return { queryId: query.id, query: query.query, ...timing(query, status, context), ...documentField(status, query.documentId) };
}

/** Finds mistakes that would make any GraphQL server refuse the query. Field names aren't checked. */
function checkQuery(query: string): void {
  if (query.length > 8000) throw invalidInput('The query must be at most 8,000 characters long.');
  const code = query.replace(/"(?:\\.|[^"\\])*"/g, '""').replace(/#.*/g, '');
  if (!/^\s*(query\b|\{)/.test(code)) throw invalidInput('The query must start with "query" or "{".');
  let depth = 0;
  for (const character of code) {
    if (character === '{') depth++;
    if (character === '}' && --depth < 0) break;
  }
  if (depth !== 0 || !code.includes('{')) throw invalidInput('The braces in the query are not balanced.');
}

export const dataKioskHandlers: Handlers = {
  'dataKiosk_2023-11-15.createQuery': ({ body }, context) => {
    checkQuery(body.query);
    const query: Query = {
      id: context.store.digits(12),
      query: body.query,
      created: context.clock.now(),
      processingMs: context.processingMs,
      outcome: resultFor(body.query, context)?.outcome ?? 'DONE',
    };
    context.store.put(KIND, query.id, query);
    return { status: 202, body: { queryId: query.id } };
  },
  'dataKiosk_2023-11-15.getQuery': ({ path }, context) => ({ status: 200, body: view(find(path.queryId!, context), context) }),
  'dataKiosk_2023-11-15.getQueries': ({ query }, context) => {
    const now = context.clock.now();
    const since = Math.max(query.createdSince ? Date.parse(query.createdSince) : 0, now - RETENTION_MS);
    const until = query.createdUntil ? Date.parse(query.createdUntil) : now;
    const found = context.store
      .list<Query>(KIND)
      .filter(
        (entry) =>
          entry.created >= since &&
          entry.created <= until &&
          (!query.processingStatuses || query.processingStatuses.includes(statusOf(entry, now))),
      )
      .reverse();
    if (query.pageSize > 100) throw invalidInput('pageSize must be at most 100.');
    const { page, nextToken } = paginate(found, { query, tokenName: 'paginationToken', pageSize: query.pageSize, now });
    return { status: 200, body: { queries: page.map((entry) => view(entry, context)), ...(nextToken && { pagination: { nextToken } }) } };
  },
  'dataKiosk_2023-11-15.cancelQuery': ({ path }, context) => {
    const query = find(path.queryId!, context);
    const status = statusOf(query, context.clock.now());
    if (status === 'CANCELLED') return { status: 204 };
    if (!['IN_QUEUE', 'IN_PROGRESS'].includes(status)) throw invalidInput(`This query can't be cancelled because it is ${status}.`);
    context.store.put(KIND, query.id, { ...query, cancelled: true });
    announce(query, 'CANCELLED', context.clock.now(), context);
    return { status: 204 };
  },
  'dataKiosk_2023-11-15.getDocument': ({ path }, context) => {
    const id = path.documentId!;
    if (!context.store.get('document', id)) throw notFound(`Document ${id} was not found.`);
    return { status: 200, body: { documentId: id, documentUrl: documentLink(id, context) } };
  },
};
