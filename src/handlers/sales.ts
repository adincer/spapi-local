import type { Handlers } from '../context.ts';
import { invalidInput } from '../errors.ts';
import { formatMinor, marketplace, toMinor } from '../marketplaces.ts';
import type { Json } from '../spec.ts';
import { isoWithOffset, localDate, offsetAt, startOfDay, type LocalTime } from '../timezone.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function parseInterval(text: string): { start: number; end: number; offset: number } {
  const parts = text.split('--');
  const valid = parts.length === 2 && parts.every((part) => /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:?\d{2})$/.test(part));
  const [start, end] = parts.map((part) => Date.parse(part)) as [number, number];
  if (!valid || Number.isNaN(start) || Number.isNaN(end)) {
    throw invalidInput('interval must be two date-times with Z or an offset, separated by --. In a URL, write + as %2B.');
  }
  if (end <= start) throw invalidInput('The interval must end after it starts.');
  const zone = /([+-])(\d{2}):?(\d{2})$/.exec(parts[0]!);
  const offset = zone ? (zone[1] === '-' ? -1 : 1) * (Number(zone[2]) * 60 + Number(zone[3])) * 60_000 : 0;
  return { start, end, offset };
}

/** The start of the period after the one that contains `time`. */
function nextBoundary(time: number, granularity: string, zone: string, firstDayOfWeek: string): number {
  if (granularity === 'Hour') return (Math.floor(time / HOUR) + 1) * HOUR;
  const date = localDate(time, zone);
  let next: LocalTime;
  if (granularity === 'Day') next = { ...date, day: date.day + 1 };
  else if (granularity === 'Month') next = { ...date, month: date.month + 1, day: 1 };
  else if (granularity === 'Year') next = { year: date.year + 1, month: 1, day: 1 };
  else {
    const weekday = new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
    const first = firstDayOfWeek === 'Sunday' ? 0 : 1;
    next = { ...date, day: date.day + 7 - ((weekday - first + 7) % 7) };
  }
  return startOfDay(next, zone);
}

export const salesHandlers: Handlers = {
  'sales.getOrderMetrics': ({ query }, { store, clock }) => {
    if (query.marketplaceIds.length !== 1) throw invalidInput('Only one marketplace can be specified.');
    if (query.asin && query.sku) throw invalidInput("asin and sku can't be used together.");
    const { id, currency } = marketplace(query.marketplaceIds[0]);
    const { start, end, offset } = parseInterval(query.interval);
    const { granularity } = query;
    const zone: string = query.granularityTimeZone ?? 'UTC';
    if (!['Hour', 'Total'].includes(granularity) && !query.granularityTimeZone) {
      throw invalidInput('granularityTimeZone is required when granularity is greater than Hour.');
    }
    let zoneOffset: number;
    try {
      zoneOffset = offsetAt(start, zone);
    } catch {
      throw invalidInput(`Unknown granularityTimeZone ${zone}.`);
    }
    if (query.granularityTimeZone && zoneOffset !== offset) throw invalidInput('granularityTimeZone must match the offset of the interval.');
    const oldest = clock.now() - (granularity === 'Hour' ? 30 : 731) * DAY;
    if (start < oldest) throw invalidInput(`With granularity ${granularity}, the interval can start at most ${granularity === 'Hour' ? '30 days' : '2 years'} ago.`);

    const lines = store
      .list<Json>('order')
      .filter(
        (order) =>
          order.salesChannel.marketplaceId === id &&
          order.fulfillment.fulfillmentStatus !== 'CANCELLED' &&
          (query.buyerType === 'All' || (query.buyerType === 'B2B') === order.programs.includes('AMAZON_BUSINESS')) &&
          (!query.fulfillmentNetwork || (query.fulfillmentNetwork === 'AFN') === (order.fulfillment.fulfilledBy === 'AMAZON')) &&
          (!query.amazonProgram || order.programs.includes('AMAZON_HAUL')),
      )
      .flatMap((order) =>
        order.orderItems
          .filter((item: Json) => (!query.asin || item.product.asin === query.asin) && (!query.sku || item.product.sellerSku === query.sku))
          .map((item: Json) => ({
            orderId: order.orderId as string,
            time: Date.parse(order.createdTime),
            units: item.quantityOrdered as number,
            sales: toMinor(item.proceeds.proceedsTotal.amount, currency),
          })),
      );

    const payload: Json[] = [];
    for (let from = start; from < end; ) {
      const to = granularity === 'Total' ? end : Math.min(end, nextBoundary(from, granularity, zone, query.firstDayOfWeek));
      const inside = lines.filter((line) => line.time >= from && line.time < to);
      const units = inside.reduce((sum, line) => sum + line.units, 0);
      const sales = inside.reduce((sum, line) => sum + line.sales, 0);
      const money = (minor: number) => ({ currencyCode: currency, amount: formatMinor(minor, currency) });
      payload.push({
        interval: `${isoWithOffset(from, zone)}--${isoWithOffset(to, zone)}`,
        unitCount: units,
        orderItemCount: inside.length,
        orderCount: new Set(inside.map((line) => line.orderId)).size,
        averageUnitPrice: money(units ? Math.round(sales / units) : 0),
        totalSales: money(sales),
      });
      from = to;
    }
    return { status: 200, body: { payload } };
  },
};
