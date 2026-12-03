import { describe, expect, test } from 'bun:test';

import { createWsHandshakeHook, type WsHandshakeEvent } from '../../src/middleware/ws-handshake.ts';
import { SocketTurns } from '../../src/services/socket-turns.ts';
import { useDebugTrace } from '../helpers/debug-log.ts';

const URL = 'wss://api.openai.com/v1/responses';

function event(headers: Record<string, string>): WsHandshakeEvent {
  return {
    headers,
    kind: 'primary',
    model: { id: 'gpt-5.6', providerID: 'openai' },
    sessionID: 'ses_1',
    url: URL,
  };
}

describe('createWsHandshakeHook', () => {
  test('removes x-cache-ttl and keeps the other headers', async () => {
    const evt = event({ 'authorization': 'Bearer k', 'x-cache-ttl': '1h' });

    await createWsHandshakeHook({ turns: new SocketTurns() })(evt);

    expect(evt.headers).toEqual({ authorization: 'Bearer k' });
    expect(evt.url).toBe(URL);
  });

  test('removes the header in any letter case', async () => {
    const evt = event({ 'X-Cache-TTL': '1h', 'x-cache-ttl': 'hybrid', 'a': 'b' });

    await createWsHandshakeHook({ turns: new SocketTurns() })(evt);

    expect(evt.headers).toEqual({ a: 'b' });
  });

  test('removes an empty value', async () => {
    const evt = event({ 'x-cache-ttl': '' });

    await createWsHandshakeHook({ turns: new SocketTurns() })(evt);

    expect(evt.headers).toEqual({});
  });

  test('keeps lookalike headers', async () => {
    const evt = event({ 'x-cache': '2', 'x-cache-ttl-extra': '1' });

    await createWsHandshakeHook({ turns: new SocketTurns() })(evt);

    expect(evt.headers).toEqual({ 'x-cache': '2', 'x-cache-ttl-extra': '1' });
  });

  test('leaves the headers object alone when the header is absent', async () => {
    const headers = { authorization: 'Bearer k' };
    const evt = event(headers);

    await createWsHandshakeHook({ turns: new SocketTurns() })(evt);

    expect(evt.headers).toBe(headers);
    expect(evt.headers).toEqual({ authorization: 'Bearer k' });
  });
});

describe('createWsHandshakeHook handshake mode', () => {
  test('keeps the sentinel mode for the next send of the session', async () => {
    const turns = new SocketTurns();
    await createWsHandshakeHook({ turns })(event({ 'X-Cache-TTL': ' 1H ' }));

    expect(turns.takeHandshakeMode('ses_1')).toBe('1h');
  });

  test('a handshake without the header clears an earlier mode', async () => {
    const turns = new SocketTurns();
    const hook = createWsHandshakeHook({ turns });
    await hook(event({ 'x-cache-ttl': 'hybrid' }));
    await hook(event({ authorization: 'Bearer k' }));

    expect(turns.takeHandshakeMode('ses_1')).toBeUndefined();
  });

  test('an invalid value is stripped and names no mode', async () => {
    const turns = new SocketTurns();
    const evt = event({ 'x-cache-ttl': 'banana' });
    await createWsHandshakeHook({ turns })(evt);

    expect(evt.headers).toEqual({});
    expect(turns.takeHandshakeMode('ses_1')).toBeUndefined();
  });
});

describe('createWsHandshakeHook debug trace', () => {
  const trace = useDebugTrace();

  test('logs ws.handshake with whether it stripped the header', async () => {
    const hook = createWsHandshakeHook({ turns: new SocketTurns() });
    await hook(event({ 'x-cache-ttl': '1h' }));
    await hook(event({}));

    const logged = trace.events().filter((e) => e.ev === 'ws.handshake');
    expect(logged.map((e) => e.stripped)).toEqual([true, false]);
    expect(logged.map((e) => e.mode)).toEqual(['1h', null]);
    expect(logged[0]).toMatchObject({
      kind: 'primary',
      model: 'gpt-5.6',
      provider: 'openai',
      sessionID: 'ses_1',
    });
  });
});
