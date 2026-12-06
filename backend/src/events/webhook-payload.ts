const MAX_ID_LENGTH = 255;

export interface AcceptedWebhook {
  eventId: string;
  type: string;
  /** The whole request body, including fields this service does not use. Stored as is. */
  payload: Record<string, unknown>;
}

export type WebhookValidation =
  | { ok: true; webhook: AcceptedWebhook }
  /** `eventId` is set when the id itself was usable even though the rest was not. */
  | { ok: false; eventId: string | null; errors: string[] };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A usable identifier: non-blank, bounded, and storable as PostgreSQL text (no NUL byte). */
function isIdentifier(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= MAX_ID_LENGTH &&
    !value.includes('\u0000')
  );
}

/**
 * The order id the business action records. Senders differ on whether ids are
 * strings or numbers, so a finite number is accepted and stored as text.
 */
export function readOrderId(payload: unknown): string | null {
  if (!isPlainObject(payload) || !isPlainObject(payload.data)) return null;
  const orderId = payload.data.orderId;
  if (typeof orderId === 'number' && Number.isFinite(orderId)) return String(orderId);
  return isIdentifier(orderId) ? orderId : null;
}

/** The raw `data.simulate` value of a stored payload (undefined when absent). */
export function readSimulate(payload: unknown): unknown {
  return isPlainObject(payload) && isPlainObject(payload.data) ? payload.data.simulate : undefined;
}

/**
 * Checks that a request body identifies an event and the order it is about.
 * Pure, so the rules are unit-tested without HTTP or a database.
 *
 * `data.simulate` is deliberately NOT checked here. It is an instruction for
 * the worker, and an event carrying a value the worker does not understand is
 * still an event: it is stored, acknowledged, and then fails visibly on its
 * first attempt with the reason in its history, instead of being refused at
 * the door and leaving no trace.
 */
export function validateWebhook(body: unknown): WebhookValidation {
  if (!isPlainObject(body)) {
    return { ok: false, eventId: null, errors: ['body must be a JSON object'] };
  }

  const errors: string[] = [];
  const eventId = isIdentifier(body.eventId) ? body.eventId : null;
  if (eventId === null) errors.push(`eventId must be a non-empty string of at most ${MAX_ID_LENGTH} characters`);
  if (!isIdentifier(body.type)) errors.push(`type must be a non-empty string of at most ${MAX_ID_LENGTH} characters`);

  if (!isPlainObject(body.data)) {
    errors.push('data must be an object');
  } else if (readOrderId(body) === null) {
    errors.push('data.orderId must be a non-empty string or a number');
  }

  if (errors.length > 0 || eventId === null) return { ok: false, eventId, errors };
  return { ok: true, webhook: { eventId, type: body.type as string, payload: body } };
}
