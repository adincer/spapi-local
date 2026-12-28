import type { Context, Handlers } from '../context.ts';
import { invalidInput } from '../errors.ts';
import { ORDER_STATUS } from '../notifications.ts';
import { decodeToken, encodeToken, scopeOf } from '../paging.ts';
import type { Json } from '../spec.ts';
import { requireDate } from '../validate.ts';
import { easyShipStatus } from './easy-ship.ts';
import { loadOrder } from './orders.ts';

// Amazon removes these read calls on 27 March 2027. They show the same orders as v2026-01-01, in the older format.

const money = ({ amount, currencyCode }: Json) => ({ CurrencyCode: currencyCode, Amount: amount });
const isPending = (order: Json) => order.fulfillment.fulfillmentStatus.startsWith('PENDING');
const buyer = ({ buyer: { buyerEmail, buyerName } }: Json) => ({ ...(buyerEmail && { BuyerEmail: buyerEmail }), BuyerName: buyerName });

function address({ recipient }: Json) {
  const { name, addressLine1, city, postalCode, countryCode } = recipient.deliveryAddress;
  return { Name: name, AddressLine1: addressLine1, City: city, PostalCode: postalCode, CountryCode: countryCode, AddressType: 'Residential' };
}

function view(order: Json, context: Pick<Context, 'store' | 'clock'>): Json {
  const { fulfillment, programs, orderItems } = order;
  const total = (field: string) => orderItems.reduce((sum: number, item: Json) => sum + item.fulfillment[field], 0);
  const easyShip = easyShipStatus(order.orderId, context);
  return {
    AmazonOrderId: order.orderId,
    PurchaseDate: order.createdTime,
    LastUpdateDate: order.lastUpdatedTime,
    OrderStatus: ORDER_STATUS[fulfillment.fulfillmentStatus],
    FulfillmentChannel: fulfillment.fulfilledBy === 'AMAZON' ? 'AFN' : 'MFN',
    SalesChannel: order.salesChannel.marketplaceName,
    ShipServiceLevel: 'Standard',
    ShipmentServiceLevelCategory: 'Standard',
    ...(!isPending(order) && { OrderTotal: money(order.proceeds.grandTotal), ShippingAddress: address(order), BuyerInfo: buyer(order) }),
    NumberOfItemsShipped: total('quantityFulfilled'),
    NumberOfItemsUnshipped: total('quantityUnfulfilled'),
    PaymentMethod: 'Other',
    PaymentMethodDetails: ['Standard'],
    MarketplaceId: order.salesChannel.marketplaceId,
    ...(easyShip && { EasyShipShipmentStatus: easyShip }),
    OrderType: 'StandardOrder',
    EarliestShipDate: fulfillment.shipByWindow.earliestDateTime,
    LatestShipDate: fulfillment.shipByWindow.latestDateTime,
    EarliestDeliveryDate: fulfillment.deliverByWindow.earliestDateTime,
    LatestDeliveryDate: fulfillment.deliverByWindow.latestDateTime,
    IsBusinessOrder: programs.includes('AMAZON_BUSINESS'),
    IsPrime: programs.includes('PRIME'),
    IsPremiumOrder: false,
    IsGlobalExpressEnabled: false,
    IsReplacementOrder: false,
    IsSoldByAB: false,
    IsISPU: false,
    IsAccessPointOrder: false,
    HasRegulatedItems: false,
  };
}

function itemView(item: Json, order: Json): Json {
  const { product } = item;
  return {
    ASIN: product.asin,
    SellerSKU: product.sellerSku,
    OrderItemId: item.orderItemId,
    Title: product.title,
    QuantityOrdered: item.quantityOrdered,
    QuantityShipped: item.fulfillment.quantityFulfilled,
    ProductInfo: { NumberOfItems: '1' },
    ...(!isPending(order) && { ItemPrice: money(item.proceeds.proceedsTotal) }),
    IsGift: 'false',
    ConditionId: 'New',
    ConditionSubtypeId: 'New',
    IsTransparency: false,
  };
}

function search({ query }: { query: Json }, context: Context) {
  const { store, clock } = context;
  const now = clock.now();
  let filters = query;
  let offset = 0;
  if (query.NextToken) {
    // The token carries the filters, whatever else the request repeats.
    const token = decodeToken(query.NextToken, 'NextToken', now);
    filters = Object.fromEntries(JSON.parse(token.scope));
    offset = token.offset;
  }
  const { CreatedAfter, LastUpdatedAfter, MaxResultsPerPage: pageSize = 100 } = filters;
  if (!CreatedAfter && !LastUpdatedAfter && !filters.AmazonOrderIds) throw invalidInput('Either CreatedAfter or LastUpdatedAfter is required.');
  if (CreatedAfter && LastUpdatedAfter) throw invalidInput("CreatedAfter and LastUpdatedAfter can't be used together.");
  if (pageSize < 1 || pageSize > 100) throw invalidInput('MaxResultsPerPage must be between 1 and 100.');
  const within = (value: string, after: string, before: string) =>
    (!filters[after] || Date.parse(value) >= requireDate(after, filters[after])) &&
    (!filters[before] || Date.parse(value) <= requireDate(before, filters[before]));
  const matches = (name: string, value: string | undefined) => !filters[name]?.length || filters[name].includes(value);
  const field = LastUpdatedAfter ? 'LastUpdateDate' : 'PurchaseDate';
  const orders = store
    .list<Json>('order')
    .map((order) => ({ order: view(order, context), email: order.buyer.buyerEmail }))
    .filter(
      ({ order, email }) =>
        within(order.PurchaseDate, 'CreatedAfter', 'CreatedBefore') &&
        within(order.LastUpdateDate, 'LastUpdatedAfter', 'LastUpdatedBefore') &&
        within(order.EarliestDeliveryDate, 'EarliestDeliveryDateAfter', 'EarliestDeliveryDateBefore') &&
        within(order.LatestDeliveryDate, 'LatestDeliveryDateAfter', 'LatestDeliveryDateBefore') &&
        matches('MarketplaceIds', order.MarketplaceId) &&
        matches('OrderStatuses', order.OrderStatus) &&
        matches('FulfillmentChannels', order.FulfillmentChannel) &&
        matches('PaymentMethods', order.PaymentMethod) &&
        matches('AmazonOrderIds', order.AmazonOrderId) &&
        matches('EasyShipShipmentStatuses', order.EasyShipShipmentStatus) &&
        // Mock orders have none of these.
        matches('ElectronicInvoiceStatuses', undefined) &&
        !filters.SellerOrderId && !filters.ActualFulfillmentSupplySourceId && !filters.StoreChainStoreId && !filters.IsISPU &&
        (!filters.BuyerEmail || filters.BuyerEmail === email),
    )
    .map(({ order }) => order)
    .sort((a, b) => Date.parse(a[field]) - Date.parse(b[field]) || (a.AmazonOrderId < b.AmazonOrderId ? -1 : 1));
  const end = offset + pageSize;
  return {
    status: 200,
    body: {
      payload: {
        Orders: orders.slice(offset, end),
        ...(end < orders.length && { NextToken: encodeToken({ offset: end, scope: scopeOf(filters, ['NextToken']) }) }),
        ...(LastUpdatedAfter
          ? { LastUpdatedBefore: filters.LastUpdatedBefore ?? clock.iso(now) }
          : { CreatedBefore: filters.CreatedBefore ?? clock.iso(now) }),
      },
    },
  };
}

const read = (build: (order: Json, context: Context) => Json): Handlers[string] => ({ path }, context) => ({
  status: 200,
  body: { payload: build(loadOrder(context.store, path.orderId!), context) },
});

export const orderV0Handlers: Handlers = {
  'ordersV0.getOrders': search,
  'ordersV0.getOrder': read(view),
  'ordersV0.getOrderBuyerInfo': read((order) => ({ AmazonOrderId: order.orderId, ...buyer(order) })),
  'ordersV0.getOrderAddress': read((order) => ({ AmazonOrderId: order.orderId, ShippingAddress: address(order) })),
  'ordersV0.getOrderItems': read((order) => ({
    AmazonOrderId: order.orderId,
    OrderItems: order.orderItems.map((item: Json) => itemView(item, order)),
  })),
  'ordersV0.getOrderItemsBuyerInfo': read((order) => ({
    AmazonOrderId: order.orderId,
    OrderItems: order.orderItems.map((item: Json) => ({ OrderItemId: item.orderItemId })),
  })),
};
