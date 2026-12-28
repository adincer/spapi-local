import type { Task } from '../catch-up.ts';
import type { Context, Handlers } from '../context.ts';
import { documentLink } from '../documents.ts';
import { ApiError, invalidInput, notFound } from '../errors.ts';
import { makeLabel } from '../labels.ts';
import { CARRIER } from '../shipments.ts';
import type { Json } from '../spec.ts';
import { loadOrder, shipUnits } from './orders.ts';

type Base = Pick<Context, 'store' | 'clock'>;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const KIND = 'easy-ship';

interface EasyShipPackage {
  orderId: string;
  packageId: string;
  created: number;
  slot: Json;
  dimensions: Json;
  weight: Json;
  items: Json[];
  identifier?: string;
  trackingId: string;
  shipped?: boolean;
}

/** Two pickup windows on each of the next three days. */
function slots({ clock }: Base): Json[] {
  const today = Math.floor(clock.now() / DAY) * DAY;
  return [1, 2, 3].flatMap((day) =>
    [9, 14].map((hour) => {
      const start = today + day * DAY + hour * HOUR;
      return { slotId: `local-slot-${start / HOUR}`, startTime: clock.iso(start), endTime: clock.iso(start + 4 * HOUR), handoverMethod: 'PICKUP' };
    }),
  );
}

function slotFor(id: string, base: Base): Json {
  const slot = slots(base).find(({ slotId }) => slotId === id);
  if (!slot) throw invalidInput(`Time slot ${id} is not available. Use one from listHandoverSlots.`);
  return slot;
}

function orderFor(orderId: string, marketplaceId: string, { store }: Base): Json {
  const order = loadOrder(store, orderId);
  if (order.salesChannel.marketplaceId !== marketplaceId) throw invalidInput("marketplaceId doesn't match the order.");
  return order;
}

const pickedUpAt = (entry: EasyShipPackage) => Date.parse(entry.slot.endTime);

/** The package moves along as the clock does. */
function statusOf(entry: EasyShipPackage, now: number): string {
  const age = now - pickedUpAt(entry);
  if (age < 0) return 'ReadyForPickup';
  if (age < DAY) return 'PickedUp';
  if (age < 2 * DAY) return 'AtOriginFC';
  if (age < 3 * DAY) return 'AtDestinationFC';
  return age < 3 * DAY + 8 * HOUR ? 'OutForDelivery' : 'Delivered';
}

/** The status in the words of Orders v0, for orders that use Easy Ship. */
export function easyShipStatus(orderId: string, { store, clock }: Base): string | undefined {
  const entry = store.get<EasyShipPackage>(KIND, orderId);
  if (!entry) return undefined;
  const status = statusOf(entry, clock.now());
  return ({ ReadyForPickup: 'PendingPickUp', OutForDelivery: 'AtDestinationFC' } as Record<string, string>)[status] ?? status;
}

function view(entry: EasyShipPackage, { clock }: Base): Json {
  return {
    scheduledPackageId: { amazonOrderId: entry.orderId, packageId: entry.packageId },
    packageDimensions: entry.dimensions,
    packageWeight: entry.weight,
    packageItems: entry.items,
    packageTimeSlot: entry.slot,
    ...(entry.identifier && { packageIdentifier: entry.identifier }),
    invoice: { invoiceNumber: `LOCAL-${entry.packageId}`, invoiceDate: clock.iso(entry.created) },
    packageStatus: statusOf(entry, clock.now()),
    trackingDetails: { trackingId: entry.trackingId },
  };
}

function schedule(orderId: string, marketplaceId: string, details: Json | undefined, base: Base): EasyShipPackage {
  const { store, clock } = base;
  const order = orderFor(orderId, marketplaceId, base);
  if (store.get(KIND, orderId)) throw invalidInput(`Order ${orderId} is already scheduled.`);
  if (order.fulfillment.fulfilledBy !== 'MERCHANT' || order.fulfillment.fulfillmentStatus !== 'UNSHIPPED') {
    throw invalidInput(`Order ${orderId} can't be scheduled. It must be merchant-fulfilled and unshipped.`);
  }
  const slot = details ? slotFor(details.packageTimeSlot.slotId, base) : slots(base)[0]!;
  const size = store.get<Json>('easy-ship-size', orderId);
  const entry: EasyShipPackage = {
    orderId,
    packageId: store.digits(12),
    created: clock.now(),
    slot,
    dimensions: size?.dimensions ?? { length: 20, width: 15, height: 10, unit: 'cm' },
    weight: size?.weight ?? { value: 500, unit: 'g' },
    items: details?.packageItems ?? order.orderItems.map((item: Json) => ({ orderItemId: item.orderItemId })),
    identifier: details?.packageIdentifier,
    trackingId: `LOCAL${store.digits(12)}`,
  };
  store.put(KIND, orderId, entry);
  return entry;
}

/** An Easy Ship order counts as shipped once the carrier picks it up. */
export function pickupTasks(base: Base): Task[] {
  return base.store
    .list<EasyShipPackage>(KIND)
    .filter((entry) => !entry.shipped)
    .map((entry) => ({
      due: pickedUpAt(entry),
      run: () => {
        base.store.put(KIND, entry.orderId, { ...entry, shipped: true });
        const order = loadOrder(base.store, entry.orderId);
        // The order may have been cancelled or shipped by other means.
        if (order.fulfillment.fulfillmentStatus !== 'UNSHIPPED') return;
        const contents = order.orderItems.map((item: Json) => ({ orderItemId: item.orderItemId, quantity: item.fulfillment.quantityUnfulfilled }));
        const shipTime = pickedUpAt(entry);
        const packages = [{ carrier: CARRIER.name, shippingService: 'Easy Ship', shipTime, trackingNumber: entry.trackingId }];
        shipUnits(order, [contents], () => ({ result: undefined, packages }), base, shipTime);
      },
    }));
}

export const easyShipHandlers: Handlers = {
  'easyShip_2022-03-23.listHandoverSlots': ({ body }, context) => {
    if (!body) throw invalidInput('Request body is required.');
    const { marketplaceId, amazonOrderId, packageDimensions: dimensions, packageWeight: weight } = body;
    orderFor(amazonOrderId, marketplaceId, context);
    context.store.put('easy-ship-size', amazonOrderId, { dimensions, weight });
    return { status: 200, body: { amazonOrderId, timeSlots: slots(context) } };
  },
  'easyShip_2022-03-23.getScheduledPackage': ({ query }, context) => {
    orderFor(query.amazonOrderId, query.marketplaceId, context);
    const entry = context.store.get<EasyShipPackage>(KIND, query.amazonOrderId);
    if (!entry) throw notFound(`Order ${query.amazonOrderId} has no scheduled package.`);
    return { status: 200, body: view(entry, context) };
  },
  'easyShip_2022-03-23.createScheduledPackage': ({ body }, context) => ({
    status: 200,
    body: view(schedule(body.amazonOrderId, body.marketplaceId, body.packageDetails, context), context),
  }),
  'easyShip_2022-03-23.updateScheduledPackages': ({ body }, context) => {
    if (!body) throw invalidInput('Request body is required.');
    const changed = body.updatePackageDetailsList.map(({ scheduledPackageId, packageTimeSlot }: Json) => {
      orderFor(scheduledPackageId.amazonOrderId, body.marketplaceId, context);
      const entry = context.store.get<EasyShipPackage>(KIND, scheduledPackageId.amazonOrderId);
      if (!entry) throw notFound(`Order ${scheduledPackageId.amazonOrderId} has no scheduled package.`);
      if (statusOf(entry, context.clock.now()) !== 'ReadyForPickup') throw invalidInput('The package was already picked up.');
      return { ...entry, slot: slotFor(packageTimeSlot.slotId, context) };
    });
    for (const entry of changed) context.store.put(KIND, entry.orderId, entry);
    return { status: 200, body: { packages: changed.map((entry: EasyShipPackage) => view(entry, context)) } };
  },
  'easyShip_2022-03-23.createScheduledPackageBulk': ({ body }, context) => {
    const scheduled: EasyShipPackage[] = [];
    const rejectedOrders: Json[] = [];
    for (const { amazonOrderId, packageDetails } of body.orderScheduleDetailsList) {
      try {
        scheduled.push(schedule(amazonOrderId, body.marketplaceId, packageDetails, context));
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        const { code, message } = error.errors[0]!;
        rejectedOrders.push({ amazonOrderId, error: { code, message } });
      }
    }
    let printableDocumentsUrl: string | undefined;
    if (scheduled.length > 0) {
      const lines = scheduled.map((entry) => `${entry.orderId}  ${entry.trackingId}`);
      const id = `easy-ship-${context.store.digits(12)}`;
      const contentType = body.labelFormat === 'PDF' ? 'application/pdf' : 'application/zpl';
      context.store.put('document', id, { contentType, content: makeLabel(body.labelFormat, lines, scheduled[0]!.trackingId).toString('base64') });
      printableDocumentsUrl = documentLink(id, context);
    }
    return {
      status: 200,
      body: { scheduledPackages: scheduled.map((entry) => view(entry, context)), rejectedOrders, ...(printableDocumentsUrl && { printableDocumentsUrl }) },
    };
  },
};
