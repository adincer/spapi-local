import { createDocument, documentLink, type StoredDocument } from '../documents.ts';
import { invalidInput, notFound } from '../errors.ts';
import type { Context, Handlers, HandlerRequest } from '../context.ts';
import { decodeToken, encodeToken, scopeOf } from '../paging.ts';

export const OUTCOMES = ['DONE', 'FATAL', 'CANCELLED', 'STUCK'] as const;
export type Outcome = (typeof OUTCOMES)[number];

/** Decides what the next reports or feeds of one type do. */
export interface JobTemplate {
  type: string;
  content?: string;
  contentType?: string;
  outcome?: Outcome;
  gzip?: boolean;
}

interface Job {
  id: string;
  type: string;
  marketplaceIds: string[];
  created: number;
  processingMs: number;
  outcome: Outcome;
  cancelled?: boolean;
  resultDocumentId?: string;
  dataStartTime?: string;
  dataEndTime?: string;
}

const RETENTION_MS = 90 * 86_400_000;

/** Status follows from the server time: queued for half the processing time, then in progress. */
function statusOf(job: Job, now: number): string {
  if (job.cancelled) return 'CANCELLED';
  const age = now - job.created;
  if (age < job.processingMs / 2) return 'IN_QUEUE';
  if (age < job.processingMs || job.outcome === 'STUCK') return 'IN_PROGRESS';
  return job.outcome;
}

function timing(job: Job, status: string, { clock }: Context) {
  const started = status !== 'IN_QUEUE' && !job.cancelled;
  return {
    createdTime: clock.iso(job.created),
    processingStatus: status,
    ...(started && { processingStartTime: clock.iso(job.created + job.processingMs / 2) }),
    ...(started && status !== 'IN_PROGRESS' && { processingEndTime: clock.iso(job.created + job.processingMs) }),
  };
}

function createJob(kind: 'report' | 'feed', request: HandlerRequest, context: Context, type: string, resultDocumentId: string, template?: JobTemplate): Job {
  const job: Job = {
    id: context.store.digits(12),
    type,
    marketplaceIds: request.body.marketplaceIds,
    created: context.clock.now(),
    processingMs: context.processingMs,
    outcome: template?.outcome ?? 'DONE',
    resultDocumentId,
    dataStartTime: request.body.dataStartTime,
    dataEndTime: request.body.dataEndTime,
  };
  context.store.put(kind, job.id, job);
  return job;
}

function findJob(kind: 'report' | 'feed', id: string, { store }: Context): Job {
  const job = store.get<Job>(kind, id);
  if (!job) throw notFound(`The ${kind} ${id} was not found.`);
  return job;
}

function cancelJob(kind: 'report' | 'feed', id: string, context: Context) {
  const job = findJob(kind, id, context);
  const status = statusOf(job, context.clock.now());
  if (status !== 'IN_QUEUE') throw invalidInput(`Only IN_QUEUE ${kind}s can be cancelled. This one is ${status}.`);
  context.store.put(kind, id, { ...job, cancelled: true });
  return { status: 200 };
}

function listJobs(kind: 'report' | 'feed', typesParam: string, sent: string[], query: Record<string, any>, context: Context) {
  const now = context.clock.now();
  let filters = query;
  let offset = 0;
  if (query.nextToken) {
    if (sent.some((name) => name !== 'nextToken')) throw invalidInput("nextToken can't be used with any other parameter.");
    const token = decodeToken(query.nextToken, 'nextToken', now);
    filters = Object.fromEntries(JSON.parse(token.scope));
    offset = token.offset;
  } else if (!query[typesParam]) {
    throw invalidInput(`Either ${typesParam} or nextToken is required.`);
  }
  const since = Math.max(filters.createdSince ? Date.parse(filters.createdSince) : 0, now - RETENTION_MS);
  const until = filters.createdUntil ? Date.parse(filters.createdUntil) : now;
  const jobs = context.store
    .list<Job>(kind)
    .filter(
      (job) =>
        filters[typesParam].includes(job.type) &&
        job.created >= since &&
        job.created <= until &&
        (!filters.marketplaceIds || job.marketplaceIds.some((id) => filters.marketplaceIds.includes(id))) &&
        (!filters.processingStatuses || filters.processingStatuses.includes(statusOf(job, now))),
    )
    .sort((a, b) => b.created - a.created || (a.id < b.id ? 1 : -1));
  const end = offset + filters.pageSize;
  const scope = scopeOf(filters, []);
  return {
    jobs: jobs.slice(offset, end),
    paging: end < jobs.length ? { nextToken: encodeToken({ offset: end, scope }) } : {},
  };
}

function reportView(job: Job, context: Context) {
  const status = statusOf(job, context.clock.now());
  return {
    reportId: job.id,
    reportType: job.type,
    marketplaceIds: job.marketplaceIds,
    ...(job.dataStartTime && { dataStartTime: job.dataStartTime }),
    ...(job.dataEndTime && { dataEndTime: job.dataEndTime }),
    ...timing(job, status, context),
    ...(status === 'DONE' && { reportDocumentId: job.resultDocumentId }),
  };
}

function feedView(job: Job, context: Context) {
  const status = statusOf(job, context.clock.now());
  return {
    feedId: job.id,
    feedType: job.type,
    marketplaceIds: job.marketplaceIds,
    ...timing(job, status, context),
    ...(status === 'DONE' && { resultFeedDocumentId: job.resultDocumentId }),
  };
}

function documentView(idField: string, id: string, context: Context) {
  const document = context.store.get<StoredDocument>('document', id);
  if (!document) throw notFound(`The document ${id} was not found.`);
  return {
    status: 200,
    body: { [idField]: id, url: documentLink(id, context), ...(document.gzip && { compressionAlgorithm: 'GZIP' }) },
  };
}

export const jobHandlers: Handlers = {
  'reports_2021-06-30.createReport': (request, context) => {
    const type = request.body.reportType;
    const template = context.store.get<JobTemplate>('report-template', type);
    const documentId = createDocument(context, {
      contentType: template?.contentType ?? 'text/tab-separated-values; charset=UTF-8',
      content: template?.content ?? `spapi-local\tplaceholder for ${type}\n`,
      gzip: template?.gzip,
    });
    return { status: 202, body: { reportId: createJob('report', request, context, type, documentId, template).id } };
  },
  'reports_2021-06-30.getReport': ({ path }, context) => ({
    status: 200,
    body: reportView(findJob('report', path.reportId!, context), context),
  }),
  'reports_2021-06-30.getReports': ({ query, sent }, context) => {
    const { jobs, paging } = listJobs('report', 'reportTypes', sent, query, context);
    return { status: 200, body: { reports: jobs.map((job) => reportView(job, context)), ...paging } };
  },
  'reports_2021-06-30.cancelReport': ({ path }, context) => cancelJob('report', path.reportId!, context),
  'reports_2021-06-30.getReportDocument': ({ path }, context) =>
    documentView('reportDocumentId', path.reportDocumentId!, context),

  'feeds_2021-06-30.createFeedDocument': ({ body }, context) => {
    const id = createDocument(context, { contentType: body.contentType });
    return { status: 201, body: { feedDocumentId: id, url: documentLink(id, context) } };
  },
  'feeds_2021-06-30.createFeed': (request, context) => {
    const { feedType, inputFeedDocumentId } = request.body;
    const input = context.store.get<StoredDocument>('document', inputFeedDocumentId);
    if (!input) throw invalidInput(`The feed document ${inputFeedDocumentId} was not found.`);
    if (input.content === undefined) throw invalidInput('Upload the feed document before calling createFeed.');
    const template = context.store.get<JobTemplate>('feed-template', feedType);
    const documentId = createDocument(context, {
      contentType: template?.contentType ?? 'application/json; charset=UTF-8',
      content: template?.content ?? defaultFeedResult(Buffer.from(input.content, 'base64').toString('utf8')),
      gzip: template?.gzip,
    });
    return { status: 202, body: { feedId: createJob('feed', request, context, feedType, documentId, template).id } };
  },
  'feeds_2021-06-30.getFeed': ({ path }, context) => ({
    status: 200,
    body: feedView(findJob('feed', path.feedId!, context), context),
  }),
  'feeds_2021-06-30.getFeeds': ({ query, sent }, context) => {
    const { jobs, paging } = listJobs('feed', 'feedTypes', sent, query, context);
    return { status: 200, body: { feeds: jobs.map((job) => feedView(job, context)), ...paging } };
  },
  'feeds_2021-06-30.cancelFeed': ({ path }, context) => cancelJob('feed', path.feedId!, context),
  'feeds_2021-06-30.getFeedDocument': ({ path }, context) =>
    documentView('feedDocumentId', path.feedDocumentId!, context),
};

/** Reports every message as accepted. Use a feed template to test rejected ones. */
function defaultFeedResult(input: string): string {
  let messages = 0;
  let sellerId = '';
  try {
    const parsed = JSON.parse(input);
    messages = Array.isArray(parsed?.messages) ? parsed.messages.length : 0;
    sellerId = String(parsed?.header?.sellerId ?? '');
  } catch {
    // Not a JSON feed, so there are no messages to count.
  }
  return JSON.stringify({
    header: { sellerId, version: '2.0', feedId: '' },
    issues: [],
    summary: { errors: 0, warnings: 0, messagesProcessed: messages, messagesAccepted: messages, messagesInvalid: 0 },
  });
}
