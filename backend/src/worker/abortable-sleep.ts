import { setTimeout as delay } from 'node:timers/promises';

// Node stores timer delays in a signed 32-bit integer; anything longer (about
// 24.8 days) silently fires after 1 ms. Long waits are therefore taken in
// slices no longer than this.
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Resolves after `ms` milliseconds, however large (Infinity never resolves).
 * Rejects with an AbortError as soon as `signal` is aborted.
 */
export async function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  const deadline = performance.now() + ms;
  for (;;) {
    signal.throwIfAborted();
    const remaining = deadline - performance.now();
    if (remaining <= 0) return;
    await delay(Math.min(remaining, MAX_TIMER_MS), undefined, { signal });
  }
}
