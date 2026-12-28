import type { Context } from './context.ts';
import { queryTasks } from './handlers/data-kiosk.ts';
import { pickupTasks } from './handlers/easy-ship.ts';
import { jobTasks, skipOldRuns } from './handlers/jobs.ts';

/** Something that happens by itself at a certain time. */
export interface Task {
  due: number;
  run: () => void;
}

/**
 * Does everything that has come due since the last request, in the order it would
 * have happened. One task can lead to another: a scheduled report starts, then finishes.
 */
export function catchUp(base: Pick<Context, 'store' | 'clock'>, processingMs: number): void {
  const now = base.clock.now();
  skipOldRuns(base);
  for (;;) {
    const ready = [...jobTasks(base, processingMs), ...queryTasks(base), ...pickupTasks(base)].filter((task) => task.due <= now);
    if (ready.length === 0) return;
    ready.reduce((first, task) => (task.due < first.due ? task : first)).run();
  }
}
