import assert from 'node:assert/strict';
import { test } from 'node:test';
import { start, US } from './helpers.ts';

const NOW = '2026-03-01T00:00:00Z';
const CATALOG = '/catalog/2022-04-01/items';
const V0 = '/products/pricing/v0';

test('listings, orders and stock of one SKU share a catalog item', async (t) => {
  const { mock, call } = await start(t, { rateLimits: false });
  mock.putListing('MUG', { marketplaceId: US, title: 'Blue Mug', price: 12.5, quantity: 3 });
  const { asin, title, price } = mock.placeOrder({ items: [{ sellerSku: 'MUG' }] }).orderItems[0].product;
  assert.deepEqual([title, price.unitPrice.amount], ['Blue Mug', '12.50']);
  const all = 'attributes,classifications,dimensions,identifiers,images,productTypes,relationships,salesRanks,summaries,vendorDetails';
  const item = (await call('GET', `${CATALOG}/${asin}?marketplaceIds=${US}&includedData=${all}`)).body;
  assert.equal(item.summaries[0].itemName, 'Blue Mug');
  assert.deepEqual(item.identifiers[0].identifiers, [{ identifierType: 'SKU', identifier: 'MUG' }]);
  assert.equal((await call('GET', `${CATALOG}/B000000000?marketplaceIds=${US}`)).status, 404);

  mock.setProduct({ asin, brand: 'Acme', identifiers: { EAN: '4006381333931' }, data: { images: [{ marketplaceId: US, images: [] }] } });
  const search = async (query: string) => (await call('GET', `${CATALOG}?marketplaceIds=${US}&${query}`)).body;
  assert.equal((await search('keywords=mug,acme')).items[0].asin, asin);
  assert.deepEqual((await search('keywords=mug')).refinements.brands, [{ brandName: 'Acme', numberOfResults: 1 }]);
  assert.equal((await search('identifiersType=EAN&identifiers=4006381333931')).numberOfResults, 1);
  assert.equal((await search('identifiersType=SKU&identifiers=MUG&sellerId=ASPAPILOCAL')).numberOfResults, 1);
  assert.equal((await search('keywords=lamp')).numberOfResults, 0);
  assert.equal((await call('GET', `${CATALOG}?marketplaceIds=${US}`)).status, 400);
});

test('prices and the Buy Box follow your listing and the competitors you set', async (t) => {
  const { mock, call } = await start(t, { rateLimits: false });
  mock.putListing('MUG/1', { marketplaceId: US, title: 'Mug', price: 12, quantity: 3 });
  const { asin } = mock.setProduct({ sellerSku: 'MUG/1', salesRank: 42 });
  const foep = async () => {
    const requests = [{ marketplaceId: US, sku: 'MUG/1', method: 'GET', uri: '/products/pricing/2022-05-01/offer/featuredOfferExpectedPrice' }];
    const { body } = await call('POST', '/batches/products/pricing/2022-05-01/offer/featuredOfferExpectedPrice', { requests });
    return body.responses[0].body.featuredOfferExpectedPriceResults[0];
  };
  assert.equal((await foep()).resultStatus, 'NO_COMPETING_OFFER');
  mock.setProduct({
    asin,
    offers: [
      { sellerId: 'RIVAL', price: 10, shipping: 1.5, fulfilledBy: 'AMAZON' },
      { sellerId: 'USED', price: 4, condition: 'used_good' },
    ],
  });

  const own = (await call('GET', `${V0}/price?MarketplaceId=${US}&ItemType=Sku&Skus=${encodeURIComponent('MUG/1')},NOPE`)).body.payload;
  assert.equal(own[0].Product.Offers[0].BuyingPrice.ListingPrice.Amount, 12);
  assert.equal(own[1].status, 'ClientError');
  const [competitive] = (await call('GET', `${V0}/competitivePrice?MarketplaceId=${US}&ItemType=Asin&Asins=${asin}`)).body.payload;
  const { CompetitivePrices, NumberOfOfferListings } = competitive.Product.CompetitivePricing;
  assert.deepEqual([CompetitivePrices[0].Price.LandedPrice.Amount, CompetitivePrices[0].belongsToRequester], [11.5, false]);
  assert.equal(NumberOfOfferListings.at(-1).Count, 3);
  assert.equal(competitive.Product.SalesRankings[0].Rank, 42);

  const offers = (await call('GET', `${V0}/items/${asin}/offers?MarketplaceId=${US}&ItemCondition=New`)).body.payload;
  assert.deepEqual(offers.Offers.map((offer: any) => [offer.SellerId, offer.IsBuyBoxWinner]), [['RIVAL', true], ['ASPAPILOCAL', false]]);
  assert.equal(offers.Summary.BuyBoxPrices[0].LandedPrice.Amount, 11.5);
  const result = await foep();
  assert.equal(result.featuredOfferExpectedPrice.listingPrice.amount, 11.49);
  assert.equal(result.competingFeaturedOffer.offerIdentifier.sellerId, 'RIVAL');

  // Taking the suggested price wins the Buy Box.
  mock.putListing('MUG/1', { marketplaceId: US, title: 'Mug', price: 11.49, quantity: 3 });
  const request = { MarketplaceId: US, ItemCondition: 'New', method: 'GET' };
  const requests = ['MUG%2F1', 'NOPE'].map((sku) => ({ ...request, uri: `${V0}/listings/${sku}/offers` }));
  const { responses } = (await call('POST', `/batches${V0}/listingOffers`, { requests })).body;
  assert.equal(responses[0].body.payload.Summary.BuyBoxPrices[0].sellerId, 'ASPAPILOCAL');
  assert.equal(responses[1].status.statusCode, 400);
  const batch = await call('POST', `/batches${V0}/itemOffers`, { requests: [{ ...request, uri: `${V0}/items/${asin}/offers` }] });
  assert.equal(batch.body.responses[0].body.payload.Summary.TotalOfferCount, 2);

  const includedData = ['featuredBuyingOptions', 'referencePrices', 'lowestPricedOffers', 'similarItems'];
  const summary = await call('POST', '/batches/products/pricing/2022-05-01/items/competitiveSummary', {
    requests: [{ asin, marketplaceId: US, includedData, method: 'GET', uri: '/products/pricing/2022-05-01/items/competitiveSummary' }],
  });
  assert.equal(summary.body.responses[0].body.featuredBuyingOptions[0].segmentedFeaturedOffers[0].sellerId, 'ASPAPILOCAL');
});

test('a fee estimate matches what a shipment is charged', async (t) => {
  const { mock, call } = await start(t, { now: NOW, rateLimits: false });
  mock.setFinance({ referralRate: 0.08, fbaFeePerUnit: 4.1 });
  mock.putListing('MUG', { marketplaceId: US, title: 'Mug', price: 25, quantity: 3 });
  const request = { MarketplaceId: US, IsAmazonFulfilled: true, PriceToEstimateFees: { ListingPrice: { CurrencyCode: 'USD', Amount: 25 } }, Identifier: 'x' };
  const estimate = async (sku: string, FeesEstimateRequest: object = request) =>
    (await call('POST', `/products/fees/v0/listings/${sku}/feesEstimate`, { FeesEstimateRequest })).body.payload.FeesEstimateResult;
  const { FeesEstimate } = await estimate('MUG');
  assert.equal(FeesEstimate.TotalFeesEstimate.Amount, 6.1);
  const { orderId } = mock.placeOrder({ items: [{ sellerSku: 'MUG' }], fulfilledBy: 'AMAZON', status: 'SHIPPED' });
  const { transactions } = (await call('GET', `/finances/2024-06-19/transactions?postedAfter=2026-02-01T00:00:00Z&relatedIdentifierName=ORDER_ID&relatedIdentifierValue=${orderId}`)).body.payload;
  assert.equal(transactions[0].totalAmount.currencyAmount, 25 - 6.1);
  // python-amazon-sp-api sends null for prices it doesn't have.
  const { ListingPrice } = request.PriceToEstimateFees;
  assert.equal((await estimate('MUG', { ...request, PriceToEstimateFees: { ListingPrice, Shipping: null } })).Status, 'Success');
  assert.equal((await estimate('NOPE')).Status, 'ClientError');
  assert.equal((await estimate('MUG', { ...request, PriceToEstimateFees: { ListingPrice: { CurrencyCode: 'EUR', Amount: 25 } } })).Status, 'ClientError');
  const many = await call('POST', '/products/fees/v0/feesEstimate', [{ FeesEstimateRequest: request, IdType: 'ASIN', IdValue: 'B000000001' }]);
  assert.equal(many.body[0].Status, 'Success');
});

test('restrictions apply where they were set', async (t) => {
  const { call } = await start(t);
  const asin = 'B000000001';
  const read = async (query = '') =>
    (await call('GET', `/listings/2021-08-01/restrictions?asin=${asin}&sellerId=A1&marketplaceIds=${US}${query}`)).body.restrictions;
  assert.deepEqual(await read(), []);
  await call('POST', '/_local/restrictions', { asin, conditionType: 'used_good', reasonCode: 'NOT_ELIGIBLE' });
  assert.equal((await read('&conditionType=used_good'))[0].reasons[0].reasonCode, 'NOT_ELIGIBLE');
  assert.deepEqual(await read('&conditionType=new_new'), []);
  await call('DELETE', '/_local/restrictions');
  assert.deepEqual(await read(), []);
  assert.equal((await call('POST', '/_local/restrictions', { asin, reasonCode: 'NO' })).status, 400);
});

test('listings must follow the rules of their product type', async (t) => {
  const { call } = await start(t, { rateLimits: false });
  const text = { type: 'array', minItems: 1, items: { type: 'object', required: ['value'], properties: { value: { type: 'string', maxLength: 10 } } } };
  const schema = {
    $schema: 'https://schemas.amazon.com/selling-partners/definitions/product-types/meta-schema/v1',
    type: 'object',
    required: ['item_name', 'color'],
    properties: { item_name: text, color: text },
  };
  const types = '/definitions/2020-09-01/productTypes';
  assert.equal((await call('GET', `${types}/CAP?marketplaceIds=${US}`)).status, 404);
  assert.equal((await call('POST', '/_local/product-types', { productType: 'CAP', schema })).status, 204);
  const definition = (await call('GET', `${types}/CAP?marketplaceIds=${US}`)).body;
  assert.deepEqual(await (await fetch(definition.schema.link.resource)).json(), schema);
  assert.deepEqual((await call('GET', `${types}?marketplaceIds=${US}&keywords=cap`)).body.productTypes.map((type: any) => type.name), ['CAP']);

  const item = `/listings/2021-08-01/items/A1/CAP-1?marketplaceIds=${US}`;
  const put = async (attributes: object, more = {}) => (await call('PUT', item, { productType: 'CAP', attributes, ...more })).body;
  const refused = await put({ item_name: [{ value: 'A name that is too long' }] });
  assert.equal(refused.status, 'INVALID');
  assert.deepEqual(refused.issues.map((issue: any) => [issue.code, issue.attributeNames[0]]).sort(), [['90220', 'color'], ['99022', 'item_name']]);
  assert.equal((await call('GET', item)).status, 404);
  assert.equal((await put({ item_name: [{ value: 'Cap' }] }, { requirements: 'LISTING_OFFER_ONLY' })).status, 'ACCEPTED');
  assert.equal((await put({ item_name: [{ value: 'Cap' }], color: [{ value: 'Red' }] })).status, 'ACCEPTED');
  const patch = async (value: object) => (await call('PATCH', item, { productType: 'CAP', patches: [{ op: 'replace', path: '/attributes/color', value: [value] }] })).body.status;
  assert.equal(await patch({}), 'INVALID');
  assert.equal(await patch({ value: 'Blue' }), 'ACCEPTED');
});

test('Orders v0 shows the same orders, with a warning that it is deprecated', async (t) => {
  const { mock, call } = await start(t, { now: NOW });
  const ids = ['UNSHIPPED', 'SHIPPED', 'PENDING'].map((status) => mock.placeOrder({ status, items: [{ quantity: 2, unitPrice: 5 }] }).orderId);
  const base = '/orders/v0/orders';
  const list = async (query: string) => (await call('GET', `${base}?MarketplaceIds=${US}&${query}`)).body.payload;
  const first = await list('CreatedAfter=2026-02-01T00:00:00Z&MaxResultsPerPage=2');
  const second = await list(`NextToken=${first.NextToken}`);
  assert.deepEqual([...first.Orders, ...second.Orders].map((order: any) => order.AmazonOrderId).sort(), [...ids].sort());
  assert.equal(second.NextToken, undefined);
  assert.deepEqual((await list('LastUpdatedAfter=2026-02-01T00:00:00Z&OrderStatuses=Shipped')).Orders.map((order: any) => order.AmazonOrderId), [ids[1]]);
  assert.equal((await call('GET', `${base}?MarketplaceIds=${US}`)).status, 400);

  const one = await call('GET', `${base}/${ids[0]}`);
  assert.match(one.headers.get('x-spapi-local-warning') ?? '', /deprecated/);
  assert.equal(one.body.payload.OrderTotal.Amount, '10.00');
  assert.equal((await call('GET', `${base}/${ids[2]}`)).body.payload.OrderTotal, undefined);
  assert.equal((await call('GET', `${base}/${ids[0]}/orderItems`)).body.payload.OrderItems[0].QuantityOrdered, 2);
  for (const part of ['buyerInfo', 'address', 'orderItems/buyerInfo']) assert.equal((await call('GET', `${base}/${ids[0]}/${part}`)).status, 200);
});
