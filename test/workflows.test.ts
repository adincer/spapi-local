import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { test } from 'node:test';
import { start, US } from './helpers.ts';

const REPORTS = '/reports/2021-06-30';
const FEEDS = '/feeds/2021-06-30';
const NOW = '2026-03-01T00:00:00Z';
const create = { reportType: 'GET_MERCHANT_LISTINGS_ALL_DATA', marketplaceIds: [US] };

test('a report goes from queued to a document that can be downloaded', async (t) => {
  const { mock, call } = await start(t, { now: NOW, processingMs: 10_000 });
  await call('POST', '/_local/report-templates', { reportType: create.reportType, content: 'sku\tprice\nMUG\t9.99\n', gzip: true });
  const { reportId } = (await call('POST', `${REPORTS}/reports`, create)).body;
  const read = async () => (await call('GET', `${REPORTS}/reports/${reportId}`)).body;
  assert.equal((await read()).processingStatus, 'IN_QUEUE');
  mock.clock.advance(5_000);
  assert.equal((await read()).processingStatus, 'IN_PROGRESS');
  assert.equal((await call('DELETE', `${REPORTS}/reports/${reportId}`)).status, 400);
  mock.clock.advance(5_000);
  const done = await read();
  assert.equal(done.processingStatus, 'DONE');
  const document = (await call('GET', `${REPORTS}/documents/${done.reportDocumentId}`)).body;
  assert.equal(document.compressionAlgorithm, 'GZIP');
  const bytes = Buffer.from(await (await fetch(document.url)).arrayBuffer());
  assert.equal(gunzipSync(bytes).toString(), 'sku\tprice\nMUG\t9.99\n');
  mock.clock.advance(5 * 60_000);
  assert.equal((await fetch(document.url)).status, 403);
});

test('reports can fail, hang or be cancelled', async (t) => {
  const { mock, call } = await start(t, { now: NOW });
  const make = async (type: string) => (await call('POST', `${REPORTS}/reports`, { ...create, reportType: type })).body.reportId;
  mock.setReport({ type: 'BAD', outcome: 'FATAL' });
  mock.setReport({ type: 'SLOW', outcome: 'STUCK' });
  const [bad, slow, cancelled] = [await make('BAD'), await make('SLOW'), await make('FINE')];
  assert.equal((await call('DELETE', `${REPORTS}/reports/${cancelled}`)).status, 200);
  mock.clock.advance(86_400_000);
  const statuses = [];
  for (const id of [bad, slow, cancelled]) statuses.push((await call('GET', `${REPORTS}/reports/${id}`)).body.processingStatus);
  assert.deepEqual(statuses, ['FATAL', 'IN_PROGRESS', 'CANCELLED']);
});

test('report lists follow the nextToken rule', async (t) => {
  const { call } = await start(t, { now: NOW });
  for (let i = 0; i < 3; i++) await call('POST', `${REPORTS}/reports`, create);
  assert.equal((await call('GET', `${REPORTS}/reports`)).status, 400);
  const first = (await call('GET', `${REPORTS}/reports?reportTypes=${create.reportType}&pageSize=2`)).body;
  assert.equal(first.reports.length, 2);
  const next = `${REPORTS}/reports?nextToken=${first.nextToken}`;
  assert.equal((await call('GET', `${next}&pageSize=2`)).status, 400);
  const second = (await call('GET', next)).body;
  assert.equal(second.reports.length, 1);
  assert.equal(second.nextToken, undefined);
});

test('a feed needs its document uploaded first', async (t) => {
  const { mock, call } = await start(t, { now: NOW });
  const { feedDocumentId, url } = (await call('POST', `${FEEDS}/documents`, { contentType: 'application/json; charset=UTF-8' })).body;
  const feed = { feedType: 'JSON_LISTINGS_FEED', marketplaceIds: [US], inputFeedDocumentId: feedDocumentId };
  assert.equal((await call('POST', `${FEEDS}/feeds`, feed)).status, 400);
  const content = JSON.stringify({ header: { sellerId: 'A1' }, messages: [{ messageId: 1 }, { messageId: 2 }] });
  assert.equal((await fetch(url, { method: 'PUT', body: content })).status, 200);
  const { feedId } = (await call('POST', `${FEEDS}/feeds`, feed)).body;
  mock.clock.advance(3_000);
  const { resultFeedDocumentId } = (await call('GET', `${FEEDS}/feeds/${feedId}`)).body;
  const link = (await call('GET', `${FEEDS}/documents/${resultFeedDocumentId}`)).body.url;
  assert.equal(((await (await fetch(link)).json()) as any).summary.messagesAccepted, 2);
  assert.equal((await call('GET', `${FEEDS}/feeds?feedTypes=JSON_LISTINGS_FEED&processingStatuses=DONE`)).body.feeds.length, 1);
});

test('a listing can be created, previewed, patched, found and deleted', async (t) => {
  const { call } = await start(t);
  const base = '/listings/2021-08-01/items/SELLER1';
  const item = `${base}/MUG%2F1?marketplaceIds=${US}`;
  const attributes = {
    item_name: [{ value: 'Mug', language_tag: 'en_US', marketplace_id: US }],
    purchasable_offer: [{ marketplace_id: US, currency: 'USD', our_price: [{ schedule: [{ value_with_tax: 9.99 }] }] }],
    fulfillment_availability: [{ fulfillment_channel_code: 'DEFAULT', quantity: 5 }],
  };
  const all = '&includedData=summaries,attributes,issues,offers,fulfillmentAvailability,procurement,relationships,productTypes';
  assert.equal((await call('PUT', `${item}&mode=VALIDATION_PREVIEW`, { productType: 'MUG', attributes })).body.status, 'VALID');
  assert.equal((await call('GET', item)).status, 404);
  assert.equal((await call('PATCH', item, { productType: 'MUG', patches: [{ op: 'delete', path: '/attributes/x' }] })).body.status, 'INVALID');
  assert.equal((await call('PUT', item, { productType: 'MUG', attributes })).body.status, 'ACCEPTED');
  const patches = [{ op: 'merge', path: '/attributes/fulfillment_availability', value: [{ fulfillment_channel_code: 'DEFAULT', quantity: 2 }] }];
  assert.equal((await call('PATCH', item, { productType: 'MUG', patches })).body.status, 'ACCEPTED');
  const found = (await call('GET', item + all)).body;
  assert.equal(found.sku, 'MUG/1');
  assert.equal(found.offers[0].price.amount, '9.99');
  assert.equal(found.fulfillmentAvailability[0].quantity, 2);
  assert.deepEqual(found.summaries[0].status, ['BUYABLE', 'DISCOVERABLE']);
  assert.equal((await call('GET', `${base}?marketplaceIds=${US}&identifiers=MUG/1&identifiersType=SKU`)).body.numberOfResults, 1);
  assert.equal((await call('DELETE', item)).body.status, 'ACCEPTED');
  assert.equal((await call('GET', item)).status, 404);
});

test('FBA stock adds up, and a repeated idempotency token is ignored', async (t) => {
  const { call } = await start(t);
  await call('POST', '/fba/inventory/v1/items', { sellerSku: 'MUG', marketplaceId: US, productName: 'Mug' });
  const add = (token: string) =>
    call('POST', '/fba/inventory/v1/items/inventory', { inventoryItems: [{ sellerSku: 'MUG', marketplaceId: US, quantity: 4 }] }, { 'x-amzn-idempotency-token': token });
  for (const token of ['a', 'a', 'b']) assert.equal((await add(token)).status, 200);
  const path = `/fba/inventory/v1/summaries?details=true&granularityType=Marketplace&granularityId=${US}&marketplaceIds=${US}`;
  const [summary] = (await call('GET', path)).body.payload.inventorySummaries;
  assert.equal(summary.totalQuantity, 8);
  assert.equal(summary.inventoryDetails.fulfillableQuantity, 8);
});

test('a restricted data token works as an access token', async (t) => {
  const { call } = await start(t);
  const { body } = await call('POST', '/tokens/2021-03-01/restrictedDataToken', {
    restrictedResources: [{ method: 'GET', path: '/orders/v0/orders/{orderId}/address' }],
  });
  assert.equal(body.expiresIn, 3600);
  const headers = { 'x-amz-access-token': body.restrictedDataToken };
  assert.equal((await call('GET', '/orders/v0/orders/902-1111111-1111111/address', undefined, headers)).status, 200);
});
