import { BeforeApplicationShutdown, Inject, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { setTimeout as delay } from 'node:timers/promises';
import { APP_CONFIG, AppConfig } from '../config/app-config';
import { OrderProcessor, UnprocessableEventError } from './order-processor';
import { ClaimedEvent, claimKey, LeaseLostError, QueueRepository } from './queue.repository';
import { NextStep, RetryPolicy } from './retry-policy';

interface InFlightAttempt {
  claim: ClaimedEvent;
  /** Fires when the attempt must stop: its lease was lost, or the worker is stopping. */
  abort: AbortController;
  /** True once processing is over and the result is being written to the database. */
  recording: boolean;
  /** Settles when the attempt is completely finished. */
  done: Promise<void>;
}

type Outcome = { ok: true; orderId: string } | { ok: false; error: string; next: NextStep };

/**
 * Pauses between tries when the result of an attempt cannot be written (for
 * example during a database restart). The attempt keeps its lease meanwhile,
 * so a short outage does not force the work to be done again.
 */
const RECORD_RETRY_DELAYS_MS = [250, 1_000, 3_000];

/** How long to wait before polling again after the database could not be reached. */
const POLL_ERROR_BACKOFF_MS = 1_000;

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * One worker process. Three things run side by side:
 *
 *  - the poll loop: recover expired leases, then claim due events while there
 *    are free slots, and start processing each one;
 *  - the heartbeat timer: keep extending the lease of every event in flight,
 *    so a slow event stays ours for as long as this process is alive;
 *  - the attempts themselves: run the processor, then record the result.
 *
 * The worker keeps no state that matters. Everything it knows about an event
 * comes from the database row, so killing the process at any instant loses
 * nothing: the leases it held run out and another worker takes over.
 */
@Injectable()
export class WorkerService implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger: Logger;
  private readonly retryPolicy: RetryPolicy;
  private readonly inFlight = new Map<string, InFlightAttempt>();

  private running = false;
  private pollLoop: Promise<void> | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  /** The heartbeat currently in flight, so callers can wait for it. */
  private heartbeatInFlight: Promise<void> | null = null;
  private lastReapAt = Number.NEGATIVE_INFINITY;
  /** Set when a slot frees up, so the poll loop looks for work without waiting out its interval. */
  private wakeRequested = false;
  private wakePollLoop: (() => void) | null = null;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly queue: QueueRepository,
    private readonly processor: OrderProcessor,
  ) {
    this.logger = new Logger(`Worker:${config.workerId}`);
    this.retryPolicy = new RetryPolicy(config);
  }

  onApplicationBootstrap(): void {
    this.start();
  }

  /**
   * SIGTERM (docker compose stop / restart, a deploy). Runs before any
   * module's onApplicationShutdown, so the database pool is still open.
   */
  async beforeApplicationShutdown(signal?: string): Promise<void> {
    await this.stop(signal ?? 'shutdown');
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.heartbeatTimer = setInterval(() => void this.heartbeat(), this.config.heartbeatMs);
    this.pollLoop = this.runPollLoop();
    this.logger.log(
      `Started: concurrency=${this.config.workerConcurrency} claimBatch=${this.config.claimBatchSize} ` +
        `maxAttempts=${this.config.maxAttempts} lease=${this.config.leaseMs}ms heartbeat=${this.config.heartbeatMs}ms`,
    );
  }

  /**
   * Stops the worker cleanly: claims nothing more, interrupts every attempt
   * that is still processing, lets attempts that are already writing their
   * result finish that write, then hands the interrupted events straight back
   * to the queue. Another worker picks them up at once instead of waiting for
   * the lease to run out, and the hand-back does not count against the event's
   * retry budget.
   *
   * A crash (SIGKILL, power loss) skips all of this; then the leases expire
   * and the events are recovered by the other workers' sweeps.
   */
  async stop(reason = 'stop requested'): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.wake();
    await this.pollLoop;

    const claims = [...this.inFlight.values()];
    for (const attempt of claims) {
      if (!attempt.recording) attempt.abort.abort();
    }
    await Promise.allSettled(claims.map((attempt) => attempt.done));
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;

    // Fenced like every write: claims that were completed (or lost) meanwhile are not touched.
    try {
      const released = await this.queue.releaseClaims(
        claims.map((attempt) => attempt.claim),
        `Worker ${this.config.workerId} shut down (${reason}) and handed the event back`,
      );
      if (released.length > 0) this.logger.log(`Handed ${released.length} event(s) back to the queue: ${released.join(', ')}`);
    } catch (error) {
      this.logger.error(`Could not hand events back, their leases will expire instead: ${describe(error)}`);
    }
  }

  /** Number of events this worker is processing right now. */
  get activeCount(): number {
    return this.inFlight.size;
  }

  private async runPollLoop(): Promise<void> {
    while (this.running) {
      await this.reapIfDue();
      const reachedDatabase = await this.claimWork();
      await this.waitForWork(reachedDatabase ? this.config.pollIntervalMs : POLL_ERROR_BACKOFF_MS);
    }
  }

  /** Claims due events into the free slots. Returns false if the database could not be reached. */
  private async claimWork(): Promise<boolean> {
    const freeSlots = this.config.workerConcurrency - this.inFlight.size;
    if (freeSlots <= 0) return true;
    try {
      const claims = await this.queue.claim(
        this.config.workerId,
        Math.min(freeSlots, this.config.claimBatchSize),
        this.config.leaseMs,
      );
      for (const claim of claims) this.startAttempt(claim);
      return true;
    } catch (error) {
      // Typically the database is unreachable. Nothing was claimed, so
      // nothing is lost; keep the process alive and try again shortly.
      this.logger.error(`Polling failed, retrying: ${describe(error)}`);
      return false;
    }
  }

  /**
   * Sweeps for expired leases, at most once per reap interval. Failures are
   * logged and do not stop the worker from claiming work.
   */
  private async reapIfDue(): Promise<void> {
    const now = performance.now();
    if (now - this.lastReapAt < this.config.reapIntervalMs) return;
    this.lastReapAt = now;

    try {
      // Renew this worker's own leases first, every time, so the sweep below
      // does not take back an event this worker is still running. Whether they
      // look expired cannot be judged from here: after a long GC pause, CPU
      // starvation or the host going to sleep, the database clock may have
      // moved on while this process's monotonic clock stood still.
      //
      // `await this.heartbeat()` alone would not be enough: if the heartbeat
      // timer already has one in flight, it returns at once, and the sweep
      // would run beside it. So wait for that one, then renew what is left.
      if (this.inFlight.size > 0) {
        await this.heartbeatInFlight;
        await this.heartbeat();
      }

      const reaped = await this.queue.reapExpiredLeases();
      for (const lease of reaped) {
        this.logger.warn(
          `Recovered ${lease.eventId}: worker ${lease.workerId} stopped heartbeating during attempt ${lease.attempt}; back in the queue`,
        );
        // Possible only if this worker's heartbeats could not reach the database
        // in time. The event is no longer ours: stop running it now.
        const mine = this.inFlight.get(claimKey(lease));
        if (mine && !mine.recording) mine.abort.abort();
      }
    } catch (error) {
      this.logger.error(`Sweep for expired leases failed: ${describe(error)}`);
    }
  }

  private startAttempt(claim: ClaimedEvent): void {
    const key = claimKey(claim);
    const abort = new AbortController();
    const attempt: InFlightAttempt = { claim, abort, recording: false, done: Promise.resolve() };
    attempt.done = this.runAttempt(attempt)
      .catch((error) => this.logger.error(`Unexpected error in attempt ${claim.attempt} of ${claim.eventId}: ${describe(error)}`))
      .finally(() => {
        this.inFlight.delete(key);
        this.wake();
      });
    this.inFlight.set(key, attempt);
  }

  private async runAttempt(attempt: InFlightAttempt): Promise<void> {
    const { claim, abort } = attempt;
    const label = `${claim.eventId} attempt ${claim.attempt}`;

    let outcome: Outcome;
    try {
      const { orderId } = await this.processor.process(claim, abort.signal);
      outcome = { ok: true, orderId };
    } catch (error) {
      if (abort.signal.aborted) {
        // Lease lost or worker stopping. Whoever holds the event now is
        // responsible for it; this attempt must not write anything.
        this.logger.warn(`Abandoned ${label}`);
        return;
      }
      const next: NextStep =
        error instanceof UnprocessableEventError
          ? { kind: 'give_up' } // retrying cannot help
          : this.retryPolicy.afterFailure(claim.budgetUsed + 1);
      outcome = { ok: false, error: describe(error), next };
    }

    attempt.recording = true;
    await this.recordOutcome(claim, label, outcome);
  }

  /**
   * Writes the result of an attempt. A database error is retried a few times;
   * the attempt stays in flight meanwhile, so its lease keeps being extended.
   * Retrying is safe because every write is fenced on the attempt number.
   */
  private async recordOutcome(claim: ClaimedEvent, label: string, outcome: Outcome): Promise<void> {
    for (let retry = 0; ; retry++) {
      try {
        if (outcome.ok) {
          await this.queue.completeSuccess(claim, outcome.orderId);
          this.logger.log(`Succeeded: ${label}`);
        } else {
          await this.queue.completeFailure(claim, outcome.error, outcome.next);
          this.logger.warn(
            outcome.next.kind === 'retry'
              ? `Failed: ${label} (${outcome.error}); retry in ${outcome.next.delayMs}ms`
              : `Permanently failed: ${label} (${outcome.error})`,
          );
        }
        return;
      } catch (error) {
        if (error instanceof LeaseLostError) {
          await this.explainRefusedWrite(claim, label, outcome, retry > 0);
          return;
        }
        if (retry >= RECORD_RETRY_DELAYS_MS.length) {
          // Give up; nothing more is done. The lease runs out and the event is
          // recovered exactly as after a crash.
          this.logger.error(`Could not record result of ${label}, leaving it to lease expiry: ${describe(error)}`);
          return;
        }
        this.logger.warn(`Could not record result of ${label} (${describe(error)}); trying again`);
        await delay(RECORD_RETRY_DELAYS_MS[retry]);
      }
    }
  }

  /**
   * The fence refused the write. Normally that means the lease was taken over
   * and this result is discarded. But when an earlier try lost its answer (the
   * connection dropped after the commit), the refusal may be our own committed
   * write; the attempt record tells which.
   */
  private async explainRefusedWrite(claim: ClaimedEvent, label: string, outcome: Outcome, retried: boolean): Promise<void> {
    if (retried) {
      const recorded = await this.queue.attemptResult(claim).catch(() => null);
      if (recorded === (outcome.ok ? 'succeeded' : 'failed')) {
        this.logger.log(`Result of ${label} was already recorded by an earlier try`);
        return;
      }
    }
    // The fence did its job: this attempt outlived its lease, the event was
    // handed to someone else, and our result was rejected untouched.
    this.logger.warn(`Discarded result of ${label}: the lease had been taken over`);
  }

  /**
   * Extends the lease of everything in flight and abandons whatever was taken
   * away. Returns at once when a heartbeat is already in flight; wait for
   * {@link heartbeatInFlight} first if you need that one to have finished.
   */
  private heartbeat(): Promise<void> {
    if (this.heartbeatInFlight !== null || this.inFlight.size === 0) return Promise.resolve();
    const running = this.sendHeartbeat();
    this.heartbeatInFlight = running;
    return running;
  }

  private async sendHeartbeat(): Promise<void> {
    const snapshot = [...this.inFlight.entries()];
    try {
      const stillHeld = await this.queue.extendLeases(
        snapshot.map(([, attempt]) => attempt.claim),
        this.config.leaseMs,
      );
      for (const [key, attempt] of snapshot) {
        // An attempt that finished (or is writing its result) while the
        // heartbeat was in the air is not "lost"; its own write decides.
        if (stillHeld.has(key) || attempt.recording || !this.inFlight.has(key)) continue;
        this.logger.warn(`Lost the lease on ${attempt.claim.eventId} attempt ${attempt.claim.attempt}`);
        attempt.abort.abort();
      }
    } catch (error) {
      // Leases may now run out. That is safe: if another worker takes an event
      // over, the fence rejects whatever this worker later tries to write.
      this.logger.error(`Heartbeat failed: ${describe(error)}`);
    } finally {
      this.heartbeatInFlight = null;
    }
  }

  /** Waits about `ms` (jittered), or less if a slot frees up or the worker stops. */
  private waitForWork(ms: number): Promise<void> {
    if (this.wakeRequested || !this.running) {
      this.wakeRequested = false;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const finish = (): void => {
        clearTimeout(timer);
        this.wakePollLoop = null;
        this.wakeRequested = false;
        resolve();
      };
      // A little jitter keeps the workers from polling in lockstep.
      const timer = setTimeout(finish, ms * (0.75 + Math.random() * 0.5));
      this.wakePollLoop = finish;
    });
  }

  private wake(): void {
    this.wakeRequested = true;
    this.wakePollLoop?.();
  }
}
