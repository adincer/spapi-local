import type { Context, Handlers } from '../context.ts';
import { ApiError, invalidInput } from '../errors.ts';
import { feesFor, financeSettings } from '../ledger.ts';
import { formatMinor, marketplace, toMinor } from '../marketplaces.ts';
import { knownAsin, productOf } from '../products.ts';
import type { Json } from '../spec.ts';
import { attributeIn, listingsOf, offerPrice } from './listings.ts';

/** One seller's offer. Amounts are whole minor units. */
interface Offer {
  sellerId: string;
  mine: boolean;
  sku?: string;
  price: number;
  shipping: number;
  byAmazon: boolean;
  /** New, Used, Collectible, Refurbished or Club. */
  condition: string;
  subCondition: string;
}

const capital = (text: string) => text[0]!.toUpperCase() + text.slice(1);

function splitCondition(type: string) {
  const [condition, ...rest] = type.split('_');
  return { condition: capital(condition!), subCondition: rest.map(capital).join('') || capital(condition!) };
}

const landed = (offer: Offer) => offer.price + offer.shipping;

/** Every offer on an ASIN, cheapest first. */
function offersOn(asin: string, marketplaceId: string, context: Context): Offer[] {
  const { currency } = marketplace(marketplaceId);
  const own = listingsOf(context).flatMap((listing): Offer[] => {
    const price = listing.marketplaceIds.includes(marketplaceId) ? offerPrice(listing, marketplaceId) : undefined;
    if (listing.asin !== asin || !price) return [];
    return [
      {
        sellerId: listing.sellerId,
        mine: true,
        sku: listing.sku,
        price: toMinor(price.amount, currency),
        shipping: 0,
        byAmazon: (listing.attributes.fulfillment_availability ?? []).some((entry) => String(entry.fulfillment_channel_code).startsWith('AMAZON')),
        ...splitCondition(attributeIn(listing, 'condition_type', marketplaceId)?.value ?? 'new_new'),
      },
    ];
  });
  const others = (productOf(asin, context)?.offers ?? [])
    .filter((offer) => (offer.marketplaceId ?? 'ATVPDKIKX0DER') === marketplaceId)
    .map((offer): Offer => ({
      sellerId: offer.sellerId,
      mine: false,
      price: toMinor(offer.price, currency),
      shipping: toMinor(offer.shipping ?? 0, currency),
      byAmazon: offer.fulfilledBy === 'AMAZON',
      ...splitCondition(offer.condition ?? 'new_new'),
    }));
  return [...own, ...others].sort((a, b) => landed(a) - landed(b) || Number(b.byAmazon) - Number(a.byAmazon));
}

/** The cheapest new offer wins the Buy Box. On a tie, one that Amazon ships wins, then your own. Amazon's own rule is not public. */
const featured = (offers: Offer[]) => offers.find((offer) => offer.condition === 'New');

const money = (minor: number, currency: string) => ({ CurrencyCode: currency, Amount: Number(formatMinor(minor, currency)) });
const priceOf = (offer: Offer, currency: string) => ({
  LandedPrice: money(landed(offer), currency),
  ListingPrice: money(offer.price, currency),
  Shipping: money(offer.shipping, currency),
});

/** Finds the ASIN behind each requested value. Unknown ones come back without a listing. */
function requested(query: Json, context: Context): { asin?: string; sku?: string }[] {
  const bySku = query.ItemType === 'Sku';
  const values: string[] | undefined = bySku ? query.Skus : query.Asins;
  if (!values?.length) throw invalidInput(`${bySku ? 'Skus' : 'Asins'} is required when ItemType is ${query.ItemType}.`);
  if (values.length > 20) throw invalidInput('You can ask for up to 20 items at once.');
  return values.map((value) => (bySku ? { sku: value, asin: knownAsin(value, context) } : { asin: value }));
}

function priceList(query: Json, context: Context, build: (offers: Offer[], currency: string, asin: string, sku?: string) => Json | undefined) {
  const { currency } = marketplace(query.MarketplaceId);
  const payload = requested(query, context).map(({ asin, sku }) => {
    const names = { ...(sku && { SellerSKU: sku }), ...(asin && { ASIN: asin }) };
    const offers = asin ? offersOn(asin, query.MarketplaceId, context) : [];
    const own = offers.find((offer) => offer.sku === sku);
    const content = asin && (offers.length > 0 || productOf(asin, context)) ? build(offers, currency, asin, sku) : undefined;
    if (!content) return { status: 'ClientError', ...names };
    return {
      status: 'Success',
      ...names,
      Product: {
        Identifiers: {
          MarketplaceASIN: { MarketplaceId: query.MarketplaceId, ASIN: asin },
          ...(sku && own && { SKUIdentifier: { MarketplaceId: query.MarketplaceId, SellerId: own.sellerId, SellerSKU: sku } }),
        },
        ...content,
      },
    };
  });
  return { status: 200, body: { payload } };
}

const rankings = (asin: string, context: Context) => {
  const rank = productOf(asin, context)?.salesRank;
  return rank ? [{ ProductCategoryId: 'local_display_on_website', Rank: rank }] : [];
};

/** The answer of getItemOffers and getListingOffers. */
function offersResult(target: { asin?: string; sku?: string }, marketplaceId: string, condition: string, context: Context) {
  const { currency } = marketplace(marketplaceId);
  if (!target.asin) throw invalidInput(`${target.sku} is an invalid SKU for marketplace ${marketplaceId}.`);
  const names = { ...(target.sku ? { SKU: target.sku } : { ASIN: target.asin }) };
  const all = offersOn(target.asin, marketplaceId, context);
  const winner = featured(all);
  const offers = all.filter((offer) => offer.condition === condition);
  const channels = [true, false].map((byAmazon) => ({
    channel: byAmazon ? 'Amazon' : 'Merchant',
    offers: offers.filter((offer) => offer.byAmazon === byAmazon),
  })).filter((entry) => entry.offers.length > 0);
  const name = condition.toLowerCase();
  const counts = channels.map(({ channel, offers: { length } }) => ({ condition: name, fulfillmentChannel: channel, OfferCount: length }));
  return {
    payload: {
      marketplaceId,
      ...names,
      ItemCondition: condition,
      status: offers.length > 0 ? 'Success' : 'NoBuyableOffers',
      Identifier: { MarketplaceId: marketplaceId, ...(target.sku ? { SellerSKU: target.sku } : { ASIN: target.asin }), ItemCondition: condition },
      Summary: {
        TotalOfferCount: offers.length,
        ...(offers.length > 0 && {
          NumberOfOffers: counts,
          LowestPrices: channels.map(({ channel, offers: [lowest] }) => ({ condition: name, fulfillmentChannel: channel, ...priceOf(lowest!, currency) })),
          ...(winner && winner.condition === condition && { BuyBoxPrices: [{ condition: 'New', ...priceOf(winner, currency), sellerId: winner.sellerId }] }),
          BuyBoxEligibleOffers: counts,
        }),
        SalesRankings: rankings(target.asin, context),
      },
      Offers: offers.slice(0, 20).map((offer) => ({
        MyOffer: offer.mine,
        SubCondition: offer.subCondition.toLowerCase(),
        SellerId: offer.sellerId,
        ShippingTime: { minimumHours: 0, maximumHours: 24, availabilityType: 'NOW' },
        ListingPrice: money(offer.price, currency),
        Shipping: money(offer.shipping, currency),
        IsFulfilledByAmazon: offer.byAmazon,
        PrimeInformation: { IsPrime: offer.byAmazon, IsNationalPrime: offer.byAmazon },
        IsBuyBoxWinner: offer === winner,
        IsFeaturedMerchant: true,
      })),
    },
  };
}

const reasons: Record<number, string> = { 200: 'OK', 400: 'Bad Request', 404: 'Not Found' };

/** Runs one request of a batch, so that a bad one doesn't fail the rest. */
function part(run: () => Json, context: Context) {
  let statusCode = 200;
  let body: Json;
  try {
    body = run();
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    statusCode = error.status;
    body = { errors: error.errors };
  }
  const headers = { Date: new Date(context.clock.now()).toUTCString(), 'x-amzn-RequestId': context.store.digits(20) };
  return { headers, status: { statusCode, reasonPhrase: reasons[statusCode] ?? 'Error' }, body };
}

function batchOf(body: Json, limit: number): Json[] {
  const requests: Json[] = body.requests ?? [];
  if (requests.length === 0 || requests.length > limit) throw invalidInput(`A batch must have between 1 and ${limit} requests.`);
  return requests;
}

function fromUri(uri: string, kind: 'items' | 'listings'): string {
  const match = new RegExp(`^/products/pricing/v0/${kind}/([^/]+)/offers$`).exec(uri);
  if (!match) throw invalidInput(`uri must look like /products/pricing/v0/${kind}/{id}/offers.`);
  try {
    return decodeURIComponent(match[1]!);
  } catch {
    return match[1]!;
  }
}

const batchOffers = (kind: 'items' | 'listings') => ({ body }: { body: Json }, context: Context) => ({
  status: 200,
  body: {
    responses: batchOf(body, 20).map(({ uri, MarketplaceId, ItemCondition, CustomerType }) => {
      const id = fromUri(uri, kind);
      const target = kind === 'items' ? { asin: id } : { sku: id, asin: knownAsin(id, context) };
      return {
        ...part(() => offersResult(target, MarketplaceId, ItemCondition, context), context),
        request: { MarketplaceId, ItemCondition, ...(CustomerType && { CustomerType }), ...(kind === 'items' ? { Asin: id } : { SellerSKU: id }) },
      };
    }),
  },
});

const newMoney = (minor: number, currency: string) => ({ amount: Number(formatMinor(minor, currency)), currencyCode: currency });

function offerView(offer: Offer, currency: string) {
  return {
    sellerId: offer.sellerId,
    condition: offer.condition,
    fulfillmentType: offer.byAmazon ? 'AFN' : 'MFN',
    listingPrice: newMoney(offer.price, currency),
    shippingOptions: [{ shippingOptionType: 'DEFAULT', price: newMoney(offer.shipping, currency) }],
    primeDetails: { eligibility: offer.byAmazon ? 'NATIONAL' : 'NONE' },
  };
}

function expectedPrice(sku: string, marketplaceId: string, context: Context) {
  const { currency } = marketplace(marketplaceId);
  const asin = knownAsin(sku, context);
  const offers = asin ? offersOn(asin, marketplaceId, context) : [];
  const own = offers.find((offer) => offer.sku === sku);
  if (!asin || !own) throw invalidInput(`${sku} is an invalid SKU for marketplace ${marketplaceId}.`);
  const describe = (offer: Offer) => ({
    offerIdentifier: {
      marketplaceId,
      sellerId: offer.sellerId,
      ...(offer.sku && { sku: offer.sku }),
      asin,
      fulfillmentType: offer.byAmazon ? 'AFN' : 'MFN',
    },
    condition: offer.condition,
    price: { listingPrice: newMoney(offer.price, currency), shippingPrice: newMoney(offer.shipping, currency) },
  });
  const rival = featured(offers.filter((offer) => !offer.mine));
  const current = featured(offers);
  let result: Json = { resultStatus: 'NO_COMPETING_OFFER' };
  if (own.condition !== 'New') result = { resultStatus: 'OFFER_NOT_ELIGIBLE' };
  else if (rival) {
    // Matching the rival is enough, unless Amazon ships only the rival's offer.
    const price = landed(rival) - own.shipping - (rival.byAmazon && !own.byAmazon ? 1 : 0);
    result = {
      resultStatus: 'VALID_FOEP',
      featuredOfferExpectedPrice: { listingPrice: newMoney(Math.max(0, price), currency) },
      competingFeaturedOffer: describe(rival),
    };
  }
  return {
    offerIdentifier: describe(own).offerIdentifier,
    featuredOfferExpectedPriceResults: [{ ...result, ...(current && { currentFeaturedOffer: describe(current) }) }],
  };
}

function competitiveSummary({ asin, marketplaceId, includedData, lowestPricedOffersInputs }: Json, context: Context) {
  const { currency } = marketplace(marketplaceId);
  const offers = offersOn(asin, marketplaceId, context);
  const winner = featured(offers);
  const parts: Record<string, () => unknown> = {
    featuredBuyingOptions: () =>
      winner
        ? [
            {
              buyingOptionType: 'New',
              segmentedFeaturedOffers: [
                { ...offerView(winner, currency), featuredOfferSegments: [{ customerMembership: 'DEFAULT', segmentDetails: { glanceViewWeightPercentage: 100 } }] },
              ],
            },
          ]
        : [],
    referencePrices: () => [],
    lowestPricedOffers: () =>
      (lowestPricedOffersInputs ?? [{ itemCondition: 'New', offerType: 'Consumer' }]).map((input: Json) => ({
        lowestPricedOffersInput: input,
        offers: offers
          .filter((offer) => offer.condition === input.itemCondition)
          .slice(0, 20)
          .map((offer) => offerView(offer, currency)),
      })),
    similarItems: () => [{ items: [] }],
  };
  return { asin, marketplaceId, ...Object.fromEntries(includedData.map((name: string) => [name, parts[name]!()])) };
}

type IdType = 'ASIN' | 'SellerSKU';

/** Uses the same rates as the money that shipments post, so an estimate matches what is charged later. */
function estimate(request: Json | undefined, IdType: IdType, IdValue: string, context: Context): Json {
  if (!request) throw invalidInput('FeesEstimateRequest is required.');
  const { MarketplaceId, IsAmazonFulfilled = false, PriceToEstimateFees: price, Identifier, OptionalFulfillmentProgram } = request;
  const { currency } = marketplace(MarketplaceId);
  const FeesEstimateIdentifier = {
    MarketplaceId,
    IdType,
    IdValue,
    IsAmazonFulfilled,
    PriceToEstimateFees: price,
    SellerInputIdentifier: Identifier,
    ...(OptionalFulfillmentProgram && { OptionalFulfillmentProgram }),
  };
  const refuse = (Message: string) => ({
    Status: 'ClientError',
    FeesEstimateIdentifier,
    Error: { Type: 'Sender', Code: 'InvalidParameterValue', Message, Detail: [] },
  });
  if (IdType === 'SellerSKU' && !knownAsin(IdValue, context)) return refuse(`${IdValue} is an invalid SKU for marketplace ${MarketplaceId}.`);
  const amounts = [price.ListingPrice, price.Shipping].filter(Boolean);
  if (amounts.some(({ CurrencyCode }) => CurrencyCode && CurrencyCode !== currency)) return refuse(`Prices in marketplace ${MarketplaceId} must be in ${currency}.`);
  const total = amounts.reduce((sum, { Amount = 0 }) => sum + toMinor(Amount, currency), 0);
  if (total < 0) return refuse('Prices must be at least 0.');
  const { commission, fbaFee } = feesFor(total, 1, IsAmazonFulfilled ? 1 : 0, currency, financeSettings(context));
  const fee = (FeeType: string, minor: number) => ({
    FeeType,
    FeeAmount: money(minor, currency),
    FeePromotion: money(0, currency),
    FinalFee: money(minor, currency),
  });
  return {
    Status: 'Success',
    FeesEstimateIdentifier,
    FeesEstimate: {
      TimeOfFeesEstimation: context.clock.iso(),
      TotalFeesEstimate: money(commission + fbaFee, currency),
      FeeDetailList: [
        fee('ReferralFee', commission),
        fee('VariableClosingFee', 0),
        fee('PerItemFee', 0),
        ...(IsAmazonFulfilled ? [{ ...fee('FBAFees', fbaFee), IncludedFeeDetailList: [fee('FBAPickAndPack', fbaFee)] }] : []),
      ],
    },
  };
}

export const pricingHandlers: Handlers = {
  'productPricingV0.getPricing': ({ query }, context) =>
    priceList(query, context, (offers, currency, _asin, sku) => {
      const wanted = offers.filter(
        (offer) => offer.mine && (!sku || offer.sku === sku) && (!query.ItemCondition || offer.condition === query.ItemCondition),
      );
      if (sku && !offers.some((offer) => offer.sku === sku)) return undefined;
      return {
        Offers: wanted.map((offer) => ({
          offerType: query.OfferType ?? 'B2C',
          BuyingPrice: priceOf(offer, currency),
          RegularPrice: money(offer.price, currency),
          FulfillmentChannel: offer.byAmazon ? 'AMAZON' : 'MERCHANT',
          ItemCondition: offer.condition,
          ItemSubCondition: offer.subCondition,
          SellerSKU: offer.sku,
        })),
      };
    }),
  'productPricingV0.getCompetitivePricing': ({ query }, context) =>
    priceList(query, context, (offers, currency, asin) => {
      const winner = featured(offers);
      const conditions = [...new Set(offers.map((offer) => offer.condition))];
      return {
        CompetitivePricing: {
          CompetitivePrices: winner
            ? [
                {
                  CompetitivePriceId: '1',
                  Price: priceOf(winner, currency),
                  condition: winner.condition,
                  subcondition: winner.subCondition,
                  sellerId: winner.sellerId,
                  belongsToRequester: winner.mine,
                },
              ]
            : [],
          NumberOfOfferListings: [
            ...conditions.map((condition) => ({ Count: offers.filter((offer) => offer.condition === condition).length, condition })),
            { Count: offers.length, condition: 'Any' },
          ],
        },
        SalesRankings: rankings(asin, context),
      };
    }),
  'productPricingV0.getItemOffers': ({ path, query }, context) => ({
    status: 200,
    body: offersResult({ asin: path.Asin! }, query.MarketplaceId, query.ItemCondition, context),
  }),
  'productPricingV0.getListingOffers': ({ path, query }, context) => ({
    status: 200,
    body: offersResult({ sku: path.SellerSKU!, asin: knownAsin(path.SellerSKU!, context) }, query.MarketplaceId, query.ItemCondition, context),
  }),
  'productPricingV0.getItemOffersBatch': batchOffers('items'),
  'productPricingV0.getListingOffersBatch': batchOffers('listings'),

  'productPricing_2022-05-01.getFeaturedOfferExpectedPriceBatch': ({ body }, context) => ({
    status: 200,
    body: {
      responses: batchOf(body, 40).map(({ marketplaceId, sku, segment }) => ({
        request: { marketplaceId, sku, ...(segment && { segment }) },
        ...part(() => expectedPrice(sku, marketplaceId, context), context),
      })),
    },
  }),
  'productPricing_2022-05-01.getCompetitiveSummary': ({ body }, context) => ({
    status: 200,
    body: {
      responses: batchOf(body, 20).map((request) => {
        const { status, body: content } = part(() => competitiveSummary(request, context), context);
        return { status, body: content.errors ? { asin: request.asin, marketplaceId: request.marketplaceId, ...content } : content };
      }),
    },
  }),

  'productFeesV0.getMyFeesEstimateForSKU': ({ path, body }, context) => ({
    status: 200,
    body: { payload: { FeesEstimateResult: estimate(body.FeesEstimateRequest, 'SellerSKU', path.SellerSKU!, context) } },
  }),
  'productFeesV0.getMyFeesEstimateForASIN': ({ path, body }, context) => ({
    status: 200,
    body: { payload: { FeesEstimateResult: estimate(body.FeesEstimateRequest, 'ASIN', path.Asin!, context) } },
  }),
  'productFeesV0.getMyFeesEstimates': ({ body }, context) => {
    if (body.length === 0 || body.length > 20) throw invalidInput('Send between 1 and 20 requests.');
    return { status: 200, body: body.map(({ FeesEstimateRequest, IdType, IdValue }: Json) => estimate(FeesEstimateRequest, IdType, IdValue, context)) };
  },
};
