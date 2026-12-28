import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { test } from 'node:test';
import { start, US } from './helpers.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = '2026-03-01T00:00:00Z';
const address = { name: 'Shop', addressLine1: '1 Dock Road', city: 'Austin', stateOrRegion: 'TX', countryCode: 'US', postalCode: '73301' };
const parcel = (reference: string, items: object[] = [{ quantity: 1 }]) => ({
  packageClientReferenceId: reference,
  dimensions: { length: 10, width: 10, height: 10, unit: 'INCH' },
  weight: { unit: 'KILOGRAM', value: 1.5 },
  insuredValue: { value: 20, unit: 'USD' },
  items,
});
const document = (format: string) => ({
  format, size: { width: 4, length: 6, unit: 'INCH' }, needFileJoining: false, requestedDocumentTypes: ['LABEL'],
});

test('a Shipping v2 label ships an Amazon order, and tracking follows the clock', async (t) => {
  const { mock, call } = await start(t, { now: NOW, rateLimits: false });
  const { orderId, orderItems } = mock.placeOrder({ items: [{ quantity: 3 }] });
  const request = {
    shipFrom: address,
    packages: [parcel('A', [{ quantity: 2, itemIdentifier: orderItems[0].orderItemId }])],
    channelDetails: { channelType: 'AMAZON', amazonOrderDetails: { orderId } },
  };
  const quote = (await call('POST', '/shipping/v2/shipments/rates', request)).body.payload;
  assert.deepEqual(quote.rates.map((rate: any) => rate.totalCharge), [{ value: 8.4, unit: 'USD' }, { value: 19, unit: 'USD' }]);
  const body = { requestToken: quote.requestToken, rateId: quote.rates[0].rateId, requestedDocumentSpecification: document('PNG') };
  const buy = async () => (await call('POST', '/shipping/v2/shipments', body, { 'x-amzn-IdempotencyKey': 'once' })).body.payload;
  const { shipmentId, packageDocumentDetails } = await buy();
  assert.equal((await buy()).shipmentId, shipmentId);
  const [{ trackingId, packageDocuments }] = packageDocumentDetails;
  assert.equal(Buffer.from(packageDocuments[0].contents, 'base64').subarray(1, 4).toString(), 'PNG');

  const { order } = (await call('GET', `/orders/2026-01-01/orders/${orderId}?includedData=FULFILLMENT,PACKAGES`)).body;
  assert.equal(order.fulfillment.fulfillmentStatus, 'PARTIALLY_SHIPPED');
  assert.equal(order.packages[0].trackingNumber, trackingId);

  const track = async () => (await call('GET', `/shipping/v2/tracking?trackingId=${trackingId}&carrierId=LOCAL_CARRIER`)).body.payload;
  assert.equal((await track()).summary.status, 'PreTransit');
  mock.clock.advance(5 * HOUR);
  assert.equal((await track()).summary.status, 'InTransit');
  assert.equal((await call('PUT', `/shipping/v2/shipments/${shipmentId}/cancel`)).status, 400);
  mock.clock.advance(5 * DAY);
  const { summary, eventHistory } = await track();
  assert.deepEqual([summary.status, eventHistory.length], ['Delivered', 5]);
  await call('PUT', `/_local/deliveries/${trackingId}`, { outcome: 'Lost' });
  assert.equal((await track()).summary.status, 'Lost');

  const late = await call('POST', '/shipping/v2/shipments', body);
  assert.equal(late.body.errors[0].code, 'TOKEN_EXPIRED');
});

test('other Shipping v2 shipments can be bought in one call, cancelled and collected', async (t) => {
  const { call } = await start(t, { now: NOW, rateLimits: false });
  const request = {
    shipFrom: address, shipTo: { ...address, name: 'Buyer' }, packages: [parcel('A'), parcel('B')],
    channelDetails: { channelType: 'EXTERNAL' }, labelSpecifications: document('PDF'), serviceSelection: { serviceId: ['LOCAL_EXPRESS'] },
  };
  const bought = (await call('POST', '/shipping/v2/oneClickShipment', request)).body.payload;
  assert.equal(bought.totalCharge.value, 38);
  const label = (await call('GET', `/shipping/v2/shipments/${bought.shipmentId}/documents?packageClientReferenceId=B&format=ZPL`)).body.payload;
  assert.match(Buffer.from(label.packageDocumentDetail.packageDocuments[0].contents, 'base64').toString(), /^\^XA[\s\S]*\^XZ$/);
  assert.equal((await call('GET', `/shipping/v2/shipments/${bought.shipmentId}/documents?packageClientReferenceId=C`)).status, 404);

  const direct = (await call('POST', '/shipping/v2/shipments/directPurchase', request)).body.payload;
  assert.equal((await call('PUT', `/shipping/v2/shipments/${direct.shipmentId}/cancel`)).status, 200);
  const { trackingId } = direct.packageDocumentDetailList[0];
  const tracking = await call('GET', `/shipping/v2/tracking?trackingId=${trackingId}&carrierId=LOCAL_CARRIER`);
  assert.equal(tracking.body.payload.summary.status, 'PickupCancelled');

  const waiting = async () => (await call('PUT', '/shipping/v2/unmanifestedShipments', {})).body.unmanifestedCarrierInformationList;
  assert.equal((await waiting())[0].unmanifestedShipmentLocationList.length, 1);
  assert.equal((await call('POST', '/shipping/v2/collectionForms', { carrierId: 'LOCAL_CARRIER' })).status, 200);
  assert.deepEqual(await waiting(), []);
  const [form] = (await call('PUT', '/shipping/v2/collectionForms/history', {})).body.collectionFormsHistoryRecordList;
  const { collectionsFormDocument } = (await call('GET', `/shipping/v2/collectionForms/${form.collectionFormId}`)).body;
  assert.match(Buffer.from(collectionsFormDocument.base64EncodedContent, 'base64').toString('latin1'), /^%PDF/);

  const link = { carrierAccountType: 'SHIPPER_ACCOUNT', carrierAccountAttributes: [] };
  for (const method of ['PUT', 'POST']) assert.equal((await call(method, '/shipping/v2/carrierAccounts/UPS', link)).body.registrationStatus, 'ACTIVE');
  assert.equal((await call('PUT', '/shipping/v2/carrierAccounts', {})).body.activeAccounts.length, 2);
  assert.equal((await call('PUT', '/shipping/v2/carrierAccounts/UPS/unlink', {})).body.isUnlinked, true);
  assert.deepEqual((await call('PUT', '/shipping/v2/carrierAccounts', {})).body.activeAccounts, []);

  const claim = { trackingId, claimReason: 'LOST_IN_TRANSIT', settlementType: 'REFUND' };
  assert.equal((await call('POST', '/shipping/v2/claims', claim)).status, 201);
  assert.equal((await call('POST', '/shipping/v2/ndrFeedback', { trackingId, ndrAction: 'REATTEMPT' })).status, 204);
});

test('Shipping v1 shipments are created, paid for and tracked', async (t) => {
  const { mock, call } = await start(t, { now: NOW, rateLimits: false });
  const money = { value: 10, unit: 'USD' };
  const weight = { unit: 'lb', value: 2 };
  const dimensions = { length: 4, width: 4, height: 4, unit: 'IN' };
  const containers = [{ containerReferenceId: 'C1', value: money, dimensions, items: [{ quantity: 1, unitPrice: money, unitWeight: weight, title: 'Mug' }], weight }];
  const shipment = { clientReferenceId: 'R1', shipFrom: address, shipTo: address, containers };
  const labelSpecification = { labelFormat: 'PNG', labelStockSize: '4x6' };
  const { shipmentId, eligibleRates } = (await call('POST', '/shipping/v1/shipments', shipment)).body.payload;
  assert.equal(eligibleRates.length, 3);
  const purchase = () => call('POST', `/shipping/v1/shipments/${shipmentId}/purchaseLabels`, { rateId: eligibleRates[2].rateId, labelSpecification });
  const { trackingId } = (await purchase()).body.payload.labelResults[0];
  assert.equal((await purchase()).status, 400);
  assert.equal((await call('GET', `/shipping/v1/shipments/${shipmentId}`)).body.payload.acceptedRate.serviceType, 'Amazon Shipping Premium');
  assert.equal((await call('POST', `/shipping/v1/shipments/${shipmentId}/containers/${trackingId}/label`, { labelSpecification })).status, 200);
  mock.clock.advance(DAY);
  assert.equal((await call('GET', `/shipping/v1/tracking/${trackingId}`)).body.payload.summary.status, 'Delivered');

  const direct = await call('POST', '/shipping/v1/purchaseShipment', { ...shipment, serviceType: 'Amazon Shipping Ground', labelSpecification });
  assert.equal((await call('POST', `/shipping/v1/shipments/${direct.body.payload.shipmentId}/cancel`)).status, 200);
  const rates = { shipFrom: address, shipTo: address, serviceTypes: ['Amazon Shipping Ground'], containerSpecifications: [{ dimensions, weight }] };
  assert.equal((await call('POST', '/shipping/v1/rates', rates)).body.payload.serviceRates[0].totalCharge.value, 7.2);
  assert.equal((await call('GET', '/shipping/v1/account')).status, 200);
});

test('Merchant Fulfillment sells a label, ships the order and refunds a cancelled label', async (t) => {
  const { mock, call } = await start(t, { now: NOW, rateLimits: false });
  const { orderId, orderItems } = mock.placeOrder();
  const from = { Name: 'Shop', AddressLine1: '1 Dock Road', Email: 'shop@example.com', City: 'Austin', PostalCode: '73301', CountryCode: 'US', Phone: '5550100' };
  const details = {
    AmazonOrderId: orderId,
    ItemList: [{ OrderItemId: orderItems[0].orderItemId, Quantity: 1 }],
    ShipFromAddress: from,
    PackageDimensions: { Length: 5, Width: 5, Height: 5, Unit: 'inches' },
    Weight: { Value: 10, Unit: 'oz' },
    MustArriveByDate: '2026-03-04T00:00:00Z',
    ShippingServiceOptions: { DeliveryExperience: 'NoTracking', CarrierWillPickUp: false, LabelFormat: 'PDF' },
  };
  const { payload } = (await call('POST', '/mfn/v0/eligibleShippingServices', { ShipmentRequestDetails: details })).body;
  assert.deepEqual(payload.ShippingServiceList.map((service: any) => service.ShippingServiceId), ['LOCAL_EXPRESS']);
  assert.equal(payload.RejectedShippingServiceList.length, 1);
  const buy = () => call('POST', '/mfn/v0/shipments', { ShipmentRequestDetails: details, ShippingServiceId: 'LOCAL_EXPRESS' });
  const shipment = (await buy()).body.payload;
  assert.equal((await buy()).status, 400);
  const { Contents, Checksum } = shipment.Label.FileContents;
  const file = gunzipSync(Buffer.from(Contents, 'base64'));
  assert.match(file.toString('latin1'), /^%PDF-1\.4[\s\S]*%%EOF\n$/);
  assert.equal(createHash('md5').update(file).digest('base64'), Checksum);
  assert.equal((await call('GET', `/orders/2026-01-01/orders/${orderId}?includedData=FULFILLMENT`)).body.order.fulfillment.fulfillmentStatus, 'SHIPPED');

  const cancelled = await call('DELETE', `/mfn/v0/shipments/${shipment.ShipmentId}`);
  assert.equal(cancelled.body.payload?.Status, 'RefundPending', JSON.stringify(cancelled.body));
  mock.clock.advance(DAY);
  assert.equal((await call('GET', `/mfn/v0/shipments/${shipment.ShipmentId}`)).body.payload.Status, 'RefundApplied');
  const inputs = { ShippingServiceId: 'LOCAL_EXPRESS', ShipFromAddress: from, OrderId: orderId };
  assert.equal((await call('POST', '/mfn/v0/additionalSellerInputs', inputs)).status, 200);
});

test('an Easy Ship order is shipped when its package is picked up', async (t) => {
  const { mock, call } = await start(t, { now: NOW, rateLimits: false });
  const [first, second] = [mock.placeOrder().orderId, mock.placeOrder().orderId];
  const base = '/easyShip/2022-03-23';
  const size = { packageDimensions: { length: 30, width: 20, height: 10, unit: 'cm' }, packageWeight: { value: 900, unit: 'g' } };
  const { timeSlots } = (await call('POST', `${base}/timeSlot`, { marketplaceId: US, amazonOrderId: first, ...size })).body;
  const schedule = (slot: object) =>
    call('POST', `${base}/package`, { amazonOrderId: first, marketplaceId: US, packageDetails: { packageTimeSlot: slot } });
  assert.equal((await schedule({ slotId: 'nope' })).status, 400);
  const scheduled = (await schedule(timeSlots[0])).body;
  assert.deepEqual([scheduled.packageStatus, scheduled.packageWeight.value], ['ReadyForPickup', 900]);
  const updatePackageDetailsList = [{ scheduledPackageId: scheduled.scheduledPackageId, packageTimeSlot: timeSlots[1] }];
  const moved = await call('PATCH', `${base}/package`, { marketplaceId: US, updatePackageDetailsList });
  assert.equal(moved.body.packages[0].packageTimeSlot.slotId, timeSlots[1].slotId);

  const orderScheduleDetailsList = [{ amazonOrderId: first }, { amazonOrderId: second }];
  const bulk = (await call('POST', `${base}/packages/bulk`, { marketplaceId: US, orderScheduleDetailsList, labelFormat: 'PDF' })).body;
  assert.deepEqual([bulk.scheduledPackages.length, bulk.rejectedOrders[0].amazonOrderId], [1, first]);
  assert.match(await (await fetch(bulk.printableDocumentsUrl)).text(), /^%PDF/);

  const v0 = async () => (await call('GET', `/orders/v0/orders/${first}`)).body.payload;
  assert.deepEqual([(await v0()).OrderStatus, (await v0()).EasyShipShipmentStatus], ['Unshipped', 'PendingPickUp']);
  mock.clock.advance(3 * DAY);
  assert.deepEqual([(await v0()).OrderStatus, (await v0()).EasyShipShipmentStatus], ['Shipped', 'AtOriginFC']);
  assert.equal((await v0()).LastUpdateDate, timeSlots[1].endTime);
  mock.clock.advance(3 * DAY);
  const read = await call('GET', `${base}/package?amazonOrderId=${first}&marketplaceId=${US}`);
  assert.equal(read.body.packageStatus, 'Delivered');
});

test('Data Kiosk queries finish with the rows you set', async (t) => {
  const { mock, call } = await start(t, { now: NOW, processingMs: 10_000, rateLimits: false });
  const base = '/dataKiosk/2023-11-15';
  const rows = [{ date: '2026-02-01', sales: 5 }, { date: '2026-02-02', sales: 7 }];
  await call('POST', '/_local/query-results', { match: 'salesAndTraffic', rows });
  await call('POST', '/_local/query-results', { match: 'economics', outcome: 'FATAL' });
  const create = (field: string) => call('POST', `${base}/queries`, { query: `query Q { ${field} { date } }` });
  const ids = [];
  for (const field of ['salesAndTraffic', 'economics', 'empty', 'cancelled']) ids.push((await create(field)).body.queryId);
  assert.equal((await call('POST', `${base}/queries`, { query: 'query Q { a ' })).status, 400);
  const read = async (id: string) => (await call('GET', `${base}/queries/${id}`)).body;
  assert.equal((await read(ids[0])).processingStatus, 'IN_QUEUE');
  mock.clock.advance(5_000);
  for (let i = 0; i < 2; i++) assert.equal((await call('DELETE', `${base}/queries/${ids[3]}`)).status, 204);
  mock.clock.advance(5_000);

  const [done, failed, empty, cancelled] = [await read(ids[0]), await read(ids[1]), await read(ids[2]), await read(ids[3])];
  assert.deepEqual([done, failed, empty, cancelled].map((query) => query.processingStatus), ['DONE', 'FATAL', 'DONE', 'CANCELLED']);
  assert.ok(failed.errorDocumentId);
  assert.equal(empty.dataDocumentId, undefined);
  const { documentUrl } = (await call('GET', `${base}/documents/${done.dataDocumentId}`)).body;
  const text = await (await fetch(documentUrl)).text();
  assert.deepEqual(text.trim().split('\n').map((line) => JSON.parse(line)), rows);
  const first = (await call('GET', `${base}/queries?processingStatuses=DONE&pageSize=1`)).body;
  assert.equal(first.queries.length, 1);
  assert.equal((await call('GET', `${base}/queries?processingStatuses=DONE&pageSize=1&paginationToken=${first.pagination.nextToken}`)).body.queries.length, 1);
});
