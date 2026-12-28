import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { handleAdmin } from './admin.ts';
import { Auth } from './auth.ts';
import { catchUp } from './catch-up.ts';
import { Clock } from './clock.ts';
import { DOCUMENTS_PATH, type StoredDocument } from './documents.ts';
import { ApiError, denied, internalFailure, invalidInput, notFound, throttled, unavailable, type ApiErrorItem } from './errors.ts';
import { Examples } from './examples.ts';
import { Faults, type Fault } from './faults.ts';
import { handlers } from './handlers/index.ts';
import { placeOrder, setOrderStatus, type NewOrder } from './handlers/orders.ts';
import type { JobTemplate } from './handlers/jobs.ts';
import { addRestriction, clearRestrictions, type NewRestriction } from './handlers/catalog.ts';
import { setQueryResult, type QueryResult } from './handlers/data-kiosk.ts';
import { putListing } from './handlers/listings.ts';
import type { SentMessage } from './handlers/messaging.ts';
import { addTransaction, setFinanceSettings, type FinanceSettings, type NewTransaction } from './ledger.ts';
import { clearDeliveries, deliveriesOf, notify, SELLER_ID, type Delivery } from './notifications.ts';
import { setProduct, type NewProduct, type Product } from './products.ts';
import { setProductType, type NewProductType } from './product-types.ts';
import { marketplace } from './marketplaces.ts';
import { RateLimiter } from './ratelimit.ts';
import { Router } from './router.ts';
import { seedOrders } from './seed.ts';
import { setDeliveryOutcome, type DeliveryOutcome } from './shipments.ts';
import { loadSpec, type Operation, type Spec } from './spec.ts';
import { Store } from './store.ts';
import { unknownQueryParams, Validator } from './validate.ts';

export interface Options {
  /** 0 picks a free port. */
  port?: number;
  host?: string;
  /** SQLite file for keeping data between runs. Memory only when absent. */
  db?: string;
  /** Same seed, same ids. */
  seed?: string;
  /** Sample orders to create in an empty store. */
  orders?: number;
  /** Freezes the clock here. It then moves only when told to. */
  now?: string | number | Date;
  /** false turns limits off. A number multiplies the refill rate. */
  rateLimits?: boolean | number;
  /** Reject access tokens that this server didn't issue. */
  strictAuth?: boolean;
  /** How long reports and feeds take to finish. */
  processingMs?: number;
  modelsDir?: string;
  /** Address to put in document links, when clients reach the server by another name. */
  publicUrl?: string;
}

export interface RequestRecord {
  time: string;
  method: string;
  path: string;
  operation?: string;
  status: number;
  fault?: string;
}

const API_BODY_LIMIT = 10 * 1024 * 1024;
const DOCUMENT_BODY_LIMIT = 100 * 1024 * 1024;
const LOG_LIMIT = 1000;

export class SpapiLocal {
  readonly spec: Spec;
  readonly validator: Validator;
  readonly clock: Clock;
  readonly faults = new Faults();
  readonly requests: RequestRecord[] = [];
  private readonly auth: Auth;
  private readonly examples: Examples;
  private readonly limiter: RateLimiter | undefined;
  private readonly options: Options;
  private readonly router: Router;
  private readonly store: Store;
  private readonly server: Server;

  constructor(options: Options = {}) {
    this.options = options;
    this.spec = loadSpec(options.modelsDir);
    this.router = new Router(this.spec.operations);
    this.validator = new Validator(this.spec);
    this.examples = new Examples(this.spec, this.validator);
    this.clock = new Clock(options.now);
    this.auth = new Auth(this.clock, options.strictAuth ?? false);
    const limits = options.rateLimits ?? true;
    if (typeof limits === 'number' && !(limits > 0)) throw new Error('rateLimits must be true, false or a number above 0.');
    if (limits !== false) this.limiter = new RateLimiter(this.clock, limits === true ? 1 : limits);
    this.store = new Store({ seed: options.seed ?? 'spapi-local', file: options.db });
    this.seed();
    this.server = createServer((request, response) => {
      this.handle(request, response).catch((error) => {
        console.error(error);
        if (response.headersSent) response.destroy();
        else send(response, 500, { errors: internalFailure().errors });
      });
    });
  }

  private seed(): void {
    if (this.store.get('meta', 'seeded')) return;
    seedOrders(this.options.orders ?? 0, this);
    this.store.put('meta', 'seeded', true);
  }

  async start(): Promise<this> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.options.port ?? 0, this.options.host ?? '127.0.0.1', () => {
        this.server.off('error', reject);
        resolve();
      });
    });
    return this;
  }

  async stop(): Promise<void> {
    if (this.server.listening) {
      await new Promise<void>((resolve) => {
        this.server.close(() => resolve());
        this.server.closeAllConnections();
      });
    }
    this.store.close();
  }

  /** Base URL to give your client, for example `http://127.0.0.1:4000`. */
  get url(): string {
    const { address, port, family } = this.server.address() as AddressInfo;
    const host = address === '0.0.0.0' || address === '::' ? 'localhost' : family === 'IPv6' ? `[${address}]` : address;
    return `http://${host}:${port}`;
  }

  /**
   * On loopback the server knows its own address, which matters because some clients
   * send a mangled Host header for http:// endpoints. Elsewhere, such as in Docker,
   * only the client knows which name it used.
   */
  private originFor(request: IncomingMessage): string {
    if (this.options.publicUrl) return this.options.publicUrl.replace(/\/$/, '');
    const { address } = this.server.address() as AddressInfo;
    const loopback = address === '::1' || address.startsWith('127.');
    return loopback || !request.headers.host ? this.url : `http://${request.headers.host}`;
  }

  // The same controls the /_local endpoints offer, for tests written in JavaScript.

  placeOrder(order: NewOrder = {}) {
    return placeOrder(order, { store: this.store, clock: this.clock });
  }

  setOrderStatus(orderId: string, status: string) {
    return setOrderStatus(orderId, status, { store: this.store, clock: this.clock });
  }

  setReport(template: JobTemplate): void {
    this.store.put('report-template', template.type, template);
  }

  setFeed(template: JobTemplate): void {
    this.store.put('feed-template', template.type, template);
  }

  /** Sets what Data Kiosk queries return. */
  setQueryResult(result: QueryResult): void {
    setQueryResult(result, { store: this.store });
  }

  /** Chooses how the journey of a parcel ends, such as `Lost`. */
  setDeliveryOutcome(trackingId: string, outcome: DeliveryOutcome): void {
    setDeliveryOutcome(trackingId, outcome, { store: this.store });
  }

  /** Sets fee rates and payout timing. Fees apply to shipments from now on. */
  setFinance(settings: Partial<FinanceSettings>): FinanceSettings {
    return setFinanceSettings(settings, { store: this.store });
  }

  /** Adds a refund, charge or adjustment to the seller's account. */
  addTransaction(transaction: NewTransaction) {
    return addTransaction(transaction, { store: this.store, clock: this.clock });
  }

  /** Adds a product to the catalog, with other sellers' offers if you like, or changes one. */
  setProduct(product: NewProduct): Product {
    return setProduct(product, { store: this.store });
  }

  /** Makes getListingsRestrictions report a restriction. */
  addRestriction(restriction: NewRestriction): void {
    addRestriction(restriction, { store: this.store });
  }

  clearRestrictions(): void {
    clearRestrictions({ store: this.store });
  }

  /** Sets the rules that listings of a product type must follow. */
  setProductType(type: NewProductType): void {
    setProductType(type, { store: this.store });
  }

  /** Creates or replaces a listing of the mock's own seller. */
  putListing(sku: string, input: { marketplaceId: string; title: string; price: number; quantity: number; productType?: string }): void {
    const { marketplaceId, title, price, quantity, productType = 'PRODUCT' } = input;
    const { currency } = marketplace(marketplaceId);
    const attributes = {
      item_name: [{ value: title, marketplace_id: marketplaceId }],
      condition_type: [{ value: 'new_new', marketplace_id: marketplaceId }],
      purchasable_offer: [{ currency, our_price: [{ schedule: [{ value_with_tax: price }] }], marketplace_id: marketplaceId }],
      fulfillment_availability: [{ fulfillment_channel_code: 'DEFAULT', quantity }],
    };
    const id = { sellerId: SELLER_ID, sku };
    const { issues } = putListing(id, { productType, marketplaceIds: [marketplaceId], attributes }, { store: this.store, clock: this.clock });
    if (issues.length > 0) throw invalidInput(issues.map((issue) => issue.message).join(' '));
  }

  /** Notifications sent to your destinations, oldest first. */
  get notifications(): Delivery[] {
    this.catchUp();
    return deliveriesOf({ store: this.store });
  }

  clearNotifications(): void {
    clearDeliveries({ store: this.store });
  }

  /** Sends any notification to its subscribers. Without a payload it sends Amazon's example. Returns how many there were. */
  notify(type: string, payload?: Record<string, unknown>): number {
    return notify(type, payload, { store: this.store, clock: this.clock });
  }

  /** Buyer messages and review requests that were sent, oldest first. */
  get messages(): SentMessage[] {
    return this.store.list('message');
  }

  /** Time only counts when someone looks, so this runs before every request. */
  private catchUp(): void {
    catchUp({ store: this.store, clock: this.clock }, this.processingMs);
  }

  private get processingMs(): number {
    return this.options.processingMs ?? 3000;
  }

  addFault(fault: Omit<Fault, 'operation'> & { operation?: string }): void {
    this.faults.add({ operation: '*', ...fault });
  }

  /** Forgets everything and creates the sample orders again. */
  reset(): void {
    this.store.clear();
    this.faults.clear();
    this.auth.reset();
    this.limiter?.reset();
    this.clock.reset();
    this.requests.length = 0;
    this.seed();
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const path = url.pathname;
    if (path.startsWith(DOCUMENTS_PATH)) return this.handleDocument(request, response, url);
    if (path === '/_local' || path.startsWith('/_local/')) {
      return handleAdmin(this, request.method ?? 'GET', path, () => readJson(request), (status, body) => send(response, status, body));
    }
    if (path === '/auth/o2/token' && request.method === 'POST') {
      const { status, body } = this.auth.exchange(await readForm(request));
      return send(response, status, body);
    }
    await this.handleApi(request, response, url);
  }

  private async handleApi(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    const method = request.method ?? 'GET';
    const record: RequestRecord = { time: this.clock.iso(), method, path: url.pathname + url.search, status: 0 };
    this.requests.push(record);
    if (this.requests.length > LOG_LIMIT) this.requests.shift();
    const reply = (status: number, body?: unknown, headers: Record<string, string> = {}) => {
      record.status = status;
      send(response, status, body, { 'x-amzn-RequestId': randomUUID(), ...headers });
    };

    const route = this.router.match(method, url.pathname);
    if (!route) {
      const others = this.router.methodsFor(url.pathname);
      const hint = others.length > 0 ? `This path supports ${others.join(', ')}.` : 'No SP-API model defines this path.';
      return reply(404, { errors: [{ code: 'NotFound', message: `Unknown operation: ${method} ${url.pathname}`, details: hint }] });
    }
    const { operation, pathParams } = route;
    record.operation = operation.key;
    const headers: Record<string, string> = {};
    const warnings: string[] = [];

    try {
      const caller = this.auth.authenticate(header(request, 'x-amz-access-token'));
      const fault = this.faults.next(operation);
      if (fault) {
        record.fault = fault.type;
        if (fault.type === 'disconnect') return void response.destroy();
        if (fault.type === 'latency') await sleep(fault.delayMs ?? 0);
        else throw faultError(fault);
      }
      if (this.limiter && !this.limiter.take(caller, operation)) throw throttled();
      if (operation.limit) headers['x-amzn-RateLimit-Limit'] = String(operation.limit.rate);

      if (operation.deprecated) warnings.push(`${operation.id} is deprecated by Amazon`);
      for (const name of unknownQueryParams(operation, url.searchParams)) warnings.push(`unknown query parameter ${name}`);

      const input = this.validator.parseRequest(operation, {
        path: pathParams,
        query: url.searchParams,
        headers: request.headers,
        body: await readJson(request),
      });
      this.catchUp();
      const handler = handlers[operation.key];
      let source = 'stateful';
      let status: number;
      let body: unknown;
      if (handler) {
        const context = {
          store: this.store,
          clock: this.clock,
          auth: this.auth,
          origin: this.originFor(request),
          caller,
          processingMs: this.processingMs,
        };
        const sent = [...new Set(url.searchParams.keys())];
        ({ status, body } = handler({ ...input, headers: request.headers, sent }, context));
      } else {
        ({ status, body, source } = this.examples.respond(operation, input));
      }
      headers['x-spapi-local-source'] = source;
      if (warnings.length > 0) headers['x-spapi-local-warning'] = headerSafe(warnings.join('; '));
      reply(status, body, headers);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      if (warnings.length > 0) headers['x-spapi-local-warning'] = headerSafe(warnings.join('; '));
      // Amazon sends the limit header with 400 and 404, but not with 403, 429 or 5xx.
      if (![400, 404].includes(error.status)) delete headers['x-amzn-RateLimit-Limit'];
      reply(error.status, this.errorBody(operation, error.status, error.errors), headers);
    }
  }

  /** A few models wrap errors differently. The first form that fits the model is used. */
  private errorBody(operation: Operation, status: number, errors: ApiErrorItem[]): unknown {
    const short = errors.map(({ details, ...rest }) => (details ? { ...rest, details } : rest));
    const forms = [{ errors }, { errors: short }, errors, short, { errors: short[0] }];
    return forms.find((form) => this.validator.checkResponse(operation, status, form).length === 0) ?? forms[0];
  }

  /** Stands in for the S3 links that reports and feeds hand out. */
  private async handleDocument(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    const id = url.pathname.slice(DOCUMENTS_PATH.length);
    const document = this.store.get<StoredDocument>('document', id);
    if (!document) return send(response, 404, { errors: notFound(`Document ${id} was not found.`).errors });
    if (this.clock.now() >= Number(url.searchParams.get('expires') ?? 0)) {
      return send(response, 403, { errors: denied('This link has expired. Request the document again.').errors });
    }
    if (request.method === 'PUT' || request.method === 'POST') {
      const content = await readBody(request, DOCUMENT_BODY_LIMIT);
      this.store.put('document', id, { ...document, content: content.toString('base64') });
      response.writeHead(200).end();
      return;
    }
    if (request.method !== 'GET') return send(response, 405, { errors: invalidInput('Use GET, PUT or POST.').errors });
    response.writeHead(200, { 'content-type': document.contentType });
    response.end(Buffer.from(document.content ?? '', 'base64'));
  }
}

function faultError(fault: Fault): ApiError {
  switch (fault.type) {
    case 'throttle':
      return throttled();
    case 'expired-token':
      return denied('The access token you provided has expired.');
    case 'unavailable':
      return unavailable();
    default:
      return internalFailure();
  }
}

const header = (request: IncomingMessage, name: string) => {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
};

const headerSafe = (text: string) => text.replace(/[^\x20-\x7e]/g, '?');

function send(response: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}): void {
  if (body === undefined || status === 204) {
    response.writeHead(status, headers).end();
    return;
  }
  response.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
}

async function readBody(request: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) {
      throw new ApiError(413, { code: 'InvalidInput', message: 'The request size exceeded the maximum accepted size.' });
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(request: IncomingMessage): Promise<any> {
  const text = (await readBody(request, API_BODY_LIMIT)).toString('utf8');
  if (text.trim() === '') return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw invalidInput('Request body is not valid JSON.');
  }
}

async function readForm(request: IncomingMessage): Promise<Record<string, unknown>> {
  const text = (await readBody(request, API_BODY_LIMIT)).toString('utf8');
  if (header(request, 'content-type')?.includes('json')) {
    try {
      return Object(JSON.parse(text));
    } catch {
      return {};
    }
  }
  return Object.fromEntries(new URLSearchParams(text));
}
