import assert from 'node:assert/strict';
import { test } from 'node:test';
import { start, US } from './helpers.ts';

const DAY = 86_400_000;
const NOW = '2026-03-01T00:00:00Z';
const DE = 'A1PA6795UKMFR9';

test('the messages an order allows change when it ships', async (t) => {
  const { mock, call } = await start(t, { now: NOW, rateLimits: false });
  const { orderId } = mock.placeOrder();
  const at = (path: string, market = US) => `/messaging/v1/orders/${orderId}${path}?marketplaceIds=${market}`;
  const names = async () => (await call('GET', at(''))).body._links.actions.map((action: any) => action.name);
  assert.ok((await names()).includes('confirmOrderDetails'));
  assert.equal((await call('GET', at('', DE))).status, 400);
  assert.equal((await call('POST', at('/messages/confirmOrderDetails'), { text: 'Is this the right size?' })).status, 201);
  mock.setOrderStatus(orderId, 'SHIPPED');
  assert.ok(!(await names()).includes('confirmOrderDetails'));
  assert.equal((await call('POST', at('/messages/confirmOrderDetails'), { text: 'Too late' })).status, 403);
  assert.deepEqual(mock.messages.map(({ type, content }) => [type, content]), [['confirmOrderDetails', { text: 'Is this the right size?' }]]);
  assert.equal((await call('GET', at('/attributes'))).body.buyer.locale, 'en-US');
  mock.setOrderStatus(orderId, 'CANCELLED');
  assert.deepEqual(await names(), []);

  const german = mock.placeOrder({ marketplaceId: DE }).orderId;
  const { actions } = (await call('GET', `/messaging/v1/orders/${german}?marketplaceIds=${DE}`)).body._links;
  assert.ok(!actions.some((action: any) => action.name === 'unexpectedProblem'));
  for (const { href } of actions) assert.notEqual((await call('POST', href, {})).body?.errors?.[0].code, 'NotFound');
});

test('attachments must be uploaded before they are sent', async (t) => {
  const { mock, call } = await start(t);
  const { orderId } = mock.placeOrder({ status: 'SHIPPED' });
  const path = `messaging/v1/orders/${orderId}/messages/invoice`;
  const upload = await call('POST', `/uploads/2020-11-01/uploadDestinations/${path}?marketplaceIds=${US}&contentMD5=x&contentType=application/pdf`);
  const { uploadDestinationId, url } = upload.body.payload;
  const send = () => call('POST', `/${path}?marketplaceIds=${US}`, { attachments: [{ uploadDestinationId, fileName: 'invoice.pdf' }] });
  assert.equal((await send()).status, 400);
  assert.equal((await fetch(url, { method: 'PUT', body: '%PDF' })).status, 200);
  assert.equal((await send()).status, 201);
});

test('a review can be requested once, 5 to 30 days after delivery', async (t) => {
  const { mock, call } = await start(t, { now: NOW });
  const [first, second] = [mock.placeOrder({ status: 'SHIPPED' }).orderId, mock.placeOrder({ status: 'SHIPPED' }).orderId];
  const ask = async (id: string) =>
    (await call('POST', `/solicitations/v1/orders/${id}/solicitations/productReviewAndSellerFeedback?marketplaceIds=${US}`)).status;
  const count = async (id: string) => (await call('GET', `/solicitations/v1/orders/${id}?marketplaceIds=${US}`)).body._links.actions.length;
  assert.equal(await ask(first), 403);
  mock.clock.advance(11 * DAY);
  assert.equal(await count(first), 1);
  assert.equal(await ask(first), 201);
  assert.equal(await ask(first), 403);
  assert.equal(await count(first), 0);
  mock.clock.advance(26 * DAY);
  assert.equal(await ask(second), 403);
});

test('message automations can be created, changed and switched off', async (t) => {
  const { call } = await start(t);
  const base = '/messaging/2026-04-20/automationConfigurations';
  const automation = (marketplaceId: string) => ({
    marketplaceId,
    automationDetails: { autoResponseText: 'Thanks, we will reply soon.' },
    triggerConditions: { asinList: ['B000000001'], buyerContactTopics: ['WARRANTY'], buyerContactType: 'ANY' },
  });
  const created = await call('POST', `${base}?marketplaceIds=${US}`, {
    automationDisplayName: 'Warranty',
    automationType: 'AUTO_RESPONSE',
    marketplaceAutomations: [automation(US)],
  });
  assert.equal(created.body.automationStatus, 'ACTIVE');
  const item = (market: string) => `${base}/${created.body.automationId}?marketplaceIds=${market}`;
  const change = { automationDisplayName: 'Warranty', automationStatus: 'DEACTIVATED', marketplaceAutomations: [automation(DE)] };
  assert.equal((await call('PUT', item(US), change)).body.latestAutomationVersion, 2);
  assert.equal((await call('GET', item(US))).status, 404);
  assert.equal((await call('GET', item(DE))).body.automationStatus, 'DEACTIVATED');
  const [listed] = (await call('GET', `${base}?marketplaceIds=${DE}`)).body.automationConfigurations;
  assert.equal(listed.marketplaceAutomations, undefined);
});

test('subscribers are told about orders, reports, listings and money', async (t) => {
  const { mock, call } = await start(t, { now: NOW, rateLimits: false });
  const sqs = { arn: 'arn:aws:sqs:us-east-1:123456789012:orders' };
  const { destinationId } = (await call('POST', '/notifications/v1/destinations', { name: 'queue', resourceSpecification: { sqs } })).body.payload;
  const subscribe = (type: string, more = {}) =>
    call('POST', `/notifications/v1/subscriptions/${type}`, { payloadVersion: '1.0', destinationId, ...more });
  const eventFilter = { eventFilterType: 'ORDER_CHANGE', marketplaceIds: [US] };
  const order = await subscribe('ORDER_CHANGE', { processingDirective: { eventFilter } });
  assert.equal((await subscribe('ORDER_CHANGE')).status, 409);
  const types = ['TRANSACTION_UPDATE', 'REPORT_PROCESSING_FINISHED', 'LISTINGS_ITEM_STATUS_CHANGE', 'LISTINGS_ITEM_MFN_QUANTITY_CHANGE'];
  for (const type of types) assert.equal((await subscribe(type)).status, 200);

  mock.placeOrder({ marketplaceId: DE });
  const { orderId } = mock.placeOrder();
  mock.setOrderStatus(orderId, 'SHIPPED');
  await call('PUT', `/listings/2021-08-01/items/A1/MUG?marketplaceIds=${US}`, {
    productType: 'MUG',
    attributes: { fulfillment_availability: [{ fulfillment_channel_code: 'DEFAULT', quantity: 5 }] },
  });
  await call('POST', '/reports/2021-06-30/reports', { reportType: 'STOCK', marketplaceIds: [US] });
  mock.clock.advance(60_000);

  const sent = mock.notifications.map((entry) => entry.notification);
  const typeOf = (notification: any) => notification.NotificationType ?? notification.notificationType;
  assert.deepEqual(sent.map(typeOf), [
    'ORDER_CHANGE', 'TRANSACTION_UPDATE', 'ORDER_CHANGE', 'LISTINGS_ITEM_STATUS_CHANGE', 'LISTINGS_ITEM_MFN_QUANTITY_CHANGE', 'REPORT_PROCESSING_FINISHED',
  ]);
  assert.equal(sent[2]!.Payload.OrderChangeNotification.Summary.OrderStatus, 'Shipped');
  assert.equal(sent[1]!.Payload.TransactionUpdateNotification.TotalAmount.CurrencyAmount, 16.99);
  assert.equal(sent[5]!.eventTime, '2026-03-01T00:00:03.000Z');
  assert.equal(sent[5]!.payload.reportProcessingFinishedNotification.processingStatus, 'DONE');

  await call('DELETE', '/_local/notifications');
  assert.equal((await call('DELETE', `/notifications/v1/destinations/${destinationId}`)).status, 409);
  const { subscriptionId } = order.body.payload;
  assert.equal((await call('DELETE', `/notifications/v1/subscriptions/ORDER_CHANGE/${subscriptionId}`)).status, 200);
  mock.placeOrder();
  assert.deepEqual((await call('GET', '/_local/notifications')).body.notifications, []);
  // Any type can be sent by hand, or as a test, using Amazon's example.
  assert.equal((await call('POST', '/_local/notifications', { type: 'TRANSACTION_UPDATE' })).body.delivered, 1);
  assert.equal((await call('POST', '/notifications/v1/subscriptions/PRICING_HEALTH/testNotification', { destinationId })).status, 200);
  assert.equal(mock.notifications.length, 2);
  assert.ok(Object.keys(mock.notifications[1]!.notification.payload).length > 0);
});
