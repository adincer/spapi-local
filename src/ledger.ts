import { createHash } from 'node:crypto';
import type { Context } from './context.ts';
import { invalidInput } from './errors.ts';
import { formatMinor, marketplace, toMinor } from './marketplaces.ts';
import { notify, SELLER_ID } from './notifications.ts';
import type { Json } from './spec.ts';
import { requireDate } from './validate.ts';

type Base = Pick<Context, 'store' | 'clock'>;
const DAY = 86_400_000;
const KIND = 'transaction';

export interface FinanceSettings {
  /** Share of the item price that Amazon keeps, such as 0.15. */
  referralRate: number;
  /** Charged per unit on orders that Amazon fulfils, in the marketplace currency. */
  fbaFeePerUnit: number;
  /** Days before the money from a shipment becomes available. */
  deferralDays: number;
  /** Days between scheduled payouts. */
  settlementDays: number;
}

const DEFAULTS: FinanceSettings = { referralRate: 0.15, fbaFeePerUnit: 3.5, deferralDays: 7, settlementDays: 14 };

export function financeSettings({ store }: Pick<Context, 'store'>): FinanceSettings {
  return { ...DEFAULTS, ...store.get<Partial<FinanceSettings>>('settings', 'finance') };
}

export function setFinanceSettings(input: Partial<FinanceSettings>, base: Pick<Context, 'store'>): FinanceSettings {
  for (const [name, value] of Object.entries(input)) {
    if (!(name in DEFAULTS)) throw invalidInput(`Unknown finance setting ${name}. Known ones: ${Object.keys(DEFAULTS).join(', ')}.`);
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw invalidInput(`${name} must be a number of at least 0.`);
  }
  if (input.referralRate !== undefined && input.referralRate > 1) throw invalidInput('referralRate must be between 0 and 1.');
  if (input.settlementDays !== undefined && input.settlementDays < 1) throw invalidInput('settlementDays must be at least 1.');
  const settings = { ...financeSettings(base), ...input };
  base.store.put('settings', 'finance', settings);
  return settings;
}

export interface LedgerItem {
  orderItemId: string;
  asin: string;
  sku: string;
  title: string;
  quantity: number;
  principal: number;
  commission: number;
  fbaFee: number;
}

/** One movement of money. Amounts are minor units; fees are negative. */
export interface Transaction {
  id: string;
  type: string;
  description: string;
  marketplaceId: string;
  currency: string;
  posted: number;
  /** When the money becomes available for a payout. */
  released: number;
  total: number;
  orderId?: string;
  network?: 'AFN' | 'MFN';
  items: LedgerItem[];
}

/** The fees Amazon would keep on a sale, as whole minor units. */
export function feesFor(price: number, quantity: number, fbaUnits: number, currency: string, settings: FinanceSettings) {
  return {
    commission: Math.round(price * quantity * settings.referralRate),
    fbaFee: toMinor(settings.fbaFeePerUnit, currency) * fbaUnits,
  };
}

/** Posts the money for units that shipped since the last call. Safe to call again. */
export function postShipment(order: Json, base: Base, at = base.clock.now()): void {
  const settings = financeSettings(base);
  const earlier = transactionsOf(base).filter((entry) => entry.orderId === order.orderId && entry.type === 'Shipment');
  const { currency } = marketplace(order.salesChannel.marketplaceId);
  const byAmazon = order.fulfillment.fulfilledBy === 'AMAZON';
  const items: LedgerItem[] = [];
  for (const item of order.orderItems) {
    const posted = earlier.flatMap((entry) => entry.items).filter((line) => line.orderItemId === item.orderItemId);
    const quantity = item.fulfillment.quantityFulfilled - posted.reduce((sum, line) => sum + line.quantity, 0);
    if (quantity <= 0) continue;
    const price = toMinor(item.product.price.unitPrice.amount, currency);
    const { commission, fbaFee } = feesFor(price, quantity, byAmazon ? quantity : 0, currency, settings);
    items.push({
      orderItemId: item.orderItemId,
      asin: item.product.asin,
      sku: item.product.sellerSku,
      title: item.product.title,
      quantity,
      principal: price * quantity,
      commission: -commission,
      fbaFee: -fbaFee,
    });
  }
  if (items.length === 0) return;
  save(base, {
    type: 'Shipment',
    description: 'Order Payment',
    marketplaceId: order.salesChannel.marketplaceId,
    currency,
    posted: at,
    released: at + settings.deferralDays * DAY,
    total: items.reduce((sum, item) => sum + item.principal + item.commission + item.fbaFee, 0),
    orderId: order.orderId,
    network: byAmazon ? 'AFN' : 'MFN',
    items,
  });
}

export interface NewTransaction {
  marketplaceId?: string;
  /** Negative when the seller pays. */
  amount: number | string;
  /** For example `Refund`, `Adjustment` or `ServiceFee`. */
  type?: string;
  description?: string;
  orderId?: string;
  postedDate?: string;
}

/** Adds any other movement, such as a refund or an advertising charge. It is available at once. */
export function addTransaction(input: NewTransaction, base: Base): Transaction {
  const known = ['marketplaceId', 'amount', 'type', 'description', 'orderId', 'postedDate'];
  const unknown = Object.keys(input).filter((name) => !known.includes(name));
  if (unknown.length > 0) throw invalidInput(`Unknown transaction field: ${unknown.join(', ')}.`);
  const order = input.orderId === undefined ? undefined : base.store.get<Json>('order', input.orderId);
  if (input.orderId !== undefined && !order) throw invalidInput(`Order ${input.orderId} was not found.`);
  const marketplaceId = input.marketplaceId ?? order?.salesChannel.marketplaceId ?? 'ATVPDKIKX0DER';
  const { currency } = marketplace(marketplaceId);
  const total = toMinor(input.amount, currency);
  if (!Number.isFinite(total) || input.amount === '' || input.amount === null) throw invalidInput('amount must be a number.');
  const posted = input.postedDate ? requireDate('postedDate', input.postedDate) : base.clock.now();
  const type = input.type ?? (order ? 'Refund' : 'Adjustment');
  return save(base, {
    type,
    description: input.description ?? type,
    marketplaceId,
    currency,
    posted,
    released: posted,
    total,
    orderId: input.orderId,
    items: [],
  });
}

function save(base: Base, transaction: Omit<Transaction, 'id'>): Transaction {
  const saved = { id: `local-${base.store.digits(20)}`, ...transaction };
  base.store.put(KIND, saved.id, saved);
  const { marketplaceId, currency } = saved;
  const payload = {
    TransactionUpdateNotification: {
      SellingPartnerMetadata: { SellingPartnerId: SELLER_ID, MarketplaceId: marketplaceId, AccountType: 'PAYABLE' },
      RelatedIdentifiers: saved.orderId ? [{ RelatedIdentifierName: 'OrderId', RelatedIdentifierValue: saved.orderId }] : [],
      TransactionType: saved.type,
      PostedDate: base.clock.iso(saved.posted),
      TotalAmount: { CurrencyAmount: Number(formatMinor(saved.total, currency)), CurrencyCode: currency },
    },
  };
  notify('TRANSACTION_UPDATE', payload, base, { marketplaceId });
  return saved;
}

export const transactionsOf = ({ store }: Pick<Context, 'store'>): Transaction[] =>
  store.list<Transaction>(KIND).sort((a, b) => a.posted - b.posted || (a.id < b.id ? -1 : 1));

/** An on-demand payout keeps the list of what it paid, because later changes must not alter it. */
interface OnDemandPayout {
  id: string;
  marketplaceId: string;
  at: number;
  transactionIds: string[];
}

export interface Settlement {
  id: string;
  marketplaceId: string;
  currency: string;
  start: number;
  /** Undefined while the settlement is still open. */
  end?: number;
  /** When an open settlement will be paid. */
  due: number;
  type: 'SCHEDULED' | 'ON_DEMAND';
  transactions: Transaction[];
  total: number;
}

const sum = (entries: Transaction[]) => entries.reduce((total, entry) => total + entry.total, 0);
const settlementId = (...parts: unknown[]) =>
  (BigInt(`0x${createHash('sha256').update(parts.join(' ')).digest('hex')}`) % 10n ** 11n).toString().padStart(11, '0');

/**
 * Works out every settlement of one marketplace from its transactions, oldest first.
 * The last one is always open. Money that is still deferred at the end of a period, or
 * a balance that isn't above zero, moves to the next period.
 */
export function settlementsOf(marketplaceId: string, base: Base, now = base.clock.now()): Settlement[] {
  const { currency } = marketplace(marketplaceId);
  const period = financeSettings(base).settlementDays * DAY;
  const all = transactionsOf(base).filter((entry) => entry.marketplaceId === marketplaceId && entry.posted <= now);
  const onDemand = base.store
    .list<OnDemandPayout>('on-demand-payout')
    .filter((payout) => payout.marketplaceId === marketplaceId && payout.at <= now);
  const paidOnDemand = new Set(onDemand.flatMap((payout) => payout.transactionIds));
  const first = all[0]?.posted ?? now;
  const firstStart = Math.floor(first / period) * period;

  const settlements: Settlement[] = onDemand.map((payout) => {
    const transactions = all.filter((entry) => payout.transactionIds.includes(entry.id));
    return {
      id: payout.id,
      marketplaceId,
      currency,
      start: Math.max(firstStart, Math.floor(payout.at / period) * period),
      end: payout.at,
      due: payout.at,
      type: 'ON_DEMAND',
      transactions,
      total: sum(transactions),
    };
  });

  let open = all.filter((entry) => !paidOnDemand.has(entry.id));
  let start = firstStart;
  for (let end = firstStart + period; end <= now; end += period) {
    const ready = open.filter((entry) => entry.released <= end);
    if (sum(ready) <= 0) continue;
    settlements.push({
      id: settlementId(marketplaceId, end),
      marketplaceId,
      currency,
      start,
      end,
      due: end,
      type: 'SCHEDULED',
      transactions: ready,
      total: sum(ready),
    });
    open = open.filter((entry) => entry.released > end);
    start = end;
  }
  settlements.sort((a, b) => a.end! - b.end!);
  settlements.forEach((settlement, index) => {
    settlement.start = Math.max(settlement.start, settlements[index - 1]?.end ?? 0);
  });
  const due = (Math.floor(now / period) + 1) * period;
  settlements.push({
    id: settlementId(marketplaceId, due),
    marketplaceId,
    currency,
    start: Math.max(start, settlements.at(-1)?.end ?? 0),
    due,
    type: 'SCHEDULED',
    transactions: open,
    total: sum(open.filter((entry) => entry.released <= now)),
  });
  return settlements;
}

export interface Balance {
  available: number;
  deferred: number;
}

export function balanceOf(marketplaceId: string, base: Base, now = base.clock.now()): Balance {
  const open = settlementsOf(marketplaceId, base, now).at(-1)!;
  return { available: open.total, deferred: sum(open.transactions) - open.total };
}

/** What the open settlement would pay on its due date if nothing else happened. */
export const expectedTotal = (open: Settlement): number => sum(open.transactions.filter((entry) => entry.released <= open.due));

export function payOnDemand(marketplaceId: string, base: Base): OnDemandPayout {
  const now = base.clock.now();
  const recent = base.store
    .list<OnDemandPayout>('on-demand-payout')
    .some((payout) => payout.marketplaceId === marketplaceId && now - payout.at < DAY);
  if (recent) throw invalidInput('Only one on-demand payout is allowed for each marketplace and account type within 24 hours.');
  const open = settlementsOf(marketplaceId, base).at(-1)!;
  if (open.total <= 0) throw invalidInput('There is no available balance to pay out.');
  const payout: OnDemandPayout = {
    id: base.store.digits(11),
    marketplaceId,
    at: now,
    transactionIds: open.transactions.filter((entry) => entry.released <= now).map((entry) => entry.id),
  };
  base.store.put('on-demand-payout', payout.id, payout);
  return payout;
}

/** Marketplaces that have seen money, or the requested ones among the known. */
export function activeMarketplaces(requested: string[] | undefined, base: Pick<Context, 'store'>): string[] {
  if (requested?.length) return [...new Set(requested)].map((id) => marketplace(id).id);
  return [...new Set(transactionsOf(base).map((entry) => entry.marketplaceId))].sort();
}
