/**
 * The failure-simulation contract carried in `data.simulate`.
 *
 * Only the worker interprets it. The API stores the value as received, so a
 * value outside the contract becomes a visibly failed event, not a lost one.
 */
export type Simulation =
  | { kind: 'ok' }
  | { kind: 'always_fail' }
  /** Fail attempts 1..failures (by lifetime attempt number), succeed afterwards. */
  | { kind: 'fail_then_succeed'; failures: number }
  /** Take `seconds` seconds, then succeed. */
  | { kind: 'slow'; seconds: number };

export const SIMULATE_SYNTAX = 'ok | always_fail | fail_then_succeed:<whole number> | slow:<seconds>';

/**
 * Returns the parsed simulation, or null when the value is not part of the
 * contract. An absent value means "ok".
 *
 * N may be arbitrarily large. A count or duration beyond what a double can
 * represent becomes Infinity, which still behaves correctly: "fail the first
 * Infinity attempts" never succeeds and "sleep Infinity seconds" never ends.
 */
export function parseSimulate(value: unknown): Simulation | null {
  if (value === undefined || value === null) return { kind: 'ok' };
  if (typeof value !== 'string') return null;
  const text = value.trim();

  if (text === 'ok') return { kind: 'ok' };
  if (text === 'always_fail') return { kind: 'always_fail' };

  const failThenSucceed = /^fail_then_succeed:(\d+)$/.exec(text);
  if (failThenSucceed) return { kind: 'fail_then_succeed', failures: Number(failThenSucceed[1]) };

  // Whole or decimal seconds, so "slow:0.5" and "slow:90" are both valid.
  const slow = /^slow:(\d+(?:\.\d+)?)$/.exec(text);
  if (slow) return { kind: 'slow', seconds: Number(slow[1]) };

  return null;
}

/** Whether the given attempt (1-based, counted over the event's whole life) must fail. */
export function failsOnAttempt(simulation: Simulation, attemptNumber: number): boolean {
  switch (simulation.kind) {
    case 'always_fail':
      return true;
    case 'fail_then_succeed':
      return attemptNumber <= simulation.failures;
    default:
      return false;
  }
}
