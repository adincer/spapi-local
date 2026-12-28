import type { SpapiLocal } from './server.ts';

const HOUR = 3_600_000;
const PRODUCTS = [
  { sellerSku: 'MUG-BLUE-350', title: 'Ceramic Mug, Blue, 350 ml', unitPrice: 14.5 },
  { sellerSku: 'TOWEL-SET-4', title: 'Cotton Towel Set, 4 Pieces', unitPrice: 39.9 },
  { sellerSku: 'LAMP-DESK-LED', title: 'LED Desk Lamp', unitPrice: 27 },
  { sellerSku: 'NOTEBOOK-A5-3', title: 'A5 Notebook, Pack of 3', unitPrice: 11.25 },
];
const STATUSES = ['UNSHIPPED', 'SHIPPED', 'UNSHIPPED', 'PENDING', 'SHIPPED', 'CANCELLED'];

/** Lists four products and creates sample orders for them with a fixed mix of statuses, one every six hours back from now. */
export function seedOrders(count: number, target: Pick<SpapiLocal, 'clock' | 'placeOrder' | 'putListing'>): void {
  if (count === 0) return;
  for (const { sellerSku, title, unitPrice } of PRODUCTS) {
    target.putListing(sellerSku, { marketplaceId: 'ATVPDKIKX0DER', title, price: unitPrice, quantity: 25 });
  }
  for (let i = 0; i < count; i++) {
    target.placeOrder({
      createdTime: target.clock.iso(target.clock.now() - (count - i) * 6 * HOUR),
      status: STATUSES[i % STATUSES.length],
      fulfilledBy: i % 5 === 4 ? 'AMAZON' : 'MERCHANT',
      items: Array.from({ length: (i % 2) + 1 }, (_, line) => ({
        ...PRODUCTS[(i + line) % PRODUCTS.length],
        quantity: ((i + line) % 3) + 1,
      })),
    });
  }
}
