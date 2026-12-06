import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';

/** Injection token for the validated {@link AppConfig}. */
export const APP_CONFIG = Symbol('APP_CONFIG');

export interface AppConfig {
  /** Port the HTTP API listens on. */
  port: number;
  databaseUrl: string;
  /** Maximum connections in this process's pool. */
  dbPoolMax: number;

  /**
   * Name recorded on every attempt this worker makes: WORKER_ID (or the
   * container hostname) plus a random suffix per process start, e.g.
   * "worker-a#3f9c". The suffix tells a restarted worker apart from the
   * process that died, so the attempt history shows who really did what.
   */
  workerId: string;
  /** How many events one worker process handles at the same time. */
  workerConcurrency: number;
  /**
   * How many events a worker claims per poll. Kept at 1 by default so that a
   * handful of events arriving together is shared between the workers instead
   * of all going to whichever one polls first. A finished attempt triggers the
   * next poll at once, so this does not throttle a busy queue.
   */
  claimBatchSize: number;
  /** Failed attempts allowed per retry budget, the first attempt included. */
  maxAttempts: number;
  /** How long a claim stays valid without a heartbeat. */
  leaseMs: number;
  /** How often a worker extends the leases of the events it is processing. */
  heartbeatMs: number;
  /** How long an idle worker waits before looking for work again. */
  pollIntervalMs: number;
  /** Minimum gap between two sweeps for expired leases by the same worker. */
  reapIntervalMs: number;
  /** Delay before the first retry; doubles on each further failure. */
  backoffBaseMs: number;
  /** Upper bound for the retry delay. */
  backoffMaxMs: number;
}

type Env = Record<string, string | undefined>;

function positiveInt(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`);
  }
  return value;
}

/**
 * Reads configuration from the environment once at startup and fails fast on
 * anything invalid, so a typo cannot surface later as odd runtime behaviour.
 */
export function loadConfig(env: Env = process.env): AppConfig {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is required');

  const config: AppConfig = {
    port: positiveInt(env, 'PORT', 4000),
    databaseUrl,
    dbPoolMax: positiveInt(env, 'DB_POOL_MAX', 10),
    workerId: `${env.WORKER_ID?.trim() || hostname()}#${randomBytes(2).toString('hex')}`,
    workerConcurrency: positiveInt(env, 'WORKER_CONCURRENCY', 5),
    claimBatchSize: positiveInt(env, 'CLAIM_BATCH_SIZE', 1),
    maxAttempts: positiveInt(env, 'MAX_ATTEMPTS', 5),
    leaseMs: positiveInt(env, 'LEASE_MS', 15_000),
    heartbeatMs: positiveInt(env, 'HEARTBEAT_MS', 5_000),
    pollIntervalMs: positiveInt(env, 'POLL_INTERVAL_MS', 250),
    reapIntervalMs: positiveInt(env, 'REAP_INTERVAL_MS', 1_000),
    backoffBaseMs: positiveInt(env, 'BACKOFF_BASE_MS', 1_000),
    backoffMaxMs: positiveInt(env, 'BACKOFF_MAX_MS', 60_000),
  };

  // A lease must survive at least one missed heartbeat, otherwise a single
  // slow round trip would hand a healthy worker's event to someone else.
  if (config.heartbeatMs * 2 > config.leaseMs) {
    throw new Error(
      `HEARTBEAT_MS (${config.heartbeatMs}) must be at most half of LEASE_MS (${config.leaseMs})`,
    );
  }
  if (config.backoffBaseMs > config.backoffMaxMs) {
    throw new Error('BACKOFF_BASE_MS must not exceed BACKOFF_MAX_MS');
  }
  return config;
}
