import { readOrderId, validateWebhook } from '../../src/events/webhook-payload';

const valid = {
  eventId: 'evt_123',
  type: 'order.created',
  data: { orderId: 'ORD-1001', customerId: 'CUS-42', simulate: 'fail_then_succeed:2' },
};

describe('validateWebhook', () => {
  it('accepts the example from the brief and keeps the body untouched', () => {
    const result = validateWebhook(valid);
    expect(result).toEqual({ ok: true, webhook: { eventId: 'evt_123', type: 'order.created', payload: valid } });
  });

  it('accepts an event with no simulate field', () => {
    expect(validateWebhook({ ...valid, data: { orderId: 'ORD-1' } }).ok).toBe(true);
  });

  it('accepts a numeric orderId', () => {
    expect(validateWebhook({ ...valid, data: { orderId: 42 } }).ok).toBe(true);
  });

  it.each([
    ['a string', 'hello'],
    ['null', null],
    ['an array', []],
  ])('rejects a body that is %s', (_name, body) => {
    expect(validateWebhook(body)).toMatchObject({ ok: false, eventId: null });
  });

  it('reports every problem at once', () => {
    const result = validateWebhook({ eventId: '', data: { simulate: 'explode' } });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors).toHaveLength(3); // eventId, type, orderId
  });

  it('leaves data.simulate to the worker, whatever its value', () => {
    // An event the worker cannot run is still stored and then fails visibly;
    // refusing it here would leave no trace of it at all.
    for (const simulate of ['explode', 'slow:-1', 'fail_then_succeed', 42, {}, '']) {
      expect(validateWebhook({ ...valid, data: { orderId: 'ORD-1', simulate } }).ok).toBe(true);
    }
  });

  it('rejects identifiers that are too long or contain a NUL byte', () => {
    expect(validateWebhook({ ...valid, eventId: 'x'.repeat(256) }).ok).toBe(false);
    expect(validateWebhook({ ...valid, eventId: 'evt\u0000' }).ok).toBe(false);
    expect(validateWebhook({ ...valid, data: { orderId: 'x'.repeat(256) } }).ok).toBe(false);
  });

  it('rejects an orderId that is neither a string nor a finite number', () => {
    for (const orderId of ['', '   ', null, {}, true, Number.NaN]) {
      expect(validateWebhook({ ...valid, data: { orderId } }).ok).toBe(false);
    }
  });

  it('still reports the eventId when only the rest of the body is bad', () => {
    // The service uses this to recognise a malformed re-delivery of a known event.
    expect(validateWebhook({ eventId: 'evt_123', data: 'garbage' })).toMatchObject({ ok: false, eventId: 'evt_123' });
  });
});

describe('readOrderId', () => {
  it('returns the order id as text', () => {
    expect(readOrderId({ data: { orderId: 'ORD-9' } })).toBe('ORD-9');
    expect(readOrderId({ data: { orderId: 9 } })).toBe('9');
  });

  it('returns null when there is none', () => {
    expect(readOrderId({})).toBeNull();
    expect(readOrderId({ data: null })).toBeNull();
    expect(readOrderId(null)).toBeNull();
  });
});
