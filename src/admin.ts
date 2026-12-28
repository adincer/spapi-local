import { parseDuration } from './clock.ts';
import { ApiError, invalidInput } from './errors.ts';
import { parseFault } from './faults.ts';
import { OUTCOMES, type JobTemplate } from './handlers/jobs.ts';
import { handlers } from './handlers/index.ts';
import { formatMinor } from './marketplaces.ts';
import type { SpapiLocal } from './server.ts';

type Send = (status: number, body?: unknown) => void;

/** The `/_local` endpoints, which control the mock from any language. */
export async function handleAdmin(
  mock: SpapiLocal,
  method: string,
  path: string,
  readBody: () => Promise<any>,
  send: Send,
): Promise<void> {
  try {
    const body = method === 'GET' ? undefined : await readBody();
    const status = /^\/_local\/orders\/([^/]+)\/status$/.exec(path);
    if (method === 'PUT' && status) return send(200, { order: mock.setOrderStatus(status[1]!, body?.status) });

    const delivery = /^\/_local\/deliveries\/([^/]+)$/.exec(path);
    if (method === 'PUT' && delivery) {
      mock.setDeliveryOutcome(delivery[1]!, body?.outcome);
      return send(204);
    }

    switch (`${method} ${path.replace(/\/$/, '')}`) {
      case 'GET /_local':
        return send(200, { name: 'spapi-local', now: mock.clock.iso(), operations: mock.spec.operations.length, faults: mock.faults.list() });
      case 'GET /_local/operations':
        return send(200, {
          operations: mock.spec.operations.map(({ key, method, path, limit, deprecated }) => ({
            key, method, path, limit, deprecated, stateful: key in handlers,
          })),
        });
      case 'GET /_local/requests':
        return send(200, { requests: mock.requests });
      case 'POST /_local/orders':
        return send(201, { order: mock.placeOrder(object(body ?? {})) });
      case 'POST /_local/transactions': {
        const { id, marketplaceId, type, total, currency } = mock.addTransaction(object(body));
        return send(201, { transactionId: id, marketplaceId, type, amount: formatMinor(total, currency), currency });
      }
      case 'POST /_local/finance':
        return send(200, mock.setFinance(object(body)));
      case 'POST /_local/products':
        return send(200, { product: mock.setProduct(object(body)) });
      case 'POST /_local/product-types':
        mock.setProductType(object(body));
        return send(204);
      case 'POST /_local/restrictions':
        mock.addRestriction(object(body));
        return send(204);
      case 'DELETE /_local/restrictions':
        mock.clearRestrictions();
        return send(204);
      case 'GET /_local/messages':
        return send(200, { messages: mock.messages });
      case 'GET /_local/notifications':
        return send(200, { notifications: mock.notifications });
      case 'POST /_local/notifications': {
        const { type, payload } = object(body);
        if (typeof type !== 'string' || !type) throw invalidInput('type is required.');
        return send(200, { delivered: mock.notify(type, payload === undefined ? undefined : object(payload)) });
      }
      case 'DELETE /_local/notifications':
        mock.clearNotifications();
        return send(204);
      case 'POST /_local/report-templates':
        mock.setReport(parseTemplate(body, 'reportType'));
        return send(204);
      case 'POST /_local/feed-templates':
        mock.setFeed(parseTemplate(body, 'feedType'));
        return send(204);
      case 'POST /_local/query-results':
        mock.setQueryResult(object(body));
        return send(204);
      case 'GET /_local/faults':
        return send(200, { faults: mock.faults.list() });
      case 'POST /_local/faults': {
        const fault = parseFault(body);
        if (fault.operation !== '*' && !mock.spec.operations.some((o) => o.id === fault.operation || o.key === fault.operation)) {
          throw invalidInput(`Unknown operation ${fault.operation}. See GET /_local/operations.`);
        }
        mock.faults.add(fault);
        return send(201, { fault });
      }
      case 'DELETE /_local/faults':
        mock.faults.clear();
        return send(204);
      case 'POST /_local/clock':
        mock.clock.advance(parseDuration(body?.advance));
        return send(200, { now: mock.clock.iso() });
      case 'POST /_local/reset':
        mock.reset();
        return send(204);
      default:
        return send(404, { errors: [{ code: 'NotFound', message: `Unknown control endpoint: ${method} ${path}` }] });
    }
  } catch (error) {
    if (error instanceof ApiError) return send(error.status, { errors: error.errors });
    if (error instanceof Error) return send(400, { errors: [{ code: 'InvalidInput', message: error.message }] });
    throw error;
  }
}

function object(value: any): any {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalidInput('Send a JSON object.');
  return value;
}

function parseTemplate(body: any, typeField: string): JobTemplate {
  const { [typeField]: type, content, contentType, outcome, gzip, ...rest } = object(body);
  if (typeof type !== 'string' || !type) throw invalidInput(`${typeField} is required.`);
  if (content !== undefined && typeof content !== 'string') throw invalidInput('content must be text.');
  if (outcome !== undefined && !OUTCOMES.includes(outcome)) throw invalidInput(`outcome must be one of ${OUTCOMES.join(', ')}.`);
  if (Object.keys(rest).length > 0) throw invalidInput(`Unknown field: ${Object.keys(rest).join(', ')}.`);
  return { type, content, contentType, outcome, gzip: gzip === true };
}
