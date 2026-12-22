import { describe, expect, test } from 'bun:test';

import type { KeepaliveEngine, ResponseInfo } from '../../src/services/keepalive-engine.ts';
import { reportResponse } from '../../src/services/response-report.ts';
import { useDebugTrace } from '../helpers/debug-log.ts';

const USAGE = {
  cacheReadTokens: 10,
  cacheWriteTokens: 20,
  inputTokens: 30,
  outputTokens: 4,
  write1hTokens: undefined,
  write5mTokens: undefined,
  write30mTokens: undefined,
  write12hTokens: undefined,
};

function fakeEngine() {
  const observed: { sessionID: string; info: ResponseInfo }[] = [];
  const engine = {
    responseObserved: async (sessionID: string, info: ResponseInfo) => {
      observed.push({ info, sessionID });
    },
  } as unknown as KeepaliveEngine;
  return { engine, observed };
}

const base = {
  isPing: false,
  kind: 'primary' as const,
  model: { id: 'gpt-5.6', providerID: 'openai' },
  ok: true,
  stopReason: 'stop',
  unmanaged: false,
  usage: USAGE,
};

describe('reportResponse', () => {
  test("passes the response to the engine with the reported model's name", async () => {
    const { engine, observed } = fakeEngine();
    await reportResponse(engine, 'ses_a', base, { model: 'gpt-5.6-2026' });
    expect(observed).toEqual([
      { info: { ...base, reportedModel: 'gpt-5.6-2026' }, sessionID: 'ses_a' },
    ]);
  });

  test('leaves reportedModel out when the identity names no model', async () => {
    const { engine, observed } = fakeEngine();
    await reportResponse(engine, 'ses_a', base, { model: '' });
    await reportResponse(engine, 'ses_a', base, undefined);
    expect(observed.map((o) => o.info.reportedModel)).toEqual([undefined, undefined]);
  });
});

describe('reportResponse debug trace', () => {
  const trace = useDebugTrace();

  test('logs response.parsed', async () => {
    const { engine } = fakeEngine();
    await reportResponse(engine, 'ses_a', { ...base, usage: undefined }, { model: 'gpt-5.6' });
    expect(trace.events().filter((e) => e.ev === 'response.parsed')).toEqual([
      expect.objectContaining({
        cacheRead: null,
        hasUsage: false,
        isPing: false,
        kind: 'primary',
        ok: true,
        reportedModel: 'gpt-5.6',
        sessionID: 'ses_a',
        stopReason: 'stop',
        unmanaged: false,
        write5m: null,
        write1h: null,
        write30m: null,
        write12h: null,
      }),
    ]);
  });

  test('logs the per-TTL cache writes in response.parsed', async () => {
    const { engine } = fakeEngine();
    await reportResponse(engine, 'ses_a', {
      ...base,
      usage: {
        ...USAGE,
        write5mTokens: 0,
        write1hTokens: 0,
        write30mTokens: 39,
        write12hTokens: 31_516,
      },
    });
    expect(trace.events().find((e) => e.ev === 'response.parsed')).toMatchObject({
      cacheRead: 10,
      cacheWrite: 20,
      write5m: 0,
      write1h: 0,
      write30m: 39,
      write12h: 31_516,
    });
  });
});
