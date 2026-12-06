export interface RetryOptions {
  /** Failed attempts allowed per retry budget, the first attempt included. */
  maxAttempts: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
}

/** What happens to an event after one of its attempts did not succeed. */
export type NextStep =
  | { kind: 'retry'; delayMs: number }
  /** The retry budget is spent: the event becomes permanently failed. */
  | { kind: 'give_up' };

/**
 * Exponential backoff: base, 2x, 4x, ... capped at the maximum, then spread
 * by +/-20% so events that failed together do not all come back at the same
 * instant and fail together again.
 *
 * `failures` is the number of failed attempts in the current budget (>= 1).
 */
export function retryDelayMs(
  failures: number,
  options: Pick<RetryOptions, 'backoffBaseMs' | 'backoffMaxMs'>,
  random: () => number = Math.random,
): number {
  // Clamp the exponent: 2 ** 1000 is Infinity, and the cap applies long before 2 ** 30 anyway.
  const doublings = Math.min(Math.max(failures, 1) - 1, 30);
  const exponential = Math.min(options.backoffMaxMs, options.backoffBaseMs * 2 ** doublings);
  const jitter = 0.8 + random() * 0.4;
  return Math.min(options.backoffMaxMs, Math.round(exponential * jitter));
}

export class RetryPolicy {
  constructor(
    private readonly options: RetryOptions,
    private readonly random: () => number = Math.random,
  ) {}

  /**
   * Decides what follows a failed attempt. `failures` counts the failed
   * attempts in the current budget, including the one that just failed, so
   * with maxAttempts = 5 the fifth failure is the one that gives up.
   */
  afterFailure(failures: number): NextStep {
    if (failures >= this.options.maxAttempts) return { kind: 'give_up' };
    return { kind: 'retry', delayMs: retryDelayMs(failures, this.options, this.random) };
  }
}
