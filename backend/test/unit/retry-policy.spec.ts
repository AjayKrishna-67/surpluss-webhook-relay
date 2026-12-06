import { loadConfig } from '../../src/config/app-config';
import { abortableSleep } from '../../src/worker/abortable-sleep';
import { retryDelayMs, RetryPolicy } from '../../src/worker/retry-policy';

const options = { maxAttempts: 5, backoffBaseMs: 1_000, backoffMaxMs: 60_000 };
const noJitter = () => 0.5; // 0.8 + 0.5 * 0.4 = exactly 1.0

describe('retryDelayMs', () => {
  it('doubles from the base on each further failure', () => {
    expect([1, 2, 3, 4, 5].map((failures) => retryDelayMs(failures, options, noJitter))).toEqual([
      1_000, 2_000, 4_000, 8_000, 16_000,
    ]);
  });

  it('is capped at the maximum, also for absurd failure counts', () => {
    expect(retryDelayMs(7, options, noJitter)).toBe(60_000);
    expect(retryDelayMs(5_000, options, noJitter)).toBe(60_000);
    expect(retryDelayMs(7, options, () => 0.999)).toBe(60_000);
  });

  it('spreads delays by at most 20% either way', () => {
    expect(retryDelayMs(3, options, () => 0)).toBe(3_200);
    expect(retryDelayMs(3, options, () => 0.999_999)).toBe(4_800);
  });
});

describe('RetryPolicy', () => {
  const policy = new RetryPolicy(options, noJitter);

  it('schedules a retry while the budget is not used up', () => {
    expect(policy.afterFailure(1)).toEqual({ kind: 'retry', delayMs: 1_000 });
    expect(policy.afterFailure(4)).toEqual({ kind: 'retry', delayMs: 8_000 });
  });

  it('gives up on the attempt that uses the last of the budget', () => {
    expect(policy.afterFailure(5)).toEqual({ kind: 'give_up' });
    expect(policy.afterFailure(6)).toEqual({ kind: 'give_up' });
  });

  it('gives up straight away when only one attempt is allowed', () => {
    expect(new RetryPolicy({ ...options, maxAttempts: 1 }).afterFailure(1)).toEqual({ kind: 'give_up' });
  });
});

describe('abortableSleep', () => {
  it('resolves after roughly the requested time', async () => {
    const startedAt = performance.now();
    await abortableSleep(60, new AbortController().signal);
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(55);
  });

  it('returns at once for zero', async () => {
    await expect(abortableSleep(0, new AbortController().signal)).resolves.toBeUndefined();
  });

  it('rejects as soon as it is aborted, even for an endless sleep', async () => {
    const abort = new AbortController();
    const sleeping = abortableSleep(Infinity, abort.signal);
    setTimeout(() => abort.abort(), 20);
    await expect(sleeping).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('loadConfig', () => {
  const base = { DATABASE_URL: 'postgres://localhost/test' };

  it('applies defaults', () => {
    expect(loadConfig(base)).toMatchObject({
      maxAttempts: 5,
      leaseMs: 15_000,
      heartbeatMs: 5_000,
      workerConcurrency: 5,
      claimBatchSize: 1,
    });
  });

  it('reads overrides from the environment', () => {
    const config = loadConfig({ ...base, MAX_ATTEMPTS: '3', WORKER_ID: 'worker-a' });
    expect(config.maxAttempts).toBe(3);
    // The worker id gets a fresh suffix on every start, so a restarted worker
    // is never mistaken for the process that died.
    expect(config.workerId).toMatch(/^worker-a#[0-9a-f]{4}$/);
  });

  it.each([
    [{ MAX_ATTEMPTS: '0' }, /MAX_ATTEMPTS/],
    [{ MAX_ATTEMPTS: 'many' }, /MAX_ATTEMPTS/],
    [{ WORKER_CONCURRENCY: '1.5' }, /WORKER_CONCURRENCY/],
    [{ LEASE_MS: '1000', HEARTBEAT_MS: '900' }, /HEARTBEAT_MS/],
  ])('refuses to start with %j', (env, message) => {
    expect(() => loadConfig({ ...base, ...env })).toThrow(message);
  });

  it('requires DATABASE_URL', () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
  });
});
