/** Calendar steps in any IANA time zone, using only what Intl knows. */
export interface LocalTime {
  year: number;
  /** 1 to 12. Values outside roll over, as with Date.UTC. */
  month: number;
  day: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(zone: string): Intl.DateTimeFormat {
  let format = formatters.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
    });
    formatters.set(zone, format);
  }
  return format;
}

/** Milliseconds to add to UTC to get local time. Throws a RangeError for an unknown zone. */
export function offsetAt(time: number, zone: string): number {
  const parts = Object.fromEntries(formatter(zone).formatToParts(time).map((part) => [part.type, Number(part.value)]));
  const local = Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!);
  return local - Math.floor(time / 1000) * 1000;
}

export function localDate(time: number, zone: string): LocalTime {
  const local = new Date(time + offsetAt(time, zone));
  return { year: local.getUTCFullYear(), month: local.getUTCMonth() + 1, day: local.getUTCDate() };
}

/** The moment a local day begins. */
export function startOfDay({ year, month, day }: LocalTime, zone: string): number {
  const local = Date.UTC(year, month - 1, day);
  const guess = local - offsetAt(local, zone);
  // The offset can differ on the other side of a clock change, so look again from there.
  return local - offsetAt(guess, zone);
}

/** Formats like Amazon's sales intervals: 2018-05-01T00:00-07:00, or Z for UTC. */
export function isoWithOffset(time: number, zone: string): string {
  const offset = offsetAt(time, zone);
  const local = new Date(time + offset).toISOString().slice(0, 16);
  if (zone === 'UTC') return `${local}Z`;
  const minutes = Math.abs(offset) / 60_000;
  const pad = (value: number) => String(Math.floor(value)).padStart(2, '0');
  return `${local}${offset < 0 ? '-' : '+'}${pad(minutes / 60)}:${pad(minutes % 60)}`;
}
