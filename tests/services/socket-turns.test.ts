import { describe, expect, test } from 'bun:test';

import { STALE_TURN_MS } from '../../src/constants/keepalive.ts';
import { createBackOff, SocketTurns } from '../../src/services/socket-turns.ts';

type Rec = Record<string, unknown>;

const BP = { mode: 'explicit', ttl: '12h' };
const user = (text: string, extra: Rec = {}): Rec => ({
  content: [{ text, type: 'input_text', ...extra }],
  role: 'user',
  type: 'message',
});
const full = (input: unknown[]): Rec => ({ input, model: 'gpt-6-luna', type: 'response.create' });
const continuation = (previous: string, input: unknown[]): Rec => ({
  ...full(input),
  previous_response_id: previous,
});

/** A session whose record holds a completed full turn: 4 input items, 2 output items, `resp_1`. */
function completedTurn(turns = new SocketTurns()): SocketTurns {
  turns.sent('ses_a', full([user('a'), user('b'), user('c'), user('d')]), true);
  turns.itemDone('ses_a');
  turns.itemDone('ses_a');
  turns.completed('ses_a', 'resp_1');
  return turns;
}

describe('SocketTurns.sent', () => {
  test("returns a full frame's input", () => {
    const turns = new SocketTurns();
    expect(turns.sent('ses_a', full([user('a'), user('b')]), false)).toEqual([
      user('a'),
      user('b'),
    ]);
  });

  test('extends a continuation of the last response with one hole per output item', () => {
    const turns = completedTurn();
    const items = turns.sent('ses_a', continuation('resp_1', [user('e')]), true);
    expect(items).toHaveLength(7);
    expect(items?.[3]).toEqual(user('d'));
    expect(items?.[4]).toBeUndefined();
    expect(items?.[5]).toBeUndefined();
    expect(items?.[6]).toEqual(user('e'));
  });

  test('chains continuations', () => {
    const turns = completedTurn();
    turns.sent('ses_a', continuation('resp_1', [user('e')]), true);
    turns.itemDone('ses_a');
    turns.completed('ses_a', 'resp_2');
    expect(turns.sent('ses_a', continuation('resp_2', [user('f')]), true)).toHaveLength(9);
  });

  test('returns undefined for a continuation of an unknown response and keeps the record', () => {
    const turns = completedTurn();
    expect(turns.sent('ses_a', continuation('resp_x', [user('e')]), true)).toBeUndefined();
    turns.itemDone('ses_a');
    turns.completed('ses_a', 'resp_y');
    expect(turns.sent('ses_a', continuation('resp_y', [user('f')]), true)).toBeUndefined();
    expect(turns.sent('ses_a', continuation('resp_1', [user('f')]), true)).toHaveLength(7);
  });

  test('returns undefined for a continuation with no record', () => {
    expect(new SocketTurns().sent('ses_a', continuation('resp_1', [user('a')]), true)).toBe(
      undefined
    );
  });

  test('returns undefined when input is not an array', () => {
    expect(new SocketTurns().sent('ses_a', { input: 'hi' }, false)).toBeUndefined();
  });

  test('a full frame starts a new record', () => {
    const turns = completedTurn();
    turns.sent('ses_a', full([user('x')]), true);
    turns.completed('ses_a', 'resp_2');
    expect(turns.sent('ses_a', continuation('resp_2', [user('y')]), true)).toEqual([
      user('x'),
      user('y'),
    ]);
  });

  test('keeps only the latest breakpoint in what it returns', () => {
    const turns = new SocketTurns();
    turns.sent('ses_a', full([user('a', { prompt_cache_breakpoint: BP })]), true);
    turns.completed('ses_a', 'resp_1');
    const items = turns.sent(
      'ses_a',
      continuation('resp_1', [user('b', { prompt_cache_breakpoint: BP })]),
      true
    );
    expect(items).toEqual([user('a'), user('b', { prompt_cache_breakpoint: BP })]);
  });

  test('stores a copy, so later changes to the frame do not reach the record', () => {
    const turns = new SocketTurns();
    const input = [user('a')];
    turns.sent('ses_a', full(input), false);
    input.push(user('b'));
    input[0].role = 'changed';
    turns.completed('ses_a', 'resp_1');
    expect(turns.sent('ses_a', continuation('resp_1', []), false)).toEqual([user('a')]);
  });

  test('keeps sessions apart', () => {
    const turns = completedTurn();
    expect(turns.sent('ses_b', continuation('resp_1', [user('e')]), true)).toBeUndefined();
  });

  test('a turn not kept leaves no record, only its in-flight flags', () => {
    const turns = new SocketTurns();
    expect(turns.sent('ses_a', full([user('a')]), true, false)).toBeUndefined();
    expect(turns.rewrote('ses_a')).toBe(true);
    turns.itemDone('ses_a');
    turns.completed('ses_a', 'resp_1');
    expect(turns.sent('ses_a', continuation('resp_1', [user('b')]), true, false)).toBeUndefined();
    turns.completed('ses_a', 'resp_2');
    expect(turns.sent('ses_a', continuation('resp_2', [user('c')]), true)).toBeUndefined();
  });

  test('a turn not kept forgets the record it would have extended', () => {
    const turns = completedTurn();
    turns.sent('ses_a', continuation('resp_1', [user('e')]), true, false);
    expect(turns.sent('ses_a', continuation('resp_1', [user('e')]), true)).toBeUndefined();
  });

  test('a compaction trigger turn does not extend the record', () => {
    const turns = completedTurn();
    const trigger = { type: 'compaction_trigger' };
    expect(turns.sent('ses_a', continuation('resp_1', [user('e'), trigger]), true)).toBe(undefined);
    turns.itemDone('ses_a');
    turns.completed('ses_a', 'resp_2');
    expect(turns.sent('ses_a', continuation('resp_2', [user('f')]), true)).toBeUndefined();
  });

  test('sweeps turns in flight for longer than an hour in any session', () => {
    let now = 0;
    const turns = new SocketTurns({ now: () => now });
    turns.sent('ses_a', full([user('a')]), true);
    now = STALE_TURN_MS;
    turns.sent('ses_b', full([user('b')]), true);
    expect(turns.rewrote('ses_a')).toBe(true);

    now += 1;
    turns.sent('ses_c', full([user('c')]), true);
    expect(turns.rewrote('ses_a')).toBe(false);
    expect(turns.rewrote('ses_b')).toBe(true);
  });
});

describe('SocketTurns.completed', () => {
  test("holes follow the response's output count when given", () => {
    const turns = new SocketTurns();
    turns.sent('ses_a', full([user('a')]), true);
    turns.itemDone('ses_a');
    turns.completed('ses_a', 'resp_1', 3);
    const items = turns.sent('ses_a', continuation('resp_1', [user('b')]), true);
    expect(items).toEqual([user('a'), undefined, undefined, undefined, user('b')]);
  });
});

describe('SocketTurns.failed', () => {
  test('clears the in-flight turn without extending the record', () => {
    const turns = completedTurn();
    turns.sent('ses_a', continuation('resp_1', [user('e')]), true);
    turns.itemDone('ses_a');
    expect(turns.failed('ses_a')).toBe(true);
    expect(turns.rewrote('ses_a')).toBe(false);
    turns.completed('ses_a', 'resp_2');
    expect(turns.sent('ses_a', continuation('resp_2', [user('f')]), true)).toBeUndefined();
    expect(turns.sent('ses_a', continuation('resp_1', [user('f')]), true)).toHaveLength(7);
  });

  test('returns whether the cleared turn was rewritten', () => {
    const turns = new SocketTurns();
    expect(turns.failed('ses_a')).toBe(false);
    turns.sent('ses_a', full([user('a')]), false);
    expect(turns.failed('ses_a')).toBe(false);
    turns.sent('ses_a', full([user('a')]), true);
    expect(turns.failed('ses_a')).toBe(true);
    expect(turns.failed('ses_a')).toBe(false);
  });
});

describe('SocketTurns.rewrote', () => {
  test('reports whether the in-flight turn was rewritten', () => {
    const turns = new SocketTurns();
    expect(turns.rewrote('ses_a')).toBe(false);
    turns.sent('ses_a', full([user('a')]), true);
    expect(turns.rewrote('ses_a')).toBe(true);
    turns.completed('ses_a', 'resp_1');
    expect(turns.rewrote('ses_a')).toBe(false);
    turns.sent('ses_a', full([user('a')]), false);
    expect(turns.rewrote('ses_a')).toBe(false);
  });

  test('is tracked for a turn that does not extend the record', () => {
    const turns = new SocketTurns();
    turns.sent('ses_a', continuation('resp_x', [user('a')]), true);
    expect(turns.rewrote('ses_a')).toBe(true);
  });
});

describe('SocketTurns handshake mode', () => {
  test('takeHandshakeMode returns the mode once, then undefined', () => {
    const turns = new SocketTurns();
    turns.handshake('ses_a', '1h');
    expect(turns.takeHandshakeMode('ses_a')).toBe('1h');
    expect(turns.takeHandshakeMode('ses_a')).toBeUndefined();
  });

  test('a handshake with no mode clears the previous one', () => {
    const turns = new SocketTurns();
    turns.handshake('ses_a', 'hybrid');
    turns.handshake('ses_a', undefined);
    expect(turns.takeHandshakeMode('ses_a')).toBeUndefined();
  });
});

describe('SocketTurns back-off', () => {
  test('starts off and stays on once set', () => {
    const turns = new SocketTurns();
    expect(turns.backedOff).toBe(false);
    turns.backOff();
    expect(turns.backedOff).toBe(true);
    turns.clear();
    expect(turns.backedOff).toBe(true);
  });

  test('is shared by every instance given the same flag, and outlives them', () => {
    const backOff = createBackOff();
    const first = new SocketTurns({ backOff });
    first.backOff();
    first.clear();
    expect(new SocketTurns({ backOff }).backedOff).toBe(true);
    expect(new SocketTurns().backedOff).toBe(false);
  });
});

describe('SocketTurns.drop and clear', () => {
  test("drop forgets one session's record", () => {
    const turns = completedTurn();
    turns.sent('ses_b', full([user('a')]), true);
    turns.drop('ses_a');
    expect(turns.sent('ses_a', continuation('resp_1', [user('e')]), true)).toBeUndefined();
    expect(turns.rewrote('ses_b')).toBe(true);
  });

  test('drop keeps the turn in flight and the pending handshake mode', () => {
    const turns = new SocketTurns();
    turns.handshake('ses_a', '1h');
    turns.sent('ses_a', full([user('a')]), true);
    turns.drop('ses_a');
    expect(turns.rewrote('ses_a')).toBe(true);
    expect(turns.takeHandshakeMode('ses_a')).toBe('1h');
    turns.completed('ses_a', 'resp_1');
    expect(turns.sent('ses_a', continuation('resp_1', [user('b')]), true)).toHaveLength(2);
  });

  test('drop forgets turns in flight for longer than an hour in any session, keeping newer ones', () => {
    let now = 0;
    const turns = new SocketTurns({ now: () => now });
    turns.sent('ses_a', full([user('a')]), true);
    now = STALE_TURN_MS;
    turns.sent('ses_b', full([user('b')]), true);
    turns.drop('ses_c');
    expect(turns.rewrote('ses_a')).toBe(true);

    now += 1;
    turns.sent('ses_c', full([user('c')]), true);
    turns.drop('ses_c');
    expect(turns.rewrote('ses_a')).toBe(false);
    expect(turns.rewrote('ses_b')).toBe(true);
    expect(turns.rewrote('ses_c')).toBe(true);
  });

  test('clear forgets every session', () => {
    const turns = completedTurn();
    turns.sent('ses_b', full([user('a')]), true);
    turns.handshake('ses_c', '1h');
    turns.clear();
    expect(turns.rewrote('ses_b')).toBe(false);
    expect(turns.takeHandshakeMode('ses_c')).toBeUndefined();
    expect(turns.sent('ses_a', continuation('resp_1', [user('e')]), true)).toBeUndefined();
  });
});
