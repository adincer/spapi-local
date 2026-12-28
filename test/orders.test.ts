import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startSpapiLocal } from '../src/index.ts';
import { start, US } from './helpers.ts';

const ORDERS = '/orders/2026-01-01/orders';
const SINCE = 'createdAfter=2020-01-01T00:00:00Z';

const shipment = (order: any, quantity: number, reference = '1') => ({
  marketplaceId: US,
  packageDetail: {
    packageReferenceId: reference,
    carrierCode: 'UPS',
    trackingNumber: '1Z999',
    shipDate: '2026-05-01T10:00:00Z',
    orderItems: [{ orderItemId: order.orderItems[0].orderItemId, quantity }],
  },
});

test('an order ships in parts until it is SHIPPED', async (t) => {
  const { mock, call } = await start(t);
  const order = mock.placeOrder({ items: [{ sellerSku: 'MUG', quantity: 3, unitPrice: '10.10' }] });
  const path = `/orders/v0/orders/${order.orderId}/shipmentConfirmation`;
  const read = async () => (await call('GET', `${ORDERS}/${order.orderId}?includedData=FULFILLMENT,PACKAGES,PROCEEDS`)).body.order;

  assert.equal((await read()).fulfillment.fulfillmentStatus, 'UNSHIPPED');
  assert.equal((await read()).proceeds.grandTotal.amount, '30.30');
  assert.equal((await call('POST', path, shipment(order, 1))).status, 204);
  assert.equal((await read()).fulfillment.fulfillmentStatus, 'PARTIALLY_SHIPPED');
  assert.equal((await call('POST', path, shipment(order, 3, '2'))).status, 400);
  // The failed call changed nothing, and resending package 1 replaces it.
  assert.equal((await call('POST', path, shipment(order, 2))).status, 204);
  assert.equal((await call('POST', path, shipment(order, 1, '2'))).status, 204);
  const done = await read();
  assert.equal(done.fulfillment.fulfillmentStatus, 'SHIPPED');
  assert.deepEqual(done.packages.map((p: any) => p.packageItems[0].quantity), [2, 1]);
  assert.equal(done.orderItems[0].fulfillment.quantityUnfulfilled, 0);
});

test('only requested data sets are returned', async (t) => {
  const { mock, call } = await start(t);
  const { orderId } = mock.placeOrder();
  const plain = (await call('GET', `${ORDERS}/${orderId}`)).body.order;
  for (const part of ['buyer', 'recipient', 'fulfillment', 'proceeds', 'packages']) assert.ok(!(part in plain), part);
  assert.ok(!('proceeds' in plain.orderItems[0]));
  const buyer = (await call('GET', `${ORDERS}/${orderId}?includedData=BUYER`)).body.order;
  assert.equal(buyer.buyer.buyerName, 'Test Buyer');
});

test('search filters and pages through every order once', async (t) => {
  const { call } = await start(t, { orders: 12 });
  const seen: string[] = [];
  let token = '';
  let pages = 0;
  do {
    const { status, body } = await call('GET', `${ORDERS}?${SINCE}&maxResultsPerPage=5${token && `&paginationToken=${token}`}`);
    assert.equal(status, 200);
    seen.push(...body.orders.map((o: any) => o.orderId));
    token = body.pagination?.nextToken ?? '';
    pages++;
  } while (token);
  assert.equal(pages, 3);
  assert.equal(new Set(seen).size, 12);

  const shipped = (await call('GET', `${ORDERS}?${SINCE}&fulfillmentStatuses=SHIPPED,CANCELLED&includedData=FULFILLMENT`)).body.orders;
  assert.equal(shipped.length, 6);
  assert.equal((await call('GET', `${ORDERS}?${SINCE}&marketplaceIds=A1PA6795UKMFR9`)).body.orders.length, 0);
});

test('a pagination token is tied to its filters and expires after a day', async (t) => {
  const { mock, call } = await start(t, { orders: 3 });
  const first = (await call('GET', `${ORDERS}?${SINCE}&maxResultsPerPage=1`)).body.pagination.nextToken;
  assert.equal((await call('GET', `${ORDERS}?${SINCE}&fulfilledBy=AMAZON&paginationToken=${first}`)).status, 400);
  assert.equal((await call('GET', `${ORDERS}?${SINCE}&paginationToken=nonsense`)).status, 400);
  mock.clock.advance(25 * 3_600_000);
  assert.equal((await call('GET', `${ORDERS}?${SINCE}&paginationToken=${first}`)).status, 400);
});

test('search enforces the date rules in the model', async (t) => {
  const { call } = await start(t);
  for (const query of [
    '',
    `?${SINCE}&lastUpdatedAfter=2020-01-01T00:00:00Z`,
    `?${SINCE}&lastUpdatedBefore=2020-02-01T00:00:00Z`,
    `?${SINCE}&createdBefore=2019-01-01T00:00:00Z`,
    `?${SINCE}&createdBefore=2999-01-01T00:00:00Z`,
    `?${SINCE}&maxResultsPerPage=101`,
    '?createdAfter=yesterday',
    `?${SINCE}&fulfillmentStatuses=Shipped`,
  ]) {
    assert.equal((await call('GET', ORDERS + query)).status, 400, query);
  }
});

test('cancelling works once, and not after shipping', async (t) => {
  const { mock, call } = await start(t, { rateLimits: false });
  const { orderId } = mock.placeOrder();
  const cancel = (id: string, body: unknown = { cancelReasonCode: 'NO_INVENTORY' }) => call('PUT', `${ORDERS}/${id}/cancellation`, body);
  assert.equal((await cancel(orderId, { cancelReasonCode: 'BORED' })).status, 400);
  assert.equal((await cancel(orderId)).status, 202);
  assert.equal((await cancel(orderId)).status, 400);
  assert.equal((await cancel(mock.placeOrder({ status: 'SHIPPED' }).orderId)).status, 400);
  assert.equal((await cancel('902-0000000-0000000')).status, 404);
  assert.equal((await cancel('TEST_CASE_400')).status, 400);
  const { order } = (await call('GET', `${ORDERS}/${orderId}?includedData=FULFILLMENT,CANCELLATION`)).body;
  assert.equal(order.fulfillment.fulfillmentStatus, 'CANCELLED');
  assert.equal(order.orderItems[0].cancellation.cancellationExecution.cancelReason, 'NO_INVENTORY');
});

test('the same seed gives the same orders', async (t) => {
  const options = { orders: 4, now: '2026-03-01T00:00:00Z' };
  const a = await start(t, options);
  const b = await start(t, options);
  const c = await start(t, { ...options, seed: 'other' });
  const read = async (call: typeof a.call) => (await call('GET', `${ORDERS}?${SINCE}`)).body;
  assert.deepEqual(await read(a.call), await read(b.call));
  assert.notDeepEqual(await read(a.call), await read(c.call));
});

test('orders survive a restart when a database file is given', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'spapi-local-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const db = join(folder, 'data.sqlite');
  const first = await startSpapiLocal({ db, orders: 2 });
  const { orderId } = first.placeOrder();
  await first.stop();
  const { mock, call } = await start(t, { db, orders: 2 });
  assert.equal((await call('GET', `${ORDERS}?${SINCE}`)).body.orders.length, 3);
  assert.equal((await call('GET', `${ORDERS}/${orderId}`)).status, 200);
  assert.notEqual(mock.placeOrder().orderId, orderId);
});
