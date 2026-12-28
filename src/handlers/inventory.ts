import { invalidInput, notFound } from '../errors.ts';
import type { Handlers } from '../context.ts';
import { asinFor } from '../products.ts';
import { decodeToken, encodeToken, scopeOf } from '../paging.ts';

interface Item {
  sellerSku: string;
  marketplaceId: string;
  productName: string;
  asin: string;
  fnSku: string;
  quantity: number;
  updated: number;
}

const KIND = 'inventory';
const PAGE_SIZE = 50;
const TOKEN_LIFETIME_MS = 30_000;
const keyOf = (marketplaceId: string, sku: string) => JSON.stringify([marketplaceId, sku]);

/** createInventoryItem, addInventory and deleteInventoryItem exist only in Amazon's own sandbox. */
export const inventoryHandlers: Handlers = {
  'fbaInventory.createInventoryItem': ({ body }, { store, clock }) => {
    const key = keyOf(body.marketplaceId, body.sellerSku);
    if (store.get(KIND, key)) throw invalidInput(`Inventory item ${body.sellerSku} already exists.`);
    const item: Item = {
      ...body,
      asin: asinFor(body.sellerSku, { store }),
      fnSku: `X00${store.digits(7)}`,
      quantity: 0,
      updated: clock.now(),
    };
    store.put(KIND, key, item);
    return { status: 200, body: {} };
  },

  'fbaInventory.addInventory': ({ body, headers }, { store, clock }) => {
    const token = String(headers['x-amzn-idempotency-token']);
    if (store.get('inventory-token', token)) return { status: 200, body: {} };
    const changed = new Map<string, Item>();
    for (const entry of body.inventoryItems ?? []) {
      const key = keyOf(entry.marketplaceId, entry.sellerSku);
      const item = changed.get(key) ?? store.get<Item>(KIND, key);
      if (!item) throw notFound(`Inventory item ${entry.sellerSku} was not found.`);
      item.quantity += entry.quantity;
      if (item.quantity < 0) throw invalidInput(`Inventory of ${entry.sellerSku} can't go below zero.`);
      item.updated = clock.now();
      changed.set(key, item);
    }
    for (const [key, item] of changed) store.put(KIND, key, item);
    store.put('inventory-token', token, true);
    return { status: 200, body: {} };
  },

  'fbaInventory.deleteInventoryItem': ({ path, query }, { store }) => {
    if (!store.delete(KIND, keyOf(query.marketplaceId, path.sellerSku!))) {
      throw notFound(`Inventory item ${path.sellerSku} was not found.`);
    }
    return { status: 200, body: {} };
  },

  'fbaInventory.getInventorySummaries': ({ query }, { store, clock }) => {
    const skus: string[] | undefined = query.sellerSkus ?? (query.sellerSku ? [query.sellerSku] : undefined);
    const scope = scopeOf(query, ['nextToken']);
    let offset = 0;
    if (query.nextToken) {
      const token = decodeToken(query.nextToken, 'nextToken', clock.now());
      if (token.scope !== scope) throw invalidInput('Use the same parameters as the request that returned the nextToken.');
      offset = token.offset;
    }
    const items = store
      .list<Item>(KIND)
      .filter(
        (item) =>
          query.marketplaceIds.includes(item.marketplaceId) &&
          (!skus || skus.includes(item.sellerSku)) &&
          (!query.startDateTime || item.updated >= Date.parse(query.startDateTime)),
      );
    const end = offset + PAGE_SIZE;
    return {
      status: 200,
      body: {
        payload: {
          granularity: { granularityType: query.granularityType, granularityId: query.granularityId },
          inventorySummaries: items.slice(offset, end).map((item) => ({
            asin: item.asin,
            fnSku: item.fnSku,
            sellerSku: item.sellerSku,
            condition: 'NewItem',
            productName: item.productName,
            totalQuantity: item.quantity,
            lastUpdatedTime: clock.iso(item.updated),
            ...(query.details && {
              inventoryDetails: {
                fulfillableQuantity: item.quantity,
                inboundWorkingQuantity: 0,
                inboundShippedQuantity: 0,
                inboundReceivingQuantity: 0,
              },
            }),
          })),
        },
        ...(end < items.length && {
          pagination: { nextToken: encodeToken({ offset: end, expires: clock.now() + TOKEN_LIFETIME_MS, scope }) },
        }),
      },
    };
  },
};
