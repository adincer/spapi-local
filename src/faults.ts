import { parseDuration } from './clock.ts';
import type { Operation } from './spec.ts';

export const FAULT_TYPES = ['throttle', 'expired-token', 'server-error', 'unavailable', 'latency', 'disconnect'] as const;
export type FaultType = (typeof FAULT_TYPES)[number];

export interface Fault {
  type: FaultType;
  /** An operationId, an operation key such as `orders_2026-01-01.getOrder`, or `*`. */
  operation: string;
  /** Requests to fail before the fault removes itself. Unlimited when absent. */
  times?: number;
  /** Matching requests to let through first. */
  after?: number;
  /** For `latency`: how long to hold the response. */
  delayMs?: number;
}

export function parseFault(input: any): Fault {
  if (input === null || typeof input !== 'object') throw new Error('A fault must be a JSON object.');
  if (!FAULT_TYPES.includes(input.type)) throw new Error(`"type" must be one of ${FAULT_TYPES.join(', ')}.`);
  const count = (name: string, minimum: number) => {
    const value = input[name];
    if (value === undefined) return undefined;
    if (!Number.isInteger(value) || value < minimum) throw new Error(`"${name}" must be a whole number of at least ${minimum}.`);
    return value as number;
  };
  if (input.operation !== undefined && typeof input.operation !== 'string') throw new Error('"operation" must be text.');
  return {
    type: input.type,
    operation: input.operation ?? '*',
    times: count('times', 1),
    after: count('after', 0),
    delayMs: input.type === 'latency' ? parseDuration(input.delay ?? '1s') : undefined,
  };
}

export class Faults {
  private active: Fault[] = [];

  add(fault: Fault): void {
    this.active.push({ ...fault });
  }

  list(): Fault[] {
    return this.active.map((fault) => ({ ...fault }));
  }

  clear(): void {
    this.active = [];
  }

  /** The first fault that applies to this request, counting it down. */
  next(operation: Operation): Fault | undefined {
    for (const fault of this.active) {
      if (![operation.id, operation.key, '*'].includes(fault.operation)) continue;
      if (fault.after) {
        fault.after--;
        continue;
      }
      if (fault.times !== undefined && --fault.times === 0) this.active = this.active.filter((f) => f !== fault);
      return fault;
    }
    return undefined;
  }
}
