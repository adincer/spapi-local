/** Server time. Tests can move it forward instead of sleeping. */
export class Clock {
  private offset = 0;
  private frozenAt: number | undefined;

  constructor(startAt?: string | number | Date) {
    if (startAt !== undefined) {
      const time = new Date(startAt).getTime();
      if (Number.isNaN(time)) throw new Error(`Not a valid date: ${String(startAt)}`);
      this.frozenAt = time;
    }
  }

  now(): number {
    return (this.frozenAt ?? Date.now()) + this.offset;
  }

  iso(at = this.now()): string {
    return new Date(at).toISOString();
  }

  advance(ms: number): void {
    this.offset += ms;
  }

  reset(): void {
    this.offset = 0;
  }
}

const UNITS: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** Accepts milliseconds as a number, or text such as `500ms`, `30s`, `5m`, `1h`, `2d`. */
export function parseDuration(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  const match = typeof value === 'string' ? /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(value.trim()) : null;
  if (!match) throw new Error(`Not a valid duration: ${JSON.stringify(value)}. Use a form like 500ms, 30s, 5m, 1h or 2d.`);
  return Number(match[1]) * UNITS[match[2]!]!;
}
