import { failsOnAttempt, parseSimulate } from '../../src/events/simulate';

describe('parseSimulate', () => {
  it('treats an absent value as ok', () => {
    expect(parseSimulate(undefined)).toEqual({ kind: 'ok' });
    expect(parseSimulate(null)).toEqual({ kind: 'ok' });
  });

  it.each([
    ['ok', { kind: 'ok' }],
    ['always_fail', { kind: 'always_fail' }],
    ['fail_then_succeed:2', { kind: 'fail_then_succeed', failures: 2 }],
    ['fail_then_succeed:0', { kind: 'fail_then_succeed', failures: 0 }],
    ['fail_then_succeed:1000000', { kind: 'fail_then_succeed', failures: 1_000_000 }],
    ['slow:30', { kind: 'slow', seconds: 30 }],
    ['slow:0', { kind: 'slow', seconds: 0 }],
    ['slow:0.25', { kind: 'slow', seconds: 0.25 }],
    ['  slow:3  ', { kind: 'slow', seconds: 3 }],
  ])('parses %j', (input, expected) => {
    expect(parseSimulate(input)).toEqual(expected);
  });

  it.each([
    'explode',
    '',
    'OK',
    'slow',
    'slow:',
    'slow:-1',
    'slow:abc',
    'slow:1e3',
    'fail_then_succeed',
    'fail_then_succeed:-1',
    'fail_then_succeed:1.5',
    'fail_then_succeed:two',
    'always_fail:3',
  ])('rejects %j', (input) => {
    expect(parseSimulate(input)).toBeNull();
  });

  it('rejects values that are not strings', () => {
    expect(parseSimulate(5)).toBeNull();
    expect(parseSimulate({ kind: 'ok' })).toBeNull();
    expect(parseSimulate(true)).toBeNull();
  });

  it('keeps an absurdly large count meaningful instead of overflowing', () => {
    const simulation = parseSimulate(`fail_then_succeed:${'9'.repeat(400)}`);
    expect(simulation).toEqual({ kind: 'fail_then_succeed', failures: Infinity });
    expect(failsOnAttempt(simulation!, 1_000_000)).toBe(true);
  });
});

describe('failsOnAttempt', () => {
  it('fails exactly the first N attempts of fail_then_succeed:N', () => {
    const simulation = parseSimulate('fail_then_succeed:2')!;
    expect([1, 2, 3, 4].map((attempt) => failsOnAttempt(simulation, attempt))).toEqual([true, true, false, false]);
  });

  it('never fails fail_then_succeed:0', () => {
    expect(failsOnAttempt(parseSimulate('fail_then_succeed:0')!, 1)).toBe(false);
  });

  it('always fails always_fail and never fails ok or slow', () => {
    expect(failsOnAttempt(parseSimulate('always_fail')!, 1)).toBe(true);
    expect(failsOnAttempt(parseSimulate('always_fail')!, 99)).toBe(true);
    expect(failsOnAttempt(parseSimulate('ok')!, 1)).toBe(false);
    expect(failsOnAttempt(parseSimulate('slow:5')!, 1)).toBe(false);
  });
});
