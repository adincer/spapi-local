import { createHash } from 'node:crypto';
import type { Context, Handlers } from '../context.ts';
import { documentLink } from '../documents.ts';
import { invalidInput, notFound } from '../errors.ts';
import { marketplace } from '../marketplaces.ts';
import { paginate } from '../paging.ts';
import { ASIN, CONDITIONS, productOf, productsOf, type Product } from '../products.ts';
import { productTypeOf, productTypesOf } from '../product-types.ts';
import type { Json } from '../spec.ts';
import { attributeIn, listingsOf, type Listing } from './listings.ts';

/** Everything the mock knows about one ASIN in one marketplace. */
interface CatalogEntry {
  asin: string;
  title: string;
  brand?: string;
  productType?: string;
  identifiers: { identifierType: string; identifier: string }[];
  skus: Listing[];
  product?: Product;
}

/**
 * The catalog holds the products you added, plus those that your listings and orders
 * mention. What you set on a product wins over what a listing says.
 */
function catalog(marketplaceId: string, { store }: Pick<Context, 'store'>): Map<string, CatalogEntry> {
  const entries = new Map<string, CatalogEntry>();
  const entry = (asin: string): CatalogEntry => {
    let found = entries.get(asin);
    if (!found) entries.set(asin, (found = { asin, title: '', identifiers: [], skus: [], product: productOf(asin, { store }) }));
    return found;
  };
  for (const { asin } of productsOf({ store })) entry(asin);
  for (const listing of listingsOf({ store }).filter((item) => item.marketplaceIds.includes(marketplaceId))) {
    const target = entry(listing.asin);
    target.skus.push(listing);
    target.title ||= String(attributeIn(listing, 'item_name', marketplaceId)?.value ?? '');
    target.brand ??= attributeIn(listing, 'brand', marketplaceId)?.value;
    target.productType ??= listing.productType;
    for (const { type, value } of listing.attributes.externally_assigned_product_identifier ?? []) {
      if (type && value) target.identifiers.push({ identifierType: String(type).toUpperCase(), identifier: String(value) });
    }
  }
  for (const order of store.list<Json>('order').filter((item) => item.salesChannel.marketplaceId === marketplaceId)) {
    for (const { product } of order.orderItems) entry(product.asin).title ||= product.title;
  }
  for (const target of entries.values()) {
    const { product } = target;
    target.title = product?.title ?? (target.title || target.asin);
    target.brand = product?.brand ?? target.brand;
    target.productType = product?.productType ?? target.productType;
    if (product?.identifiers) {
      target.identifiers = Object.entries(product.identifiers).map(([type, value]) => ({ identifierType: type.toUpperCase(), identifier: String(value) }));
    }
  }
  return entries;
}

type Catalogs = { marketplaceId: string; entries: Map<string, CatalogEntry> }[];

function itemView(asin: string, catalogs: Catalogs, includedData: string[]): Json {
  const found = catalogs.flatMap(({ marketplaceId, entries }) => {
    const entry = entries.get(asin);
    return entry ? [{ marketplaceId, entry }] : [];
  });
  const listings = found.flatMap(({ entry }) => entry.skus);
  const parts: Record<string, () => unknown> = {
    summaries: () =>
      found.map(({ marketplaceId, entry }) => ({
        marketplaceId,
        ...(entry.brand && { brand: entry.brand }),
        itemClassification: 'BASE_PRODUCT',
        itemName: entry.title,
      })),
    attributes: () => listings[0]?.attributes ?? {},
    identifiers: () =>
      found.map(({ marketplaceId, entry }) => ({
        marketplaceId,
        identifiers: [...entry.identifiers, ...entry.skus.map(({ sku }) => ({ identifierType: 'SKU', identifier: sku }))],
      })),
    productTypes: () => found.map(({ marketplaceId, entry }) => ({ marketplaceId, productType: entry.productType ?? 'PRODUCT' })),
    salesRanks: () =>
      found.map(({ marketplaceId, entry }) => ({
        marketplaceId,
        ...(entry.product?.salesRank && {
          displayGroupRanks: [{ websiteDisplayGroup: 'local_display_on_website', title: 'All Products', rank: entry.product.salesRank }],
        }),
      })),
    images: () =>
      found.map(({ marketplaceId, entry }) => ({
        marketplaceId,
        images: entry.skus.slice(0, 1).flatMap((listing) => {
          const link = attributeIn(listing, 'main_product_image_locator', marketplaceId)?.media_location;
          return link ? [{ variant: 'MAIN', link, height: 1000, width: 1000 }] : [];
        }),
      })),
    relationships: () => found.map(({ marketplaceId }) => ({ marketplaceId, relationships: [] })),
    classifications: () => found.map(({ marketplaceId }) => ({ marketplaceId, classifications: [] })),
    dimensions: () => found.map(({ marketplaceId }) => ({ marketplaceId })),
    vendorDetails: () => found.map(({ marketplaceId }) => ({ marketplaceId })),
  };
  const own = found[0]?.entry.product?.data ?? {};
  return { asin, ...Object.fromEntries(includedData.map((name) => [name, own[name] ?? parts[name]!()])) };
}

const catalogsFor = (marketplaceIds: string[], context: Context): Catalogs =>
  marketplaceIds.map((id) => ({ marketplaceId: marketplace(id).id, entries: catalog(id, context) }));

function count(values: (string | undefined)[]): [string, number][] {
  const totals = new Map<string, number>();
  for (const value of values) if (value) totals.set(value, (totals.get(value) ?? 0) + 1);
  return [...totals].sort((a, b) => b[1] - a[1]);
}

export interface NewRestriction {
  asin: string;
  marketplaceId?: string;
  /** Restricts one condition. All of them when absent. */
  conditionType?: string;
  reasonCode?: 'APPROVAL_REQUIRED' | 'ASIN_NOT_FOUND' | 'NOT_ELIGIBLE';
  message?: string;
  /** Where the seller can ask for approval. */
  link?: string;
}

const REASONS = ['APPROVAL_REQUIRED', 'ASIN_NOT_FOUND', 'NOT_ELIGIBLE'];

export function addRestriction(input: NewRestriction, { store }: Pick<Context, 'store'>): void {
  const fields = ['asin', 'marketplaceId', 'conditionType', 'reasonCode', 'message', 'link'];
  const unknown = Object.keys(input).filter((name) => !fields.includes(name));
  if (unknown.length > 0) throw invalidInput(`Unknown restriction field: ${unknown.join(', ')}.`);
  if (typeof input.asin !== 'string' || !ASIN.test(input.asin)) throw invalidInput('asin must be 10 capital letters or digits.');
  if (input.marketplaceId !== undefined) marketplace(input.marketplaceId);
  if (input.conditionType !== undefined && !CONDITIONS.includes(input.conditionType)) {
    throw invalidInput(`conditionType must be one of ${CONDITIONS.join(', ')}.`);
  }
  if (input.reasonCode !== undefined && !REASONS.includes(input.reasonCode)) throw invalidInput(`reasonCode must be one of ${REASONS.join(', ')}.`);
  store.put('restriction', store.digits(12), input);
}

export function clearRestrictions({ store }: Pick<Context, 'store'>): void {
  store.clearKind('restriction');
}

/** Used for product types that have no rules of their own. */
const DEFAULT_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2019-09/schema',
  type: 'object',
  additionalProperties: true,
  properties: Object.fromEntries(
    ['item_name', 'brand', 'condition_type', 'purchasable_offer', 'fulfillment_availability'].map((name) => [name, { type: 'array', items: { type: 'object' } }]),
  ),
};

function schemaLink(id: string, schema: Json, context: Context) {
  const content = Buffer.from(JSON.stringify(schema));
  context.store.put('document', id, { contentType: 'application/json', content: content.toString('base64') });
  return {
    link: { resource: documentLink(id, context), verb: 'GET' },
    checksum: createHash('md5').update(content).digest('base64'),
  };
}

const words = (text: string) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const titleCase = (type: string) => words(type).map((word) => word[0]!.toUpperCase() + word.slice(1)).join(' ');

/** Types with rules, types your products use, and the general one. */
function typesIn(marketplaceIds: string[], context: Context): string[] {
  const used = catalogsFor(marketplaceIds, context).flatMap(({ entries }) => [...entries.values()].map((entry) => entry.productType));
  return [...new Set([...productTypesOf(context).map((type) => type.productType), ...used, 'PRODUCT'])].filter((name) => name !== undefined);
}

export const catalogHandlers: Handlers = {
  'catalogItems_2022-04-01.getCatalogItem': ({ path, query }, context) => {
    const catalogs = catalogsFor(query.marketplaceIds, context);
    const asin = path.asin!;
    if (!catalogs.some(({ entries }) => entries.has(asin))) {
      throw notFound(`Requested item '${asin}' not found in marketplace(s) ${query.marketplaceIds.join(', ')}.`);
    }
    return { status: 200, body: itemView(asin, catalogs, query.includedData) };
  },

  'catalogItems_2022-04-01.searchCatalogItems': ({ query }, context) => {
    const { identifiers, identifiersType, keywords, brandNames, sellerId } = query;
    if (Boolean(identifiers) === Boolean(keywords)) throw invalidInput('Provide either identifiers or keywords.');
    if (identifiers && !identifiersType) throw invalidInput('identifiersType is required with identifiers.');
    if (identifiers && (brandNames || query.classificationIds)) throw invalidInput("brandNames and classificationIds can't be used with identifiers.");
    if (identifiersType === 'SKU' && !sellerId) throw invalidInput('sellerId is required when identifiersType is SKU.');
    const wanted = words((keywords ?? []).join(' '));
    const matches = (entry: CatalogEntry): boolean => {
      if (identifiers) {
        if (identifiersType === 'ASIN') return identifiers.includes(entry.asin);
        if (identifiersType === 'SKU') return entry.skus.some((item) => item.sellerId === sellerId && identifiers.includes(item.sku));
        return entry.identifiers.some((item) => item.identifierType === identifiersType && identifiers.includes(item.identifier));
      }
      const own = words(`${entry.title} ${entry.brand ?? ''} ${entry.asin}`);
      return wanted.every((word) => own.includes(word)) && (!brandNames || brandNames.includes(entry.brand));
    };
    const catalogs = catalogsFor(query.marketplaceIds, context);
    const found = new Map(catalogs.flatMap(({ entries }) => [...entries.values()].filter(matches).map((entry) => [entry.asin, entry] as const)));
    // Mock products have no browse classification.
    const asins = query.classificationIds ? [] : [...found.keys()];
    if (query.pageSize > 20) throw invalidInput('pageSize must be at most 20.');
    const { page, nextToken } = paginate(asins, { query, tokenName: 'pageToken', pageSize: query.pageSize, now: context.clock.now() });
    return {
      status: 200,
      body: {
        numberOfResults: asins.length,
        ...(nextToken && { pagination: { nextToken } }),
        ...(keywords && {
          refinements: {
            brands: count([...found.values()].map((entry) => entry.brand)).map(([brandName, numberOfResults]) => ({ brandName, numberOfResults })),
            classifications: [],
          },
        }),
        items: page.map((asin) => itemView(asin, catalogs, query.includedData)),
      },
    };
  },

  'listingsRestrictions_2021-08-01.getListingsRestrictions': ({ query }, { store }) => {
    const restrictions = store
      .list<NewRestriction>('restriction')
      .filter((entry) => entry.asin === query.asin && (!query.conditionType || !entry.conditionType || entry.conditionType === query.conditionType))
      .flatMap((entry) =>
        (query.marketplaceIds as string[])
          .filter((id) => !entry.marketplaceId || entry.marketplaceId === id)
          .map((marketplaceId) => {
            const conditionType = entry.conditionType ?? query.conditionType;
            return {
              marketplaceId,
              ...(conditionType && { conditionType }),
              reasons: [
                {
                  message: entry.message ?? 'You need approval to list this product.',
                  reasonCode: entry.reasonCode ?? 'APPROVAL_REQUIRED',
                  ...(entry.link && { links: [{ resource: entry.link, verb: 'GET', title: 'Request Approval', type: 'text/html' }] }),
                },
              ],
            };
          }),
      );
    return { status: 200, body: { restrictions } };
  },

  'definitionsProductTypes_2020-09-01.searchDefinitionsProductTypes': ({ query }, context) => {
    if (query.keywords && query.itemName) throw invalidInput("keywords and itemName can't be used together.");
    const wanted = words(query.itemName ?? (query.keywords ?? []).join(' '));
    const all = typesIn(query.marketplaceIds, context).map((name) => ({ name, displayName: productTypeOf(name, context)?.displayName ?? titleCase(name) }));
    const found = all.filter(({ name, displayName }) => wanted.length === 0 || words(`${name} ${name.replaceAll('_', ' ')} ${displayName}`).some((word) => wanted.includes(word)));
    // A recommendation for a title always has an answer.
    const chosen = found.length === 0 && query.itemName ? all.filter(({ name }) => name === 'PRODUCT') : found;
    return {
      status: 200,
      body: { productTypes: chosen.map((type) => ({ ...type, marketplaceIds: query.marketplaceIds })), productTypeVersion: 'LOCAL' },
    };
  },

  'definitionsProductTypes_2020-09-01.getDefinitionsProductType': ({ path, query }, context) => {
    const name = path.productType!;
    if (query.marketplaceIds.length !== 1) throw invalidInput('marketplaceIds takes one marketplace.');
    if (!typesIn(query.marketplaceIds, context).includes(name)) throw notFound(`Product type ${name} was not found.`);
    const type = productTypeOf(name, context);
    const schema = type?.schema ?? DEFAULT_SCHEMA;
    const propertyNames = Object.keys(schema.properties ?? {});
    return {
      status: 200,
      body: {
        schema: schemaLink(`product-type-${name}`, schema, context),
        requirements: query.requirements,
        requirementsEnforced: query.requirementsEnforced,
        propertyGroups: type?.propertyGroups ?? { all: { title: 'All attributes', propertyNames } },
        locale: query.locale === 'DEFAULT' ? 'en_US' : query.locale,
        marketplaceIds: query.marketplaceIds,
        productType: name,
        displayName: type?.displayName ?? titleCase(name),
        productTypeVersion: { version: 'LOCAL', latest: true },
      },
    };
  },
};
