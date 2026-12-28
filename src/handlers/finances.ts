import type { Context, Handlers } from '../context.ts';
import { invalidInput, notFound } from '../errors.ts';
import {
  activeMarketplaces, balanceOf, expectedTotal, payOnDemand, settlementsOf, transactionsOf,
  type LedgerItem, type Settlement, type Transaction,
} from '../ledger.ts';
import { formatMinor, marketplace } from '../marketplaces.ts';
import { paginate } from '../paging.ts';
import type { Json } from '../spec.ts';
import { requireDate } from '../validate.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const PARTNER_ID = 'A1SPAPILOCAL00';
const ACCOUNT_TAIL = '1234';
const PAGE_SIZE = 100;

/** Amazon's own examples spell this account "Standard Orders" and "STANDARD_ORDERS". */
const isStandardOrders = (accountType: string | undefined) =>
  accountType === undefined || accountType.toUpperCase().replace(/[ -]/g, '_') === 'STANDARD_ORDERS';

const amountOf = (minor: number, currency: string) => ({
  currencyCode: currency,
  currencyAmount: Number(formatMinor(minor, currency)),
});

const partner = (marketplaceId: string, accountType: string) => ({ partnerId: PARTNER_ID, accountType, marketplaceId });

const breakdown = (type: string, minor: number, currency: string, breakdowns: Json[] = []) => ({
  breakdownType: type,
  breakdownAmount: amountOf(minor, currency),
  breakdowns,
});

/** Sales, expenses and everything else, leaving out empty groups. */
function breakdownsOf(entries: Transaction[], currency: string): Json[] {
  const total = (pick: (item: LedgerItem) => number) =>
    entries.flatMap((entry) => entry.items).reduce((sum, item) => sum + pick(item), 0);
  const principal = total((item) => item.principal);
  const commission = total((item) => item.commission);
  const fbaFee = total((item) => item.fbaFee);
  const result: Json[] = [];
  if (principal !== 0) result.push(breakdown('Sales', principal, currency, [breakdown('Product Charges', principal, currency)]));
  if (commission + fbaFee !== 0) {
    const fees = [breakdown('Commission', commission, currency)];
    if (fbaFee !== 0) fees.push(breakdown('FBA fees', fbaFee, currency));
    result.push(breakdown('Expenses', commission + fbaFee, currency, fees));
  }
  const others = new Map<string, number>();
  for (const entry of entries) {
    if (entry.items.length === 0) others.set(entry.type, (others.get(entry.type) ?? 0) + entry.total);
  }
  for (const [type, amount] of others) result.push(breakdown(type, amount, currency));
  return result;
}

function transactionView(entry: Transaction, settlement: Settlement | undefined, { clock }: Context): Json {
  const deferred = entry.released > entry.posted;
  const status = !deferred ? 'RELEASED' : entry.released > clock.now() ? 'DEFERRED' : 'DEFERRED_RELEASED';
  const identifier = (name: string, value: string) => ({ relatedIdentifierName: name, relatedIdentifierValue: value });
  const settled = settlement && status !== 'DEFERRED' ? settlement.id : undefined;
  return {
    sellingPartnerMetadata: { sellingPartnerId: PARTNER_ID, accountType: 'Standard Orders', marketplaceId: entry.marketplaceId },
    relatedIdentifiers: [
      ...(entry.orderId ? [identifier('ORDER_ID', entry.orderId)] : []),
      ...(settled ? [identifier('FINANCIAL_EVENT_GROUP_ID', settled), identifier('SETTLEMENT_ID', settled)] : []),
    ],
    transactionType: entry.type,
    transactionId: entry.id,
    transactionStatus: status,
    description: entry.description,
    postedDate: clock.iso(entry.posted),
    totalAmount: amountOf(entry.total, entry.currency),
    marketplaceDetails: { marketplaceId: entry.marketplaceId, marketplaceName: marketplace(entry.marketplaceId).name },
    items: entry.items.map((item) => ({
      description: item.title,
      relatedIdentifiers: [{ itemRelatedIdentifierName: 'ORDER_ADJUSTMENT_ITEM_ID', itemRelatedIdentifierValue: item.orderItemId }],
      totalAmount: amountOf(item.principal + item.commission + item.fbaFee, entry.currency),
      breakdowns: breakdownsOf([{ ...entry, items: [item] }], entry.currency),
      contexts: [
        { contextType: 'ProductContext', asin: item.asin, sku: item.sku, quantityShipped: item.quantity, fulfillmentNetwork: entry.network },
      ],
    })),
    contexts: deferred ? [{ contextType: 'DeferredContext', deferralReason: 'DD7', maturityDate: clock.iso(entry.released) }] : [],
    breakdowns: breakdownsOf([entry], entry.currency),
  };
}

const settledBy = (ids: string[], context: Context): Settlement[] => ids.flatMap((id) => settlementsOf(id, context));

function dateRange(query: Json, afterName: string, beforeName: string, now: number): [number, number] {
  const after = query[afterName] ? requireDate(afterName, query[afterName]) : 0;
  const before = query[beforeName] ? requireDate(beforeName, query[beforeName]) : Infinity;
  if (before !== Infinity && before <= after) throw invalidInput(`${beforeName} must be later than ${afterName}.`);
  if (before !== Infinity && before > now - 2 * 60_000) {
    throw invalidInput(`${beforeName} must be more than two minutes before the time of the request.`);
  }
  return [after, before];
}

const PAYOUT_STEPS = [
  { status: 'STARTED', after: 0 },
  { status: 'IN_TRANSIT', after: 6 * HOUR },
  { status: 'PAID', after: 2 * DAY },
];

function payoutView(settlement: Settlement, { clock }: Context): Json {
  const end = settlement.end!;
  const history = PAYOUT_STEPS.filter((step) => end + step.after <= clock.now()).map((step) => ({
    status: step.status,
    lastUpdatedDate: clock.iso(end + step.after),
  }));
  return {
    id: settlement.id,
    partnerMetadata: partner(settlement.marketplaceId, 'STANDARD_ORDERS'),
    currentStatus: history.at(-1)!.status,
    statusHistory: history,
    type: settlement.type,
    amount: amountOf(settlement.total, settlement.currency),
    accountTail: ACCOUNT_TAIL,
    paymentMethod: 'BANK_ACCOUNT',
    creationDate: clock.iso(end),
    traceId: `LOCAL${settlement.id}`,
    period: { startDate: clock.iso(settlement.start), endDate: clock.iso(end) },
    relatedIdentifiers: [{ relatedIdentifierName: 'SETTLEMENT_ID', relatedIdentifierValue: settlement.id }],
  };
}

const oldAmount = (minor: number, currency: string) => ({
  CurrencyCode: currency,
  CurrencyAmount: Number(formatMinor(minor, currency)),
});

/** Finances v0 sorts events into lists by kind. Deferred events stay out until released. */
function oldEvents(entries: Transaction[], { clock }: Context): Json {
  const events: Json = {};
  const add = (list: string, event: Json) => (events[list] ??= []).push(event);
  for (const entry of entries) {
    const shared = { PostedDate: clock.iso(entry.posted) };
    if (entry.type === 'Shipment') {
      add('ShipmentEventList', {
        AmazonOrderId: entry.orderId,
        MarketplaceName: marketplace(entry.marketplaceId).name,
        ...shared,
        ShipmentItemList: entry.items.map((item) => ({
          SellerSKU: item.sku,
          OrderItemId: item.orderItemId,
          QuantityShipped: item.quantity,
          ItemChargeList: [{ ChargeType: 'Principal', ChargeAmount: oldAmount(item.principal, entry.currency) }],
          ItemFeeList: [
            { FeeType: 'Commission', FeeAmount: oldAmount(item.commission, entry.currency) },
            ...(item.fbaFee ? [{ FeeType: 'FBAPerUnitFulfillmentFee', FeeAmount: oldAmount(item.fbaFee, entry.currency) }] : []),
          ],
        })),
      });
    } else if (entry.type === 'Refund' && entry.orderId) {
      add('RefundEventList', {
        AmazonOrderId: entry.orderId,
        MarketplaceName: marketplace(entry.marketplaceId).name,
        ...shared,
        OrderChargeAdjustmentList: [{ ChargeType: 'Principal', ChargeAmount: oldAmount(entry.total, entry.currency) }],
      });
    } else {
      add('AdjustmentEventList', { AdjustmentType: entry.type, ...shared, AdjustmentAmount: oldAmount(entry.total, entry.currency) });
    }
  }
  return events;
}

function oldEventPage(entries: Transaction[], query: Json, context: Context) {
  const now = context.clock.now();
  const [after, before] = dateRange(query, 'PostedAfter', 'PostedBefore', now);
  const found = entries.filter((entry) => entry.released <= now && entry.posted >= after && entry.posted < before);
  const { page, nextToken } = paginate(found, { query, tokenName: 'NextToken', pageSize: query.MaxResultsPerPage, now });
  return { status: 200, body: { payload: { ...(nextToken && { NextToken: nextToken }), FinancialEvents: oldEvents(page, context) } } };
}

export const financeHandlers: Handlers = {
  'finances_2024-06-19.listTransactions': ({ query }, context) => {
    const now = context.clock.now();
    const { relatedIdentifierName: name, relatedIdentifierValue: value } = query;
    if (Boolean(name) !== Boolean(value)) throw invalidInput('relatedIdentifierName and relatedIdentifierValue must be used together.');
    if (!name && !query.postedAfter) throw invalidInput('postedAfter is required when no related identifier is given.');
    if (name && !['ORDER_ID', 'SETTLEMENT_ID', 'FINANCIAL_EVENT_GROUP_ID'].includes(name)) {
      throw invalidInput('relatedIdentifierName must be ORDER_ID, SETTLEMENT_ID or FINANCIAL_EVENT_GROUP_ID.');
    }
    const [after, before] = dateRange(query, 'postedAfter', 'postedBefore', now);
    const settlementOf = new Map<string, Settlement>();
    for (const settlement of settledBy(activeMarketplaces(undefined, context), context)) {
      for (const entry of settlement.transactions) settlementOf.set(entry.id, settlement);
    }
    const tooWide = before !== Infinity && query.postedAfter && before - after > 180 * DAY;
    const views = (tooWide ? [] : transactionsOf(context))
      .filter((entry) => entry.posted <= now && entry.posted >= after && entry.posted < before)
      .filter((entry) => !query.marketplaceId || entry.marketplaceId === query.marketplaceId)
      .map((entry) => transactionView(entry, settlementOf.get(entry.id), context))
      .filter((view) => !query.transactionStatus || view.transactionStatus === query.transactionStatus)
      .filter(
        (view) =>
          !name || view.relatedIdentifiers.some((id: Json) => id.relatedIdentifierName === name && id.relatedIdentifierValue === value),
      );
    const { page, nextToken } = paginate(views, { query, tokenName: 'nextToken', pageSize: PAGE_SIZE, now });
    return { status: 200, body: { payload: { ...(nextToken && { nextToken }), transactions: page } } };
  },

  'finances_2024-06-19.listBalances': ({ query }, context) => {
    const { clock } = context;
    let at = clock.now();
    if (query.asOfDate) {
      const day = requireDate('asOfDate', query.asOfDate);
      if (day > at) throw invalidInput("asOfDate can't be in the future.");
      // The balance at the end of that day, in UTC.
      at = Math.min(at, day + DAY - 1);
    }
    const types = ['AVAILABLE', 'RESERVED', 'TOTAL', 'DEFERRED', 'ACCOUNT_LEVEL_RESERVE'];
    if (query.balanceType && !types.includes(query.balanceType)) throw invalidInput(`balanceType must be one of ${types.join(', ')}.`);
    const ids = isStandardOrders(query.accountType) ? activeMarketplaces(query.marketplaceIds, context) : [];
    const balances = ids.flatMap((id) => {
      const { currency } = marketplace(id);
      const { available, deferred } = balanceOf(id, context, at);
      const part = (balanceType: string, minor: number, parts?: Json[]) => ({
        balanceType,
        amount: amountOf(minor, currency),
        ...(parts && { balances: parts }),
      });
      const tree = part('TOTAL', available + deferred, [
        part('AVAILABLE', available),
        part('RESERVED', deferred, [part('DEFERRED', deferred), part('ACCOUNT_LEVEL_RESERVE', 0)]),
      ]);
      const find = (node: Json): Json | undefined =>
        node.balanceType === query.balanceType ? node : (node.balances ?? []).map(find).find(Boolean);
      const chosen = query.balanceType ? find(tree)! : tree;
      return [{
        partnerMetadata: partner(id, 'Standard Orders'),
        ...chosen,
        ...(query.asOfDate ? { asOfDate: query.asOfDate } : { lastUpdatedTime: clock.iso(at) }),
      }];
    });
    const { page, nextToken } = paginate(balances, { query, tokenName: 'nextToken', pageSize: 500, now: clock.now() });
    return { status: 200, body: { balances: page, ...(nextToken && { nextToken }) } };
  },

  'finances_2024-06-19.listSummary': ({ query }, context) => {
    const { clock } = context;
    const { relatedIdentifierName: name, relatedIdentifierValue: value } = query;
    if (name && name !== 'SETTLEMENT_ID') throw invalidInput('relatedIdentifierName must be SETTLEMENT_ID.');
    if (Boolean(name) !== Boolean(value)) throw invalidInput('relatedIdentifierName and relatedIdentifierValue must be used together.');
    if (!name && !(query.periodStart && query.periodEnd)) throw invalidInput('Give a settlement, or both periodStart and periodEnd.');
    const ids = isStandardOrders(query.accountType) ? activeMarketplaces(query.marketplaceIds, context) : [];
    const summary = (id: string, entries: Transaction[], start: string, end: string, settlement?: string) => {
      const { currency } = marketplace(id);
      return {
        partnerMetadata: partner(id, 'Standard Orders'),
        netProceeds: amountOf(entries.reduce((sum, entry) => sum + entry.total, 0), currency),
        ...(settlement && { relatedIdentifiers: [{ relatedIdentifierName: 'SETTLEMENT_ID', relatedIdentifierValue: settlement }] }),
        breakdowns: breakdownsOf(entries, currency),
        periodStart: start,
        periodEnd: end,
      };
    };
    let summaries: Json[];
    if (name) {
      summaries = settledBy(ids, context)
        .filter((settlement) => settlement.id === value)
        .map((s) => summary(s.marketplaceId, s.transactions, clock.iso(s.start), clock.iso(s.end ?? clock.now()), s.id));
    } else {
      const start = requireDate('periodStart', query.periodStart);
      const end = requireDate('periodEnd', query.periodEnd) + DAY;
      if (end <= start) throw invalidInput("periodEnd can't be before periodStart.");
      summaries = ids.map((id) => {
        const entries = transactionsOf(context).filter(
          (entry) => entry.marketplaceId === id && entry.posted >= start && entry.posted < end && entry.posted <= clock.now(),
        );
        return summary(id, entries, query.periodStart, query.periodEnd);
      });
    }
    const { page, nextToken } = paginate(summaries, { query, tokenName: 'nextToken', pageSize: PAGE_SIZE, now: clock.now() });
    return { status: 200, body: { summaries: page, ...(nextToken && { nextToken }) } };
  },

  'transfers_2024-06-01.listPayouts': ({ query }, context) => {
    const now = context.clock.now();
    const after = query.createdAfter ? requireDate('createdAfter', query.createdAfter) : 0;
    const before = query.createdBefore ? requireDate('createdBefore', query.createdBefore) : Infinity;
    const ids = isStandardOrders(query.accountType) ? activeMarketplaces(query.marketplaceIds, context) : [];
    const payouts = ids.flatMap((id) =>
      settlementsOf(id, context)
        .filter((s) => s.end !== undefined && s.end >= after && s.end < before && (!query.payoutId || s.id === query.payoutId))
        .reverse(),
    );
    const { page, nextToken } = paginate(payouts, { query, tokenName: 'nextToken', pageSize: PAGE_SIZE, now });
    return { status: 200, body: { payouts: page.map((payout) => payoutView(payout, context)), ...(nextToken && { nextToken }) } };
  },

  'transfers_2024-06-01.listExpectedPayouts': ({ query }, context) => {
    const { clock } = context;
    const ids = isStandardOrders(query.accountType) ? activeMarketplaces(query.marketplaceIds, context) : [];
    const expected = ids.map((id) => {
      const open = settlementsOf(id, context).at(-1)!;
      const total = expectedTotal(open);
      return {
        partnerMetadata: partner(id, 'STANDARD_ORDERS'),
        status: total > 0 ? 'SCHEDULED' : 'NO_PAYOUT_EXPECTED',
        ...(total > 0 && { amount: amountOf(total, open.currency), scheduledDate: clock.iso(open.due) }),
        accountTail: ACCOUNT_TAIL,
        paymentMethod: 'BANK_ACCOUNT',
        period: { startDate: clock.iso(open.start), endDate: clock.iso(open.due) },
        relatedIdentifiers: [{ relatedIdentifierName: 'SETTLEMENT_ID', relatedIdentifierValue: open.id }],
      };
    });
    const { page, nextToken } = paginate(expected, { query, tokenName: 'nextToken', pageSize: PAGE_SIZE, now: clock.now() });
    return { status: 200, body: { expectedPayouts: page, ...(nextToken && { nextToken }) } };
  },

  'transfers_2024-06-01.initiatePayout': ({ body }, context) => {
    if (!isStandardOrders(body.accountType)) throw invalidInput('spapi-local has one account type: Standard Orders.');
    return { status: 200, body: { payoutReferenceId: payOnDemand(marketplace(body.marketplaceId).id, context).id } };
  },

  'transfers_2024-06-01.getPaymentMethods': ({ query }) => {
    const { country } = marketplace(query.marketplaceId);
    const method = {
      accountHolderName: 'Test Seller',
      paymentMethodId: 'local-bank-account',
      tail: ACCOUNT_TAIL,
      countryCode: country,
      paymentMethodType: 'BANK_ACCOUNT',
      assignmentType: 'DEFAULT_DEPOSIT_METHOD',
    };
    const wanted: string[] | undefined = query.paymentMethodTypes;
    return { status: 200, body: { paymentMethods: !wanted || wanted.includes('BANK_ACCOUNT') ? [method] : [] } };
  },

  'financesV0.listFinancialEventGroups': ({ query }, context) => {
    const { clock } = context;
    const now = clock.now();
    const [after, before] = dateRange(query, 'FinancialEventGroupStartedAfter', 'FinancialEventGroupStartedBefore', now);
    const groups = settledBy(activeMarketplaces(undefined, context), context)
      .filter((group) => group.start >= after && group.start < before)
      .sort((a, b) => b.start - a.start);
    const { page, nextToken } = paginate(groups, { query, tokenName: 'NextToken', pageSize: query.MaxResultsPerPage, now });
    const list = page.map((group) => {
      const closed = group.end !== undefined && payoutView(group, context);
      return {
        FinancialEventGroupId: group.id,
        ProcessingStatus: closed ? 'Closed' : 'Open',
        ...(closed && {
          FundTransferStatus: closed.currentStatus === 'PAID' ? 'Succeeded' : 'Processing',
          FundTransferDate: closed.creationDate,
          TraceId: closed.traceId,
          FinancialEventGroupEnd: closed.creationDate,
        }),
        OriginalTotal: oldAmount(group.total, group.currency),
        AccountTail: ACCOUNT_TAIL,
        BeginningBalance: oldAmount(0, group.currency),
        FinancialEventGroupStart: clock.iso(group.start),
      };
    });
    return { status: 200, body: { payload: { ...(nextToken && { NextToken: nextToken }), FinancialEventGroupList: list } } };
  },

  'financesV0.listFinancialEventsByGroupId': ({ path, query }, context) => {
    const group = settledBy(activeMarketplaces(undefined, context), context).find((entry) => entry.id === path.eventGroupId);
    if (!group) throw notFound(`Financial event group ${path.eventGroupId} was not found.`);
    return oldEventPage(group.transactions, query, context);
  },

  'financesV0.listFinancialEventsByOrderId': ({ path, query }, context) => {
    if (!context.store.get('order', path.orderId!)) throw notFound(`Order ${path.orderId} was not found.`);
    return oldEventPage(transactionsOf(context).filter((entry) => entry.orderId === path.orderId), query, context);
  },

  'financesV0.listFinancialEvents': ({ query }, context) => oldEventPage(transactionsOf(context), query, context),
};
