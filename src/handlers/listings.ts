import { isDeepStrictEqual } from 'node:util';
import { invalidInput, notFound } from '../errors.ts';
import type { Context, Handlers } from '../context.ts';
import { decodeToken, encodeToken, scopeOf } from '../paging.ts';
import type { Json } from '../spec.ts';

interface Listing {
  sellerId: string;
  sku: string;
  asin: string;
  productType: string;
  marketplaceIds: string[];
  attributes: Record<string, Json[]>;
  created: number;
  updated: number;
}

const KIND = 'listing';
const keyOf = (sellerId: string, sku: string) => JSON.stringify([sellerId, sku]);

function view(listing: Listing, marketplaceIds: string[], includedData: string[], { clock }: Context): Json {
  const shared = marketplaceIds.filter((id) => listing.marketplaceIds.includes(id));
  const inMarket = (name: string, id: string): Json | undefined =>
    listing.attributes[name]?.find((entry) => !entry.marketplace_id || entry.marketplace_id === id);
  const offerPrice = (id: string) => {
    const offer = inMarket('purchasable_offer', id);
    const amount = offer?.our_price?.[0]?.schedule?.[0]?.value_with_tax;
    return amount === undefined ? undefined : { amount: String(amount), currencyCode: offer.currency ?? 'USD' };
  };
  const parts: Record<string, () => unknown> = {
    summaries: () =>
      shared.map((id) => ({
        marketplaceId: id,
        asin: listing.asin,
        productType: listing.productType,
        ...(inMarket('condition_type', id)?.value && { conditionType: inMarket('condition_type', id)!.value }),
        status: offerPrice(id) ? ['BUYABLE', 'DISCOVERABLE'] : ['DISCOVERABLE'],
        itemName: String(inMarket('item_name', id)?.value ?? listing.sku),
        createdDate: clock.iso(listing.created),
        lastUpdatedDate: clock.iso(listing.updated),
      })),
    attributes: () => listing.attributes,
    issues: () => [],
    offers: () =>
      shared.flatMap((id) => {
        const price = offerPrice(id);
        return price ? [{ marketplaceId: id, offerType: 'B2C', price }] : [];
      }),
    fulfillmentAvailability: () =>
      (listing.attributes.fulfillment_availability ?? []).map((entry) => ({
        fulfillmentChannelCode: entry.fulfillment_channel_code ?? 'DEFAULT',
        ...(entry.quantity !== undefined && { quantity: entry.quantity }),
      })),
    procurement: () => [],
    relationships: () => shared.map((id) => ({ marketplaceId: id, relationships: [] })),
    productTypes: () => shared.map((id) => ({ marketplaceId: id, productType: listing.productType })),
  };
  return { sku: listing.sku, ...Object.fromEntries(includedData.map((name) => [name, parts[name]!()])) };
}

function submission(sku: string, status: string, query: Json, { store }: Context, listing?: Listing, issues: Json[] = []) {
  return {
    status: 200,
    body: {
      sku,
      status,
      submissionId: store.digits(32),
      issues,
      ...(listing &&
        query.includedData?.includes('identifiers') && {
          identifiers: query.marketplaceIds.map((id: string) => ({ marketplaceId: id, asin: listing.asin })),
        }),
    },
  };
}

const unknownSku = (sku: string) => ({
  code: 'SPAPI_LOCAL_UNKNOWN_SKU',
  message: `SKU ${sku} doesn't exist. Create it with putListingsItem first.`,
  severity: 'ERROR',
  categories: ['INVALID_ATTRIBUTE'],
});

function applyPatch(attributes: Record<string, Json[]>, patch: Json): void {
  const match = /^\/attributes\/([^/]+)$/.exec(patch.path);
  if (!match) throw invalidInput(`Unsupported patch path ${patch.path}. Use /attributes/{name}.`);
  const name = match[1]!;
  if (patch.op !== 'delete' && !patch.value) throw invalidInput(`Patch operation ${patch.op} needs a value.`);
  const sameTarget = (a: Json, b: Json) =>
    ['marketplace_id', 'language_tag', 'fulfillment_channel_code', 'audience'].every((key) => isDeepStrictEqual(a[key], b[key]));
  if (patch.op === 'delete') {
    const rest = patch.value
      ? (attributes[name] ?? []).filter((entry) => !patch.value.some((target: Json) => sameTarget(entry, target)))
      : [];
    if (rest.length > 0) attributes[name] = rest;
    else delete attributes[name];
  } else if (patch.op === 'merge') {
    const entries = [...(attributes[name] ?? [])];
    for (const value of patch.value) {
      const index = entries.findIndex((entry) => sameTarget(entry, value));
      if (index === -1) entries.push(value);
      else entries[index] = { ...entries[index], ...value };
    }
    attributes[name] = entries;
  } else {
    attributes[name] = patch.value;
  }
}

export const listingHandlers: Handlers = {
  'listingsItems_2021-08-01.putListingsItem': ({ path, query, body }, context) => {
    const { store, clock } = context;
    const { sellerId, sku } = path as { sellerId: string; sku: string };
    for (const [name, value] of Object.entries(body.attributes)) {
      if (!Array.isArray(value)) throw invalidInput(`Attribute ${name} must be a list.`);
    }
    const existing = store.get<Listing>(KIND, keyOf(sellerId, sku));
    const listing: Listing = {
      sellerId,
      sku,
      asin: existing?.asin ?? `B0${store.digits(8)}`,
      productType: body.productType,
      marketplaceIds: [...new Set([...(existing?.marketplaceIds ?? []), ...query.marketplaceIds])],
      attributes: body.attributes,
      created: existing?.created ?? clock.now(),
      updated: clock.now(),
    };
    if (query.mode === 'VALIDATION_PREVIEW') return submission(sku, 'VALID', query, context, listing);
    store.put(KIND, keyOf(sellerId, sku), listing);
    return submission(sku, 'ACCEPTED', query, context, listing);
  },

  'listingsItems_2021-08-01.patchListingsItem': ({ path, query, body }, context) => {
    const { store, clock } = context;
    const key = keyOf(path.sellerId!, path.sku!);
    const listing = store.get<Listing>(KIND, key);
    if (!listing) return submission(path.sku!, 'INVALID', query, context, undefined, [unknownSku(path.sku!)]);
    for (const patch of body.patches) applyPatch(listing.attributes, patch);
    listing.updated = clock.now();
    if (query.mode === 'VALIDATION_PREVIEW') return submission(listing.sku, 'VALID', query, context, listing);
    store.put(KIND, key, listing);
    return submission(listing.sku, 'ACCEPTED', query, context, listing);
  },

  'listingsItems_2021-08-01.deleteListingsItem': ({ path, query }, context) => {
    const key = keyOf(path.sellerId!, path.sku!);
    const listing = context.store.get<Listing>(KIND, key);
    if (!listing) return submission(path.sku!, 'INVALID', query, context, undefined, [unknownSku(path.sku!)]);
    listing.marketplaceIds = listing.marketplaceIds.filter((id) => !query.marketplaceIds.includes(id));
    if (listing.marketplaceIds.length > 0) context.store.put(KIND, key, listing);
    else context.store.delete(KIND, key);
    return submission(listing.sku, 'ACCEPTED', query, context);
  },

  'listingsItems_2021-08-01.getListingsItem': ({ path, query }, context) => {
    const listing = context.store.get<Listing>(KIND, keyOf(path.sellerId!, path.sku!));
    if (!listing || !listing.marketplaceIds.some((id) => query.marketplaceIds.includes(id))) {
      throw notFound(`SKU '${path.sku}' not found in marketplace ${query.marketplaceIds.join(', ')}.`);
    }
    return { status: 200, body: view(listing, query.marketplaceIds, query.includedData, context) };
  },

  'listingsItems_2021-08-01.searchListingsItems': ({ path, query }, context) => {
    if (Boolean(query.identifiers) !== Boolean(query.identifiersType)) {
      throw invalidInput('identifiers and identifiersType must be used together.');
    }
    if (query.identifiersType && !['SKU', 'ASIN'].includes(query.identifiersType)) {
      throw invalidInput('spapi-local supports identifiersType SKU and ASIN only.');
    }
    const between = (value: number, after?: string, before?: string) =>
      (!after || value >= Date.parse(after)) && (!before || value <= Date.parse(before));
    const statuses = (listing: Listing) => view(listing, query.marketplaceIds, ['summaries'], context).summaries.flatMap((s: Json) => s.status);
    const field = ({ sku: 'sku', createdDate: 'created', lastUpdatedDate: 'updated' } as const)[query.sortBy as 'sku'];
    const direction = query.sortOrder === 'ASC' ? 1 : -1;
    const found = context.store
      .list<Listing>(KIND)
      .filter(
        (listing) =>
          listing.sellerId === path.sellerId &&
          listing.marketplaceIds.some((id) => query.marketplaceIds.includes(id)) &&
          (!query.identifiers || query.identifiers.includes(query.identifiersType === 'SKU' ? listing.sku : listing.asin)) &&
          between(listing.created, query.createdAfter, query.createdBefore) &&
          between(listing.updated, query.lastUpdatedAfter, query.lastUpdatedBefore) &&
          // Mock listings never have issues, variations or packages.
          !query.withIssueSeverity && !query.variationParentSku && !query.packageHierarchySku &&
          (!query.withStatus || statuses(listing).some((s: string) => query.withStatus.includes(s))) &&
          (!query.withoutStatus || !statuses(listing).some((s: string) => query.withoutStatus.includes(s))),
      )
      .sort((a, b) => (a[field] < b[field] ? -direction : a[field] > b[field] ? direction : a.sku < b.sku ? -1 : 1));

    const scope = scopeOf(query, ['pageToken']);
    let offset = 0;
    if (query.pageToken) {
      const token = decodeToken(query.pageToken, 'pageToken', context.clock.now());
      if (token.scope !== scope) throw invalidInput('Use the same parameters as the request that returned the pageToken.');
      offset = token.offset;
    }
    const size = query.pageSize;
    if (size < 1) throw invalidInput('pageSize must be at least 1.');
    const pagination = {
      ...(offset + size < found.length && { nextToken: encodeToken({ offset: offset + size, scope }) }),
      ...(offset > 0 && { previousToken: encodeToken({ offset: Math.max(0, offset - size), scope }) }),
    };
    return {
      status: 200,
      body: {
        numberOfResults: found.length,
        ...(Object.keys(pagination).length > 0 && { pagination }),
        items: found.slice(offset, offset + size).map((listing) => view(listing, query.marketplaceIds, query.includedData, context)),
      },
    };
  },
};
