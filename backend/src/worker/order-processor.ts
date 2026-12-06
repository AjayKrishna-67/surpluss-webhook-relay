import { Injectable } from '@nestjs/common';
import { failsOnAttempt, parseSimulate, SIMULATE_SYNTAX } from '../events/simulate';
import { readOrderId, readSimulate } from '../events/webhook-payload';
import { abortableSleep } from './abortable-sleep';
import { ClaimedEvent } from './queue.repository';

/**
 * A failure that no retry can fix, because the event itself cannot be
 * processed. The worker marks the event failed at once instead of spending
 * the rest of the retry budget on it.
 */
export class UnprocessableEventError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnprocessableEventError';
  }
}

/**
 * The slow, unreliable part of handling an event: the stand-in for calling a
 * downstream service. It is driven entirely by `data.simulate`.
 *
 * It deliberately holds no database connection or lock while it runs, because
 * it can take arbitrarily long. It resolves with the order to record, and the
 * worker then writes that row and marks the event complete in one statement.
 */
@Injectable()
export class OrderProcessor {
  /**
   * @throws UnprocessableEventError if the event can never be processed
   *   (no usable orderId, or a simulate value outside the contract).
   * @throws Error for a failed attempt that is worth retrying; the message
   *   ends up in the attempt history.
   * @throws AbortError if `signal` fires (the lease was lost or the worker is stopping).
   */
  async process(claim: ClaimedEvent, signal: AbortSignal): Promise<{ orderId: string }> {
    // The API checks orderId before storing an event, so this only fires for a
    // row that was written some other way.
    const orderId = readOrderId(claim.payload);
    if (orderId === null) throw new UnprocessableEventError('Event has no usable data.orderId');

    // The API stores whatever simulate value it is given, so an event is never
    // lost over a value this worker does not understand. It fails here instead,
    // visibly, with the reason in its history.
    const rawSimulate = readSimulate(claim.payload);
    const simulation = parseSimulate(rawSimulate);
    if (simulation === null) {
      throw new UnprocessableEventError(
        `Unsupported data.simulate value ${JSON.stringify(rawSimulate)}; expected ${SIMULATE_SYNTAX}`,
      );
    }

    if (simulation.kind === 'slow') {
      await abortableSleep(simulation.seconds * 1000, signal);
    }
    if (failsOnAttempt(simulation, claim.attempt)) {
      throw new Error(`Simulated failure on attempt ${claim.attempt} (simulate=${String(rawSimulate)})`);
    }
    return { orderId };
  }
}
