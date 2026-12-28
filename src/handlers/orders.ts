import { invalidInput, notFound } from '../errors.ts';
import type { Context, Handlers } from '../context.ts';
import { attributeIn, listingsOf, offerPrice } from './listings.ts';
import { postShipment } from '../ledger.ts';
import { formatMinor, marketplace, toMinor } from '../marketplaces.ts';
import { notifyOrderChange } from '../notifications.ts';
import { asinFor, knownAsin, linkSku, productOf } from '../products.ts';
import { decodeToken, encodeToken, scopeOf } from '../paging.ts';
import type { Json } from '../spec.ts';
import type { Store } from '../store.ts';
import { requireDate } from '../validate.ts';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const ORDER_ID = /^\d{3}-\d{7}-\d{7}$/;
const KIND = 'order';

/** Order parts that Amazon returns only when `includedData` asks for them. */
const ORDER_PARTS: Record<string, string> = {
  buyer: 'BUYER',
  recipient: 'RECIPIENT',
  proceeds: 'PROCEEDS',
  payment: 'PAYMENT',
  tax: 'TAX',
  fulfillment: 'FULFILLMENT',
  packages: 'PACKAGES',
  fulfillmentOrders: 'FULFILLMENT_ORDERS',
};
const ITEM_PARTS: Record<string, string> = {
  proceeds: 'PROCEEDS',
  expense: 'EXPENSE',
  promotion: 'PROMOTION',
  cancellation: 'CANCELLATION',
  fulfillment: 'FULFILLMENT',
  tax: 'TAX',
};

export function loadOrder(store: Store, orderId: string): Json {
  if (!ORDER_ID.test(orderId)) throw invalidInput(`OrderId: ${orderId} is invalid, should be in 3-7-7 format.`);
  const order = store.get<Json>(KIND, orderId);
  if (!order) throw notFound(`Order ${orderId} was not found.`);
  return order;
}

function project(order: Json, includedData: string[] = []): Json {
  const keep = (parts: Record<string, string>, source: Json) =>
    Object.fromEntries(Object.entries(source).filter(([name]) => !parts[name] || includedData.includes(parts[name])));
  return { ...keep(ORDER_PARTS, order), orderItems: order.orderItems.map((item: Json) => keep(ITEM_PARTS, item)) };
}

/** Recalculates the order status from how many units have shipped. */
function refreshStatus(order: Json): void {
  let shipped = 0;
  let open = 0;
  for (const item of order.orderItems) {
    shipped += item.fulfillment.quantityFulfilled;
    open += item.fulfillment.quantityUnfulfilled;
  }
  order.fulfillment.fulfillmentStatus = open === 0 ? 'SHIPPED' : shipped > 0 ? 'PARTIALLY_SHIPPED' : 'UNSHIPPED';
}

/** Counts units as shipped, or takes them back when a package is replaced. */
function moveUnits(order: Json, items: Json[], direction: 1 | -1): void {
  for (const { orderItemId, quantity } of items) {
    const item = order.orderItems.find((candidate: Json) => candidate.orderItemId === orderItemId);
    if (!item) throw invalidInput(`Order item ${orderItemId} is not part of order ${order.orderId}.`);
    if (quantity < 1) throw invalidInput('Quantities must be at least 1.');
    item.fulfillment.quantityFulfilled += direction * quantity;
    item.fulfillment.quantityUnfulfilled -= direction * quantity;
    if (item.fulfillment.quantityUnfulfilled < 0) {
      throw invalidInput(`Order item ${orderItemId} has fewer than ${quantity} units left to ship.`);
    }
  }
}

function saveShipped(order: Json, base: Pick<Context, 'store' | 'clock'>, at = base.clock.now()): void {
  refreshStatus(order);
  order.lastUpdatedTime = base.clock.iso(at);
  base.store.put(KIND, order.orderId, order);
  postShipment(order, base, at);
  notifyOrderChange(order, base, at);
}

/** A parcel as a carrier describes it. */
interface CarrierPackage {
  carrier: string;
  shippingService: string;
  shipTime: number;
  trackingNumber: string;
}

/**
 * Ships units through one of the label APIs, which confirm the shipment themselves.
 * `contents` lists the units of each package. `buy` runs only once they are known to be valid.
 */
export function shipUnits<T>(
  order: Json,
  contents: Json[][],
  buy: () => { result: T; packages: CarrierPackage[] },
  base: Pick<Context, 'store' | 'clock'>,
  at = base.clock.now(),
): T {
  const { fulfillmentStatus: status, fulfilledBy } = order.fulfillment;
  if (fulfilledBy !== 'MERCHANT' || !['UNSHIPPED', 'PARTIALLY_SHIPPED'].includes(status)) {
    throw invalidInput(`Order ${order.orderId} has nothing for you to ship. Its status is ${status}.`);
  }
  for (const items of contents) moveUnits(order, items, 1);
  const { result, packages } = buy();
  order.packages ??= [];
  packages.forEach(({ shipTime, ...rest }, index) => {
    const used = order.packages.map((entry: Json) => Number(entry.packageReferenceId));
    order.packages.push({
      packageReferenceId: String(Math.max(0, ...used) + 1),
      createdTime: base.clock.iso(at),
      ...rest,
      shipTime: base.clock.iso(shipTime),
      packageItems: contents[index],
    });
  });
  saveShipped(order, base, at);
  return result;
}

export const orderHandlers: Handlers = {
  'orders_2026-01-01.searchOrders': ({ query }, { store, clock }) => {
    const now = clock.now();
    const byCreated = query.createdAfter !== undefined;
    if (byCreated === (query.lastUpdatedAfter !== undefined)) {
      throw invalidInput('Provide exactly one of createdAfter and lastUpdatedAfter.');
    }
    const [field, afterName, beforeName, wrongBefore] = byCreated
      ? ['createdTime', 'createdAfter', 'createdBefore', 'lastUpdatedBefore']
      : ['lastUpdatedTime', 'lastUpdatedAfter', 'lastUpdatedBefore', 'createdBefore'];
    if (query[wrongBefore!] !== undefined) throw invalidInput(`${wrongBefore} can't be used with ${afterName}.`);
    const after = requireDate(afterName!, query[afterName!]);
    const latest = now - 2 * MINUTE;
    let before = latest;
    if (query[beforeName!] !== undefined) {
      before = requireDate(beforeName!, query[beforeName!]);
      if (before < after) throw invalidInput(`${beforeName} must be equal to or after ${afterName}.`);
      if (before > latest) throw invalidInput(`${beforeName} must be at least two minutes before the time of the request.`);
    }
    const pageSize = query.maxResultsPerPage ?? 100;
    if (pageSize < 1 || pageSize > 100) throw invalidInput('maxResultsPerPage must be between 1 and 100.');

    // Without an explicit end, orders placed seconds ago are included. Amazon may hold
    // them back for two minutes, but that would make "create, then search" tests fail.
    const until = query[beforeName!] === undefined ? now : before;
    const matches = (list: string[] | undefined, value: string) => !list?.length || list.includes(value);
    const orders = store
      .list<Json>(KIND)
      .filter((order) => {
        const time = Date.parse(order[field!]);
        return (
          time >= after &&
          time <= until &&
          matches(query.marketplaceIds, order.salesChannel.marketplaceId) &&
          matches(query.fulfillmentStatuses, order.fulfillment.fulfillmentStatus) &&
          matches(query.fulfilledBy, order.fulfillment.fulfilledBy)
        );
      })
      .sort((a, b) => Date.parse(a[field!]) - Date.parse(b[field!]) || (a.orderId < b.orderId ? -1 : 1));

    const scope = scopeOf(query, ['paginationToken', 'maxResultsPerPage', 'includedData']);
    let offset = 0;
    if (query.paginationToken) {
      const token = decodeToken(query.paginationToken, 'paginationToken', now);
      if (token.scope !== scope) throw invalidInput('Use the same filters as the request that returned the paginationToken.');
      offset = token.offset;
    }
    const end = offset + pageSize;
    return {
      status: 200,
      body: {
        orders: orders.slice(offset, end).map((order) => project(order, query.includedData)),
        ...(end < orders.length && { pagination: { nextToken: encodeToken({ offset: end, expires: now + DAY, scope }) } }),
        [byCreated ? 'createdBefore' : 'lastUpdatedBefore']: clock.iso(until),
      },
    };
  },

  'orders_2026-01-01.getOrder': ({ path, query }, { store }) => ({
    status: 200,
    body: { order: project(loadOrder(store, path.orderId!), query.includedData) },
  }),

  'orders_2026-01-01.cancelOrder': ({ path, body }, { store, clock }) => {
    const order = loadOrder(store, path.orderId!);
    const status = order.fulfillment.fulfillmentStatus;
    if (order.fulfillment.fulfilledBy !== 'MERCHANT') throw invalidInput('Only merchant-fulfilled orders can be cancelled.');
    if (!['PENDING_AVAILABILITY', 'PENDING', 'UNSHIPPED'].includes(status)) {
      throw invalidInput(`Order ${order.orderId} can't be cancelled because its status is ${status}.`);
    }
    order.fulfillment.fulfillmentStatus = 'CANCELLED';
    for (const item of order.orderItems) {
      item.cancellation = { cancellationExecution: { cancelledBy: 'MERCHANT', cancelReason: body.cancelReasonCode } };
      item.fulfillment.quantityUnfulfilled = 0;
    }
    order.lastUpdatedTime = clock.iso();
    store.put(KIND, order.orderId, order);
    notifyOrderChange(order, { store, clock });
    return { status: 202, body: {} };
  },

  // Still current: v2026-01-01 has no operation for confirming a shipment.
  'ordersV0.confirmShipment': ({ path, body }, { store, clock }) => {
    const order = loadOrder(store, path.orderId!);
    const detail = body.packageDetail;
    const status = order.fulfillment.fulfillmentStatus;
    if (order.salesChannel.marketplaceId !== body.marketplaceId) throw invalidInput("marketplaceId doesn't match the order.");
    if (order.fulfillment.fulfilledBy !== 'MERCHANT') throw invalidInput('Only merchant-fulfilled orders can be confirmed.');
    if (!['UNSHIPPED', 'PARTIALLY_SHIPPED', 'SHIPPED'].includes(status)) {
      throw invalidInput(`Order ${order.orderId} can't be shipped because its status is ${status}.`);
    }
    if (!/^[1-9]\d*$/.test(detail.packageReferenceId)) throw invalidInput('packageReferenceId must be a positive number.');
    if (detail.carrierCode === 'Other' && !detail.carrierName) {
      throw invalidInput('carrierName is required when carrierCode is "Other".');
    }
    const shipTime = clock.iso(requireDate('shipDate', detail.shipDate));
    if (detail.orderItems.length === 0) throw invalidInput('packageDetail.orderItems must not be empty.');

    // Sending the same packageReferenceId again replaces that package.
    const packages: Json[] = order.packages ?? [];
    const previous = packages.find((entry) => entry.packageReferenceId === detail.packageReferenceId);
    if (previous) moveUnits(order, previous.packageItems, -1);
    moveUnits(order, detail.orderItems, 1);
    order.packages = [
      ...packages.filter((entry) => entry !== previous),
      {
        packageReferenceId: detail.packageReferenceId,
        createdTime: previous?.createdTime ?? clock.iso(),
        carrier: detail.carrierName ?? detail.carrierCode,
        shipTime,
        ...(detail.shippingMethod && { shippingService: detail.shippingMethod }),
        trackingNumber: detail.trackingNumber,
        packageItems: detail.orderItems,
      },
    ];
    saveShipped(order, { store, clock });
    return { status: 204 };
  },
};

const STATUSES = ['PENDING_AVAILABILITY', 'PENDING', 'UNSHIPPED', 'PARTIALLY_SHIPPED', 'SHIPPED', 'CANCELLED', 'UNFULFILLABLE'];

export interface NewOrderItem {
  sellerSku?: string;
  asin?: string;
  title?: string;
  quantity?: number;
  unitPrice?: string | number;
}

export interface NewOrder {
  orderId?: string;
  marketplaceId?: string;
  fulfilledBy?: 'MERCHANT' | 'AMAZON';
  status?: string;
  createdTime?: string;
  programs?: string[];
  items?: NewOrderItem[];
}

/** Creates an order as if a customer had placed it. Every field has a default. */
export function placeOrder(input: NewOrder, { store, clock }: Pick<Context, 'store' | 'clock'>): Json {
  const unknown = Object.keys(input).filter(
    (key) => !['orderId', 'marketplaceId', 'fulfilledBy', 'status', 'createdTime', 'programs', 'items'].includes(key),
  );
  if (unknown.length > 0) throw invalidInput(`Unknown order field: ${unknown.join(', ')}.`);
  const marketplaceId = input.marketplaceId ?? 'ATVPDKIKX0DER';
  const market = marketplace(marketplaceId);
  const status = input.status ?? 'UNSHIPPED';
  if (!STATUSES.includes(status) || status === 'PARTIALLY_SHIPPED') {
    throw invalidInput(`status must be one of ${STATUSES.filter((s) => s !== 'PARTIALLY_SHIPPED').join(', ')}. Use confirmShipment to ship part of an order.`);
  }
  const fulfilledBy = input.fulfilledBy ?? 'MERCHANT';
  if (!['MERCHANT', 'AMAZON'].includes(fulfilledBy)) throw invalidInput('fulfilledBy must be MERCHANT or AMAZON.');
  const orderId = input.orderId ?? `902-${store.digits(7)}-${store.digits(7)}`;
  if (!ORDER_ID.test(orderId)) throw invalidInput('orderId must be in 3-7-7 format.');
  if (store.get(KIND, orderId)) throw invalidInput(`Order ${orderId} already exists.`);
  const items = input.items ?? [{}];
  if (!Array.isArray(items) || items.length === 0) throw invalidInput('items must be a list with at least one entry.');

  const created = input.createdTime ? requireDate('createdTime', input.createdTime) : clock.now();
  const money = (minor: number) => ({ amount: formatMinor(minor, market.currency), currencyCode: market.currency });
  const listings = listingsOf({ store });
  let total = 0;
  const orderItems = items.map((item, index) => {
    const quantity = item.quantity ?? 1;
    const sellerSku = item.sellerSku ?? `TEST-SKU-${index + 1}`;
    const listing = listings.find((entry) => entry.sku === sellerSku && entry.marketplaceIds.includes(marketplaceId));
    const listed = listing && offerPrice(listing, marketplaceId);
    const price = toMinor(item.unitPrice ?? listed?.amount ?? 19.99, market.currency);
    if (!Number.isInteger(quantity) || quantity < 1) throw invalidInput('Item quantity must be a whole number of at least 1.');
    if (!Number.isFinite(price) || price < 0) throw invalidInput('Item unitPrice must be a number.');
    const subtotal = price * quantity;
    total += subtotal;
    if (item.asin && !knownAsin(sellerSku, { store })) linkSku(sellerSku, item.asin, { store });
    const asin = item.asin ?? asinFor(sellerSku, { store });
    const name = listing && attributeIn(listing, 'item_name', marketplaceId)?.value;
    return {
      orderItemId: store.digits(14),
      quantityOrdered: quantity,
      product: {
        asin,
        title: item.title ?? name ?? productOf(asin, { store })?.title ?? `Test product ${index + 1}`,
        sellerSku,
        condition: { conditionType: 'NEW', conditionSubtype: 'NEW' },
        price: { unitPrice: money(price) },
      },
      proceeds: { proceedsTotal: money(subtotal), breakdowns: [{ type: 'ITEM', subtotal: money(subtotal) }] },
      fulfillment: {
        quantityFulfilled: status === 'SHIPPED' ? quantity : 0,
        quantityUnfulfilled: status === 'SHIPPED' || status === 'CANCELLED' ? 0 : quantity,
      },
    };
  });
  const order = {
    orderId,
    createdTime: clock.iso(created),
    lastUpdatedTime: clock.iso(created),
    programs: input.programs ?? [],
    salesChannel: { channelName: 'AMAZON', marketplaceId, marketplaceName: market.name },
    buyer: { buyerName: 'Test Buyer', ...(fulfilledBy === 'MERCHANT' && { buyerEmail: `buyer-${store.digits(6)}@example.com` }) },
    recipient: {
      deliveryAddress: {
        name: 'Test Buyer',
        addressLine1: '1 Example Street',
        city: 'Exampleville',
        postalCode: '00000',
        countryCode: market.country,
        addressType: 'RESIDENTIAL',
      },
    },
    proceeds: { grandTotal: money(total), breakdowns: [{ type: 'ITEM', subtotal: money(total) }] },
    fulfillment: {
      fulfillmentStatus: status,
      fulfilledBy,
      fulfillmentServiceLevel: 'STANDARD',
      shipByWindow: { earliestDateTime: clock.iso(created), latestDateTime: clock.iso(created + 2 * DAY) },
      deliverByWindow: { earliestDateTime: clock.iso(created + 3 * DAY), latestDateTime: clock.iso(created + 6 * DAY) },
    },
    orderItems,
    packages: [],
  };
  store.put(KIND, orderId, order);
  postShipment(order, { store, clock }, created);
  notifyOrderChange(order, { store, clock });
  return order;
}

/** Moves an order to another status without going through a seller operation. */
export function setOrderStatus(orderId: string, status: string, { store, clock }: Pick<Context, 'store' | 'clock'>): Json {
  const order = loadOrder(store, orderId);
  if (!STATUSES.includes(status) || status === 'PARTIALLY_SHIPPED') {
    throw invalidInput('Unknown status, or PARTIALLY_SHIPPED, which only confirmShipment can set.');
  }
  order.fulfillment.fulfillmentStatus = status;
  for (const item of order.orderItems) {
    const shipped = status === 'SHIPPED' ? item.quantityOrdered : 0;
    item.fulfillment.quantityFulfilled = shipped;
    item.fulfillment.quantityUnfulfilled = status === 'CANCELLED' ? 0 : item.quantityOrdered - shipped;
  }
  if (status !== 'SHIPPED') order.packages = [];
  order.lastUpdatedTime = clock.iso();
  store.put(KIND, orderId, order);
  postShipment(order, { store, clock });
  notifyOrderChange(order, { store, clock });
  return order;
}
