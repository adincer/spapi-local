import type { Context } from './context.ts';
import { invalidInput } from './errors.ts';
import { marketplace, toMinor } from './marketplaces.ts';
import type { Json } from './spec.ts';

type Base = Pick<Context, 'store'>;

/** Another seller's offer on a product. */
export interface CompetitorOffer {
  sellerId: string;
  price: number | string;
  shipping?: number | string;
  marketplaceId?: string;
  fulfilledBy?: 'MERCHANT' | 'AMAZON';
  /** A listing condition such as `new_new` or `used_good`. */
  condition?: string;
}

export interface NewProduct {
  asin?: string;
  /** Links the product to your SKU, so its listing and orders use this ASIN. */
  sellerSku?: string;
  title?: string;
  brand?: string;
  productType?: string;
  /** For example `{ "EAN": "4006381333931" }`. */
  identifiers?: Record<string, string>;
  salesRank?: number;
  offers?: CompetitorOffer[];
  /** Catalog data sets in Amazon's own format, returned as they are, such as `images` or `dimensions`. */
  data?: Record<string, Json>;
}

export interface Product extends NewProduct {
  asin: string;
}

const KIND = 'product';
const FIELDS = ['asin', 'sellerSku', 'title', 'brand', 'productType', 'identifiers', 'salesRank', 'offers', 'data'];
export const ASIN = /^[A-Z0-9]{10}$/;
export const CONDITIONS = [
  'new_new', 'new_open_box', 'new_oem', 'refurbished_refurbished', 'used_like_new', 'used_very_good', 'used_good', 'used_acceptable',
  'collectible_like_new', 'collectible_very_good', 'collectible_good', 'collectible_acceptable', 'club_club',
];

/** One SKU keeps one ASIN, whether it is first seen in a listing, an order or the FBA stock. */
export function asinFor(sku: string, { store }: Base): string {
  const known = store.get<string>('sku-asin', sku);
  if (known) return known;
  const asin = `B0${store.digits(8)}`;
  linkSku(sku, asin, { store });
  return asin;
}

export const linkSku = (sku: string, asin: string, { store }: Base): void => store.put('sku-asin', sku, asin);
export const knownAsin = (sku: string, { store }: Base): string | undefined => store.get<string>('sku-asin', sku);
export const productOf = (asin: string, { store }: Base): Product | undefined => store.get<Product>(KIND, asin);
export const productsOf = ({ store }: Base): Product[] => store.list<Product>(KIND);

/** Adds a product to the catalog, or changes the given fields of one that is there. */
export function setProduct(input: NewProduct, base: Base): Product {
  const unknown = Object.keys(input).filter((name) => !FIELDS.includes(name));
  if (unknown.length > 0) throw invalidInput(`Unknown product field: ${unknown.join(', ')}. Known ones: ${FIELDS.join(', ')}.`);
  if (input.asin !== undefined && !ASIN.test(input.asin)) throw invalidInput('asin must be 10 capital letters or digits.');
  if (input.offers !== undefined && !Array.isArray(input.offers)) throw invalidInput('offers must be a list.');
  if (input.salesRank !== undefined && !(Number.isInteger(input.salesRank) && input.salesRank > 0)) {
    throw invalidInput('salesRank must be a whole number above 0.');
  }
  for (const name of ['identifiers', 'data'] as const) {
    const value = input[name];
    if (value !== undefined && (value === null || typeof value !== 'object' || Array.isArray(value))) throw invalidInput(`${name} must be an object.`);
  }
  for (const offer of input.offers ?? []) {
    const { currency } = marketplace(offer?.marketplaceId ?? 'ATVPDKIKX0DER');
    if (typeof offer.sellerId !== 'string' || !offer.sellerId) throw invalidInput('Each offer needs a sellerId.');
    for (const amount of [offer.price, offer.shipping ?? 0]) {
      if (!(toMinor(amount, currency) >= 0)) throw invalidInput('Offer price and shipping must be numbers of at least 0.');
    }
    if (offer.condition !== undefined && !CONDITIONS.includes(offer.condition)) {
      throw invalidInput(`condition must be one of ${CONDITIONS.join(', ')}.`);
    }
    if (offer.fulfilledBy !== undefined && !['MERCHANT', 'AMAZON'].includes(offer.fulfilledBy)) {
      throw invalidInput('fulfilledBy must be MERCHANT or AMAZON.');
    }
  }
  const linked = input.sellerSku === undefined ? undefined : knownAsin(input.sellerSku, base);
  const asin = input.asin ?? linked ?? `B0${base.store.digits(8)}`;
  if (linked && linked !== asin) throw invalidInput(`SKU ${input.sellerSku} already belongs to ${linked}.`);
  if (input.sellerSku !== undefined) linkSku(input.sellerSku, asin, base);
  const product: Product = { ...productOf(asin, base), ...input, asin };
  base.store.put(KIND, asin, product);
  return product;
}
