import assert from 'node:assert/strict';
import { test } from 'node:test';
import { start, US, type Call } from './helpers.ts';

const FINANCES = '/finances/2024-06-19';
const TRANSFERS = '/finances/transfers/2024-06-01';
const DAY = 86_400_000;
const NOW = '2026-03-01T12:00:00Z';

const balances = async (call: Call, query = '') => {
  const { balances } = (await call('GET', `${FINANCES}/balances?marketplaceIds=${US}${query}`)).body;
  const [total] = balances;
  const [available, reserved] = total.balances;
  return [total, available, reserved].map((b: any) => b.amount.currencyAmount);
};
const payouts = async (call: Call) => (await call('GET', `${TRANSFERS}/payouts`)).body.payouts;

async function shippedOrder(mock: any, call: Call, quantity = 2, unitPrice = 50) {
  const order = mock.placeOrder({ items: [{ sellerSku: 'MUG', quantity, unitPrice }] });
  const ship = (units: number, reference: string) =>
    call('POST', `/orders/v0/orders/${order.orderId}/shipmentConfirmation`, {
      marketplaceId: US,
      packageDetail: {
        packageReferenceId: reference, carrierCode: 'UPS', trackingNumber: '1Z', shipDate: NOW,
        orderItems: [{ orderItemId: order.orderItems[0].orderItemId, quantity: units }],
      },
    });
  return { order, ship };
}

test('money from a shipment is deferred, then available, then paid out', async (t) => {
  const { mock, call } = await start(t, { now: NOW, rateLimits: false });
  const { order, ship } = await shippedOrder(mock, call);
  assert.equal((await call('GET', `${FINANCES}/balances`)).body.balances.length, 0);
  await ship(1, '1');
  assert.deepEqual(await balances(call), [42.5, 0, 42.5]);
  await ship(1, '2');
  assert.deepEqual(await balances(call), [85, 0, 85]);

  const read = async () => (await call('GET', `${FINANCES}/transactions?relatedIdentifierName=ORDER_ID&relatedIdentifierValue=${order.orderId}`)).body.payload.transactions;
  let [first] = await read();
  assert.equal((await read()).length, 2);
  assert.equal(first.transactionStatus, 'DEFERRED');
  assert.deepEqual(first.breakdowns.map((b: any) => [b.breakdownType, b.breakdownAmount.currencyAmount]), [['Sales', 50], ['Expenses', -7.5]]);

  mock.clock.advance(7 * DAY);
  assert.deepEqual(await balances(call), [85, 85, 0]);
  const [expected] = (await call('GET', `${TRANSFERS}/payouts/expected`)).body.expectedPayouts;
  assert.equal(expected.amount.currencyAmount, 85);
  assert.equal((await payouts(call)).length, 0);

  mock.clock.advance(Date.parse(expected.scheduledDate) - mock.clock.now());
  let [payout] = await payouts(call);
  assert.equal(payout.amount.currencyAmount, 85);
  assert.equal(payout.currentStatus, 'STARTED');
  assert.equal(payout.id, expected.relatedIdentifiers[0].relatedIdentifierValue);
  assert.deepEqual(await balances(call), [0, 0, 0]);
  mock.clock.advance(2 * DAY);
  [payout] = await payouts(call);
  assert.deepEqual(payout.statusHistory.map((s: any) => s.status), ['STARTED', 'IN_TRANSIT', 'PAID']);

  [first] = await read();
  assert.equal(first.transactionStatus, 'DEFERRED_RELEASED');
  const settled = (await call('GET', `${FINANCES}/transactions?relatedIdentifierName=SETTLEMENT_ID&relatedIdentifierValue=${payout.id}`)).body.payload.transactions;
  assert.equal(settled.length, 2);
  const [summary] = (await call('GET', `${FINANCES}/summary?relatedIdentifierName=SETTLEMENT_ID&relatedIdentifierValue=${payout.id}`)).body.summaries;
  assert.equal(summary.netProceeds.currencyAmount, 85);
  // Past balances don't change when the money leaves.
  assert.deepEqual(await balances(call, '&asOfDate=2026-03-02'), [85, 0, 85]);
});

test('an on-demand payout empties the available balance once a day', async (t) => {
  const { mock, call } = await start(t, { now: NOW, rateLimits: false });
  mock.setFinance({ deferralDays: 0, referralRate: 0.1 });
  const pay = () => call('POST', `${TRANSFERS}/payouts`, { marketplaceId: US, accountType: 'Standard Orders' });
  assert.equal((await pay()).status, 400);
  await (await shippedOrder(mock, call)).ship(2, '1');
  const { payoutReferenceId } = (await pay()).body;
  // Shipped in the same instant, but after the payout.
  await (await shippedOrder(mock, call, 1, 10)).ship(1, '1');
  assert.deepEqual(await balances(call), [9, 9, 0]);
  const [payout] = await payouts(call);
  assert.deepEqual([payout.id, payout.type, payout.amount.currencyAmount], [payoutReferenceId, 'ON_DEMAND', 90]);
  assert.equal((await pay()).status, 400);
  mock.clock.advance(DAY);
  assert.equal((await pay()).status, 200);
  assert.deepEqual(await balances(call), [0, 0, 0]);
});

test('payouts and open balances always add up to all transactions', async (t) => {
  const { mock, call } = await start(t, { now: NOW, orders: 60, rateLimits: false });
  await call('POST', '/_local/transactions', { amount: -5000, type: 'ServiceFee', postedDate: '2026-02-16T00:00:00Z' });
  await call('POST', '/_local/transactions', { amount: '-12.34', type: 'Adjustment' });
  mock.clock.advance(5 * DAY);
  let total = 0;
  let token = '';
  do {
    const { payload } = (await call('GET', `${FINANCES}/transactions?postedAfter=2020-01-01T00:00:00Z${token && `&nextToken=${token}`}`)).body;
    for (const entry of payload.transactions) total += Math.round(entry.totalAmount.currencyAmount * 100);
    token = payload.nextToken ?? '';
  } while (token);
  const paid = (await payouts(call)).reduce((sum: number, p: any) => sum + Math.round(p.amount.currencyAmount * 100), 0);
  const [balance] = await balances(call);
  assert.equal(paid + Math.round(balance * 100), total);
  assert.ok(balance < 0, 'a negative balance is carried forward');
  assert.equal((await call('GET', `${TRANSFERS}/payouts/expected`)).body.expectedPayouts[0].status, 'NO_PAYOUT_EXPECTED');
});

test('Finances v0 shows the same money, without deferred events', async (t) => {
  const { mock, call } = await start(t, { now: NOW, rateLimits: false });
  const { order, ship } = await shippedOrder(mock, call);
  await ship(2, '1');
  const events = async () => (await call('GET', `/finances/v0/orders/${order.orderId}/financialEvents`)).body.payload.FinancialEvents;
  assert.deepEqual(await events(), {});
  mock.clock.advance(7 * DAY);
  await call('POST', '/_local/transactions', { orderId: order.orderId, amount: -50 });
  const { ShipmentEventList, RefundEventList } = await events();
  assert.equal(ShipmentEventList[0].ShipmentItemList[0].ItemFeeList[0].FeeAmount.CurrencyAmount, -15);
  assert.equal(RefundEventList.length, 1);
  const [open] = (await call('GET', '/finances/v0/financialEventGroups')).body.payload.FinancialEventGroupList;
  assert.equal(open.ProcessingStatus, 'Open');
  assert.equal(open.OriginalTotal.CurrencyAmount, 35);
  const inGroup = await call('GET', `/finances/v0/financialEventGroups/${open.FinancialEventGroupId}/financialEvents`);
  assert.equal(inGroup.body.payload.FinancialEvents.ShipmentEventList.length, 1);
});

test('order metrics follow local days, also across a clock change', async (t) => {
  const { mock, call } = await start(t, { now: '2026-03-20T00:00:00Z', rateLimits: false });
  // In Los Angeles, 8 March 2026 has 23 hours.
  for (const createdTime of ['2026-03-08T07:59:00Z', '2026-03-08T08:00:00Z', '2026-03-09T06:59:00Z', '2026-03-09T07:00:00Z']) {
    mock.placeOrder({ createdTime, items: [{ quantity: 2, unitPrice: 10 }] });
  }
  mock.placeOrder({ createdTime: '2026-03-08T12:00:00Z', status: 'CANCELLED' });
  const metrics = (query: string) => call('GET', `/sales/v1/orderMetrics?marketplaceIds=${US}&${query}`);
  const interval = 'interval=2026-03-07T00:00:00-08:00--2026-03-10T00:00:00-07:00';
  const { payload } = (await metrics(`${interval}&granularity=Day&granularityTimeZone=America/Los_Angeles`)).body;
  assert.deepEqual(payload.map((p: any) => p.orderCount), [1, 2, 1]);
  assert.equal(payload[1].interval, '2026-03-08T00:00-08:00--2026-03-09T00:00-07:00');
  assert.deepEqual([payload[1].unitCount, payload[1].totalSales.amount, payload[1].averageUnitPrice.amount], [4, '40.00', '10.00']);
  assert.equal((await metrics(`${interval}&granularity=Total`)).body.payload[0].orderCount, 4);
  assert.equal((await metrics(`${interval}&granularity=Day`)).status, 400);
  assert.equal((await metrics(`${interval}&granularity=Day&granularityTimeZone=UTC`)).status, 400);
  assert.equal((await metrics('interval=2026-03-07--2026-03-08&granularity=Total')).status, 400);
  const weeks = (await metrics('interval=2026-03-04T00:00:00Z--2026-03-18T00:00:00Z&granularity=Week&granularityTimeZone=UTC')).body.payload;
  assert.deepEqual(weeks.map((w: any) => w.interval.slice(0, 10)), ['2026-03-04', '2026-03-09', '2026-03-16']);
});
