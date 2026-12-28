import { createDocument, documentLink, type StoredDocument } from '../documents.ts';
import { invalidInput, notFound } from '../errors.ts';
import type { Context, Handlers } from '../context.ts';
import { applyListingsFeed } from '../listing-feed.ts';
import { notify, SELLER_ID } from '../notifications.ts';
import { decodeToken, encodeToken, scopeOf } from '../paging.ts';
import { requireDate } from '../validate.ts';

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
  /** Set once the outcome has been produced, which happens on the first request after it is due. */
  finished?: boolean;
  cancelled?: boolean;
  resultDocumentId?: string;
  dataStartTime?: string;
  dataEndTime?: string;
  scheduleId?: string;
  /** For feeds: the document to read. */
  inputDocumentId?: string;
}

type Kind = 'report' | 'feed';
type Base = Pick<Context, 'store' | 'clock'>;

interface Schedule {
  id: string;
  type: string;
  marketplaceIds: string[];
  period: string;
  next: number;
  options?: Record<string, string>;
}

const RETENTION_MS = 90 * 86_400_000;

/** Status follows from the server time: queued for half the processing time, then in progress. */
function statusOf(job: Job, now: number): string {
  if (job.cancelled) return 'CANCELLED';
  const age = now - job.created;
  if (job.finished) return job.outcome;
  return age < job.processingMs / 2 ? 'IN_QUEUE' : 'IN_PROGRESS';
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

const PENDING = 'pending-job';

function createJob(kind: Kind, input: Omit<Job, 'id' | 'outcome'>, { store }: Base): Job {
  const outcome = store.get<JobTemplate>(`${kind}-template`, input.type)?.outcome ?? 'DONE';
  const job: Job = { id: store.digits(12), ...input, outcome };
  store.put(kind, job.id, job);
  if (outcome !== 'STUCK') store.put(PENDING, `${kind}:${job.id}`, { kind, id: job.id, due: job.created + job.processingMs });
  return job;
}

/** Produces the result of a job whose time has come. */
function finishJob(kind: Kind, id: string, at: number, base: Base): void {
  const { store } = base;
  store.delete(PENDING, `${kind}:${id}`);
  const job = store.get<Job>(kind, id)!;
  const template = store.get<JobTemplate>(`${kind}-template`, job.type);
  let content = template?.content;
  if (job.outcome === 'DONE' && content === undefined) {
    content = kind === 'report' ? `spapi-local\tplaceholder for ${job.type}\n` : feedResult(job, at, base);
    if (content === undefined) job.outcome = 'FATAL';
  }
  if (job.outcome === 'DONE') {
    const contentType = kind === 'report' ? 'text/tab-separated-values; charset=UTF-8' : 'application/json; charset=UTF-8';
    job.resultDocumentId = createDocument(base, {
      contentType: template?.contentType ?? contentType,
      content,
      gzip: template?.gzip,
    });
  }
  job.finished = true;
  store.put(kind, id, job);
  announce(kind, job, job.outcome, at, base);
}

/** Applies a listings feed. Any other feed is reported as accepted. Undefined means the feed can't be read. */
function feedResult(job: Job, at: number, base: Base): string | undefined {
  const input = base.store.get<StoredDocument>('document', job.inputDocumentId!);
  const text = Buffer.from(input?.content ?? '', 'base64').toString('utf8');
  if (job.type === 'JSON_LISTINGS_FEED') {
    const report = applyListingsFeed(text, job.id, job.marketplaceIds, base, at);
    return report && JSON.stringify(report);
  }
  return JSON.stringify({
    header: { sellerId: SELLER_ID, version: '2.0', feedId: job.id },
    issues: [],
    summary: { errors: 0, warnings: 0, messagesProcessed: 0, messagesAccepted: 0, messagesInvalid: 0 },
  });
}

function announce(kind: Kind, job: Job, processingStatus: string, at: number, base: Base): void {
  const common = { sellerId: SELLER_ID, accountId: `amzn1.merchant.o.${SELLER_ID}` };
  const documentId = processingStatus === 'DONE' ? job.resultDocumentId : undefined;
  if (kind === 'report') {
    const event = { ...common, reportId: job.id, reportType: job.type, processingStatus, ...(documentId && { reportDocumentId: documentId }) };
    notify('REPORT_PROCESSING_FINISHED', { reportProcessingFinishedNotification: event }, base, { at });
  } else {
    const event = { ...common, feedId: job.id, feedType: job.type, processingStatus, ...(documentId && { resultFeedDocumentId: documentId }) };
    notify('FEED_PROCESSING_FINISHED', { feedProcessingFinishedNotification: event }, base, { at });
  }
}

const UNITS = { D: 86_400_000, H: 3_600_000, M: 60_000 };

/** Adds a schedule period such as PT15M, P7D or P1M. */
function addPeriod(at: number, period: string, times = 1): number {
  if (period === 'P1M') {
    const date = new Date(at);
    const day = date.getUTCDate();
    date.setUTCDate(1);
    date.setUTCMonth(date.getUTCMonth() + times);
    const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
    return date.setUTCDate(Math.min(day, lastDay));
  }
  const match = /^PT?(\d+)([DHM])$/.exec(period)!;
  return at + times * Number(match[1]) * UNITS[match[2] as keyof typeof UNITS];
}

/** After a very long jump of the clock, only this many of a schedule's latest reports are created. */
const MAX_CATCH_UP = 500;

/**
 * Does everything that has come due since the last request, in the order it would
 * have happened: scheduled reports start, and reports and feeds finish.
 */
export function catchUp(base: Base, processingMs: number): void {
  const { store, clock } = base;
  const now = clock.now();
  for (const schedule of store.list<Schedule>('report-schedule')) {
    const step = addPeriod(schedule.next, schedule.period) - schedule.next;
    const skip = Math.floor((now - schedule.next) / step) - MAX_CATCH_UP;
    if (skip > 0) store.put('report-schedule', schedule.id, { ...schedule, next: addPeriod(schedule.next, schedule.period, skip) });
  }
  for (;;) {
    const jobs = store.list<{ kind: Kind; id: string; due: number }>(PENDING).map((job) => ({
      due: job.due,
      run: () => finishJob(job.kind, job.id, job.due, base),
    }));
    const schedules = store.list<Schedule>('report-schedule').map((schedule) => ({
      due: schedule.next,
      run: () => runSchedule(schedule, processingMs, base),
    }));
    const ready = [...jobs, ...schedules].filter((task) => task.due <= now);
    if (ready.length === 0) return;
    ready.reduce((first, task) => (task.due < first.due ? task : first)).run();
  }
}

function runSchedule(schedule: Schedule, processingMs: number, base: Base): void {
  const { id, type, marketplaceIds, period, next } = schedule;
  const dataEndTime = base.clock.iso(next);
  const dataStartTime = base.clock.iso(addPeriod(next, period, -1));
  createJob('report', { type, marketplaceIds, created: next, processingMs, dataStartTime, dataEndTime, scheduleId: id }, base);
  base.store.put('report-schedule', id, { ...schedule, next: addPeriod(next, period) });
}

function findSchedule(id: string, { store }: Context): Schedule {
  const schedule = store.get<Schedule>('report-schedule', id);
  if (!schedule) throw notFound(`The report schedule ${id} was not found.`);
  return schedule;
}

const scheduleView = (schedule: Schedule, { clock }: Context) => ({
  reportScheduleId: schedule.id,
  reportType: schedule.type,
  marketplaceIds: schedule.marketplaceIds,
  ...(schedule.options && { reportOptions: schedule.options }),
  period: schedule.period,
  nextReportCreationTime: clock.iso(schedule.next),
});

function findJob(kind: Kind, id: string, { store }: Context): Job {
  const job = store.get<Job>(kind, id);
  if (!job) throw notFound(`The ${kind} ${id} was not found.`);
  return job;
}

function cancelJob(kind: Kind, id: string, context: Context) {
  const job = findJob(kind, id, context);
  const status = statusOf(job, context.clock.now());
  if (status !== 'IN_QUEUE') throw invalidInput(`Only IN_QUEUE ${kind}s can be cancelled. This one is ${status}.`);
  context.store.put(kind, id, { ...job, cancelled: true });
  context.store.delete(PENDING, `${kind}:${id}`);
  announce(kind, job, 'CANCELLED', context.clock.now(), context);
  return { status: 200 };
}

function listJobs(kind: Kind, typesParam: string, sent: string[], query: Record<string, any>, context: Context) {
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
    ...(job.scheduleId && { reportScheduleId: job.scheduleId }),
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
  'reports_2021-06-30.createReport': ({ body }, context) => {
    const { reportType: type, marketplaceIds, dataStartTime, dataEndTime } = body;
    const input = { type, marketplaceIds, dataStartTime, dataEndTime, created: context.clock.now(), processingMs: context.processingMs };
    return { status: 202, body: { reportId: createJob('report', input, context).id } };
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

  'reports_2021-06-30.createReportSchedule': ({ body }, context) => {
    const { store, clock } = context;
    const now = clock.now();
    const next = body.nextReportCreationTime ? requireDate('nextReportCreationTime', body.nextReportCreationTime) : addPeriod(now, body.period);
    if (next < now) throw invalidInput('nextReportCreationTime must be in the future.');
    const sameTarget = (schedule: Schedule) =>
      schedule.type === body.reportType && [...schedule.marketplaceIds].sort().join() === [...body.marketplaceIds].sort().join();
    for (const schedule of store.list<Schedule>('report-schedule').filter(sameTarget)) store.delete('report-schedule', schedule.id);
    const schedule: Schedule = {
      id: store.digits(12),
      type: body.reportType,
      marketplaceIds: body.marketplaceIds,
      period: body.period,
      next,
      options: body.reportOptions,
    };
    store.put('report-schedule', schedule.id, schedule);
    return { status: 201, body: { reportScheduleId: schedule.id } };
  },
  'reports_2021-06-30.getReportSchedules': ({ query }, context) => {
    const found = context.store.list<Schedule>('report-schedule').filter((schedule) => query.reportTypes.includes(schedule.type));
    return { status: 200, body: { reportSchedules: found.map((schedule) => scheduleView(schedule, context)) } };
  },
  'reports_2021-06-30.getReportSchedule': ({ path }, context) => ({
    status: 200,
    body: scheduleView(findSchedule(path.reportScheduleId!, context), context),
  }),
  'reports_2021-06-30.cancelReportSchedule': ({ path }, context) => {
    findSchedule(path.reportScheduleId!, context);
    context.store.delete('report-schedule', path.reportScheduleId!);
    return { status: 200 };
  },

  'feeds_2021-06-30.createFeedDocument': ({ body }, context) => {
    const id = createDocument(context, { contentType: body.contentType });
    return { status: 201, body: { feedDocumentId: id, url: documentLink(id, context) } };
  },
  'feeds_2021-06-30.createFeed': ({ body }, context) => {
    const { feedType: type, marketplaceIds, inputFeedDocumentId: inputDocumentId } = body;
    const document = context.store.get<StoredDocument>('document', inputDocumentId);
    if (!document) throw invalidInput(`The feed document ${inputDocumentId} was not found.`);
    if (document.content === undefined) throw invalidInput('Upload the feed document before calling createFeed.');
    const input = { type, marketplaceIds, inputDocumentId, created: context.clock.now(), processingMs: context.processingMs };
    return { status: 202, body: { feedId: createJob('feed', input, context).id } };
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
