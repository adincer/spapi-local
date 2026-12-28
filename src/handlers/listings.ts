import { isDeepStrictEqual } from 'node:util';
import { invalidInput, notFound } from '../errors.ts';
import type { Context, Handlers } from '../context.ts';
import { MARKETPLACES } from '../marketplaces.ts';
import { notify } from '../notifications.ts';
import { decodeToken, encodeToken, scopeOf } from '../paging.ts';
import { ASIN, asinFor, knownAsin, linkSku } from '../products.ts';
import { attributeIssues } from '../product-types.ts';
import type { Json } from '../spec.ts';

type Base = Pick<Context, 'store' | 'clock'>;

export interface Listing {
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

/** The entry of an attribute that applies in a marketplace. */
export const attributeIn = (listing: Listing, name: string, marketplaceId: string): Json | undefined =>
  listing.attributes[name]?.find((entry) => !entry.marketplace_id || entry.marketplace_id === marketplaceId);

/** The listing's own price in a marketplace, if it has an offer there. */
export function offerPrice(listing: Listing, marketplaceId: string): { amount: string; currencyCode: string } | undefined {
  const offer = attributeIn(listing, 'purchasable_offer', marketplaceId);
  const amount = offer?.our_price?.[0]?.schedule?.[0]?.value_with_tax;
  if (amount === undefined) return undefined;
  return { amount: String(amount), currencyCode: offer!.currency ?? MARKETPLACES.get(marketplaceId)?.currency ?? 'USD' };
}

export const listingsOf = ({ store }: Pick<Base, 'store'>): Listing[] => store.list<Listing>(KIND);

function view(listing: Listing, marketplaceIds: string[], includedData: string[], { clock }: Base): Json {
  const shared = marketplaceIds.filter((id) => listing.marketplaceIds.includes(id));
  const inMarket = (name: string, id: string) => attributeIn(listing, name, id);
  const parts: Record<string, () => unknown> = {
    summaries: () =>
      shared.map((id) => ({
        marketplaceId: id,
        asin: listing.asin,
        productType: listing.productType,
        ...(inMarket('condition_type', id)?.value && { conditionType: inMarket('condition_type', id)!.value }),
        status: offerPrice(listing, id) ? ['BUYABLE', 'DISCOVERABLE'] : ['DISCOVERABLE'],
        itemName: String(inMarket('item_name', id)?.value ?? listing.sku),
        createdDate: clock.iso(listing.created),
        lastUpdatedDate: clock.iso(listing.updated),
      })),
    attributes: () => listing.attributes,
    issues: () => [],
    offers: () =>
      shared.flatMap((id) => {
        const price = offerPrice(listing, id);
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

interface ListingId {
  sellerId: string;
  sku: string;
}

interface WriteOptions {
  /** Work out the result without keeping it. */
  preview?: boolean;
  /** When the change happened, if not now. */
  at?: number;
}

const load = ({ sellerId, sku }: ListingId, { store }: Base) => store.get<Listing>(KIND, keyOf(sellerId, sku));

/** Keeps a change and tells subscribers about a new status or quantity. */
function save(before: Listing | undefined, after: Listing, base: Base, { preview, at }: WriteOptions): Listing {
  if (preview) return after;
  const key = keyOf(after.sellerId, after.sku);
  if (after.marketplaceIds.length > 0) base.store.put(KIND, key, after);
  else base.store.delete(KIND, key);

  const statusIn = (listing: Listing | undefined, id: string): string[] =>
    listing?.marketplaceIds.includes(id) ? view(listing, [id], ['summaries'], base).summaries[0].status : ['DELETED'];
  for (const marketplaceId of new Set([...(before?.marketplaceIds ?? []), ...after.marketplaceIds])) {
    const status = statusIn(after, marketplaceId);
    if (isDeepStrictEqual(status, statusIn(before, marketplaceId))) continue;
    const payload = {
      SellerId: after.sellerId,
      MarketplaceId: marketplaceId,
      Asin: after.asin,
      Sku: after.sku,
      CreatedDate: base.clock.iso(after.created),
      Status: status,
    };
    notify('LISTINGS_ITEM_STATUS_CHANGE', payload, base, { at, marketplaceId });
  }
  const quantityOf = (listing?: Listing) =>
    listing?.attributes.fulfillment_availability?.find((entry) => (entry.fulfillment_channel_code ?? 'DEFAULT') === 'DEFAULT')?.quantity;
  const quantity = quantityOf(after);
  if (after.marketplaceIds.length > 0 && quantity !== undefined && quantity !== quantityOf(before)) {
    const payload = { SellerId: after.sellerId, FulfillmentChannelCode: 'DEFAULT', Sku: after.sku, Quantity: quantity };
    notify('LISTINGS_ITEM_MFN_QUANTITY_CHANGE', payload, base, { at });
  }
  return after;
}

function checkAttributes(attributes: Record<string, unknown>): void {
  for (const [name, value] of Object.entries(attributes)) {
    if (!Array.isArray(value)) throw invalidInput(`Attribute ${name} must be a list.`);
  }
}

/** A listing after a change, or the problems that stopped the change. */
export interface WriteResult {
  listing: Listing;
  issues: Json[];
}

/** Creates a listing, or replaces its attributes. */
export function putListing(
  id: ListingId,
  input: { productType: string; marketplaceIds: string[]; attributes: Record<string, Json[]>; offerOnly?: boolean },
  base: Base,
  options: WriteOptions = {},
): WriteResult {
  checkAttributes(input.attributes);
  const at = options.at ?? base.clock.now();
  const before = load(id, base);
  // An offer on an existing product leaves the product facts out, so only what was sent is checked.
  const issues = attributeIssues(input.productType, input.attributes, base, input.offerOnly ? Object.keys(input.attributes) : undefined);
  const keep = !options.preview && issues.length === 0;
  const suggested = input.attributes.merchant_suggested_asin?.[0]?.value;
  const asin = before?.asin ?? knownAsin(id.sku, base) ?? (ASIN.test(suggested) ? suggested : undefined);
  if (keep && asin) linkSku(id.sku, asin, base);
  const after: Listing = {
    sellerId: id.sellerId,
    sku: id.sku,
    asin: asin ?? (keep ? asinFor(id.sku, base) : `B0${base.store.digits(8)}`),
    productType: input.productType,
    marketplaceIds: [...new Set([...(before?.marketplaceIds ?? []), ...input.marketplaceIds])],
    attributes: input.attributes,
    created: before?.created ?? at,
    updated: at,
  };
  return { listing: keep ? save(before, after, base, options) : after, issues };
}

/** Changes some attributes. Returns undefined when the SKU doesn't exist. */
export function patchListing(id: ListingId, patches: Json[], base: Base, options: WriteOptions = {}): WriteResult | undefined {
  const before = load(id, base);
  if (!before) return undefined;
  const attributes = { ...before.attributes };
  for (const patch of patches) applyPatch(attributes, patch);
  checkAttributes(attributes);
  const changed = patches.map((patch) => String(patch.path).split('/')[2]!);
  const issues = attributeIssues(before.productType, attributes, base, changed);
  const after = { ...before, attributes, updated: options.at ?? base.clock.now() };
  return { listing: issues.length === 0 ? save(before, after, base, options) : after, issues };
}

/** Removes a listing from some marketplaces. Returns undefined when the SKU doesn't exist. */
export function deleteListing(id: ListingId, marketplaceIds: string[], base: Base, options: WriteOptions = {}): Listing | undefined {
  const before = load(id, base);
  if (!before) return undefined;
  const rest = before.marketplaceIds.filter((marketplaceId) => !marketplaceIds.includes(marketplaceId));
  return save(before, { ...before, marketplaceIds: rest }, base, options);
}

export function readListing(id: ListingId, marketplaceIds: string[], includedData: string[], base: Base): Json | undefined {
  const listing = load(id, base);
  return listing?.marketplaceIds.some((marketplaceId) => marketplaceIds.includes(marketplaceId))
    ? view(listing, marketplaceIds, includedData, base)
    : undefined;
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

const statusOf = (issues: Json[], preview: boolean) => (issues.length > 0 ? 'INVALID' : preview ? 'VALID' : 'ACCEPTED');
const idOf = (path: Record<string, string>) => path as unknown as ListingId;

export const listingHandlers: Handlers = {
  'listingsItems_2021-08-01.putListingsItem': ({ path, query, body }, context) => {
    const preview = query.mode === 'VALIDATION_PREVIEW';
    const { productType, attributes, requirements } = body;
    const input = { productType, attributes, marketplaceIds: query.marketplaceIds, offerOnly: requirements === 'LISTING_OFFER_ONLY' };
    const { listing, issues } = putListing(idOf(path), input, context, { preview });
    return submission(listing.sku, statusOf(issues, preview), query, context, listing, issues);
  },

  'listingsItems_2021-08-01.patchListingsItem': ({ path, query, body }, context) => {
    const preview = query.mode === 'VALIDATION_PREVIEW';
    const result = patchListing(idOf(path), body.patches, context, { preview });
    if (!result) return submission(path.sku!, 'INVALID', query, context, undefined, [unknownSku(path.sku!)]);
    return submission(path.sku!, statusOf(result.issues, preview), query, context, result.listing, result.issues);
  },

  'listingsItems_2021-08-01.deleteListingsItem': ({ path, query }, context) => {
    const listing = deleteListing(idOf(path), query.marketplaceIds, context);
    if (!listing) return submission(path.sku!, 'INVALID', query, context, undefined, [unknownSku(path.sku!)]);
    return submission(listing.sku, 'ACCEPTED', query, context);
  },

  'listingsItems_2021-08-01.getListingsItem': ({ path, query }, context) => {
    const found = readListing(idOf(path), query.marketplaceIds, query.includedData, context);
    if (!found) throw notFound(`SKU '${path.sku}' not found in marketplace ${query.marketplaceIds.join(', ')}.`);
    return { status: 200, body: found };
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
