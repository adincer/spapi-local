import { SpapiLocal, type Options } from './server.ts';

export { SpapiLocal, type Options, type RequestRecord } from './server.ts';
export type { Fault, FaultType } from './faults.ts';
export type { NewOrder, NewOrderItem } from './handlers/orders.ts';
export type { FinanceSettings, NewTransaction } from './ledger.ts';
export type { NewRestriction } from './handlers/catalog.ts';
export type { CompetitorOffer, NewProduct } from './products.ts';
export type { NewProductType } from './product-types.ts';
export type { QueryResult } from './handlers/data-kiosk.ts';
export type { DeliveryOutcome } from './shipments.ts';
export type { SentMessage } from './handlers/messaging.ts';
export type { Delivery } from './notifications.ts';
export type { JobTemplate, Outcome } from './handlers/jobs.ts';

/** Starts a mock on a free port, unless one is given. Call `stop()` when done. */
export const startSpapiLocal = (options: Options = {}): Promise<SpapiLocal> => new SpapiLocal(options).start();
