import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Context } from './context.ts';
import { DEFAULT_MODELS_DIR, type Json } from './spec.ts';

type Base = Pick<Context, 'store' | 'clock'>;

/** The one selling partner account that the mock plays, where a call doesn't name one. */
export const SELLER_ID = 'ASPAPILOCAL';
export const APPLICATION_ID = 'amzn1.sellerapps.app.spapi-local';

export interface Subscription {
  subscriptionId: string;
  notificationType: string;
  payloadVersion: string;
  destinationId: string;
  processingDirective?: Json;
}

/** A notification that would have reached the subscriber's queue or event bus. */
export interface Delivery {
  destinationId: string;
  subscriptionId: string;
  notification: Json;
}

const LIMIT = 1000;
const examplesFile = join(DEFAULT_MODELS_DIR, 'notification-examples.json');
let examples: Record<string, Json> | undefined;

/** Amazon's published example of a notification type, if it has one. */
export function exampleOf(type: string): Json | undefined {
  examples ??= existsSync(examplesFile) ? (JSON.parse(readFileSync(examplesFile, 'utf8')) as Record<string, Json>) : {};
  const example = examples[type];
  return example && structuredClone(example);
}

/** Amazon writes some types with capital first letters and others without. The example shows which. */
function envelope(type: string, payload: Json, version: string, subscriptionId: string, at: number, { store, clock }: Base): Json {
  const example = exampleOf(type);
  const lower = example !== undefined && 'notificationType' in example;
  const name = (text: string) => (lower ? text[0]!.toLowerCase() + text.slice(1) : text);
  const named = (fields: Json) => Object.fromEntries(Object.entries(fields).map(([key, value]) => [name(key), value]));
  return named({
    NotificationVersion: example?.[name('NotificationVersion')] ?? '1.0',
    NotificationType: type,
    PayloadVersion: example?.[name('PayloadVersion')] ?? version,
    EventTime: clock.iso(at),
    Payload: payload,
    NotificationMetadata: named({
      ApplicationId: APPLICATION_ID,
      SubscriptionId: subscriptionId,
      PublishTime: clock.iso(at),
      NotificationId: `local-${store.digits(20)}`,
    }),
  });
}

function deliver(delivery: Delivery, { store }: Base): void {
  const sequence = (store.get<number>('meta', 'delivery') ?? 0) + 1;
  store.put('meta', 'delivery', sequence);
  store.put('delivery', String(sequence), delivery);
  store.delete('delivery', String(sequence - LIMIT));
}

export const deliveriesOf = ({ store }: Pick<Context, 'store'>): Delivery[] => store.list<Delivery>('delivery');

export function clearDeliveries({ store }: Pick<Context, 'store'>): void {
  const last = store.get<number>('meta', 'delivery') ?? 0;
  for (let i = Math.max(1, last - LIMIT); i <= last; i++) store.delete('delivery', String(i));
}

/** What a subscription's event filter looks at. */
interface Subject {
  marketplaceId?: string;
  orderChangeType?: string;
}

function wants(subscription: Subscription, subject: Subject): boolean {
  const filter = subscription.processingDirective?.eventFilter;
  const allows = (list: string[] | undefined, value: string | undefined) => !list?.length || value === undefined || list.includes(value);
  return allows(filter?.marketplaceIds, subject.marketplaceId) && allows(filter?.orderChangeTypes, subject.orderChangeType);
}

/** Tells every matching subscriber about an event. Without a payload it sends Amazon's example. Returns how many were told. */
export function notify(
  type: string,
  payload: Json | undefined,
  base: Base,
  { at = base.clock.now(), ...subject }: Subject & { at?: number } = {},
): number {
  const subscribers = base.store
    .list<Subscription>('subscription')
    .filter((subscription) => subscription.notificationType === type && wants(subscription, subject));
  for (const { destinationId, subscriptionId, payloadVersion } of subscribers) {
    const content = payload ?? examplePayload(type);
    deliver({ destinationId, subscriptionId, notification: envelope(type, content, payloadVersion, subscriptionId, at, base) }, base);
  }
  return subscribers.length;
}

const examplePayload = (type: string): Json => {
  const example = exampleOf(type);
  return example?.Payload ?? example?.payload ?? {};
};

/** Sends Amazon's example straight to one destination, whether or not anything subscribes. */
export function sendTest(type: string, destinationId: string, payloadVersion: string, base: Base): void {
  const notification = envelope(type, examplePayload(type), payloadVersion, 'test-notification', base.clock.now(), base);
  deliver({ destinationId, subscriptionId: 'test-notification', notification }, base);
}

/** Order statuses as Orders v0 and notifications write them. */
export const ORDER_STATUS: Record<string, string> = {
  PENDING_AVAILABILITY: 'PendingAvailability',
  PENDING: 'Pending',
  UNSHIPPED: 'Unshipped',
  PARTIALLY_SHIPPED: 'PartiallyShipped',
  SHIPPED: 'Shipped',
  CANCELLED: 'Canceled',
  UNFULFILLABLE: 'Unfulfillable',
};

export function notifyOrderChange(order: Json, base: Base, at = base.clock.now()): void {
  const { fulfillment, orderItems } = order;
  const total = (field: string) => orderItems.reduce((sum: number, item: Json) => sum + item.fulfillment[field], 0);
  const status = ORDER_STATUS[fulfillment.fulfillmentStatus]!;
  const marketplaceId = order.salesChannel.marketplaceId;
  const payload = {
    OrderChangeNotification: {
      NotificationLevel: 'OrderLevel',
      SellerId: SELLER_ID,
      AmazonOrderId: order.orderId,
      OrderChangeType: 'OrderStatusChange',
      OrderChangeTrigger: { TimeOfOrderChange: base.clock.iso(at), ChangeReason: `Order is ${status}` },
      Summary: {
        MarketplaceId: marketplaceId,
        OrderStatus: status,
        PurchaseDate: order.createdTime,
        DestinationPostalCode: order.recipient.deliveryAddress.postalCode,
        FulfillmentType: fulfillment.fulfilledBy === 'AMAZON' ? 'AFN' : 'MFN',
        OrderType: 'StandardOrder',
        NumberOfItemsShipped: total('quantityFulfilled'),
        NumberOfItemsUnshipped: total('quantityUnfulfilled'),
        EarliestShipDate: fulfillment.shipByWindow.earliestDateTime,
        LatestShipDate: fulfillment.shipByWindow.latestDateTime,
        EarliestDeliveryDate: fulfillment.deliverByWindow.earliestDateTime,
        LatestDeliveryDate: fulfillment.deliverByWindow.latestDateTime,
        OrderItems: orderItems.map((item: Json) => ({
          OrderItemId: item.orderItemId,
          SellerSKU: item.product.sellerSku,
          SupplySourceId: '',
          OrderItemStatus: item.fulfillment.quantityFulfilled >= item.quantityOrdered ? 'Shipped' : 'Unshipped',
          Quantity: item.quantityOrdered,
          QuantityShipped: item.fulfillment.quantityFulfilled,
        })),
      },
    },
  };
  notify('ORDER_CHANGE', payload, base, { at, marketplaceId, orderChangeType: 'OrderStatusChange' });
}
