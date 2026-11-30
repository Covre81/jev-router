import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { CircuitBreaker } from '../src/providers/breaker.js';
import { SLOT_BUSY_SUFFIX } from '../src/providers/openai/provider.js';
import type { Provider, ProviderResult } from '../src/providers/provider.js';
import { buildServer } from '../src/proxy/server.js';
import { Router } from '../src/routing/router.js';
import { TtlLruStore } from '../src/routing/session-store.js';

// Regression (2026-11-30): a first-byte timeout behind a busy slot was always neutral, so a slot stuck at
// is_processing=true never opened the breaker and every turn paid the whole first-byte wait. Three in a row now count.
const OVER_CONTEXT = 'HTTP 400: {"error":{"code":400,"message":"request (102131 tokens) exceeds the available context size (100096 tokens)","type":"exceed_context_size_error"}}';
const BUSY_TIMEOUT = `first-byte-timeout: 300000 ms${SLOT_BUSY_SUFFIX}`;

const ok = (): ProviderResult => ({
  kind: 'response',
  status: 200,
  headers: { 'content-type': 'application/json' },
  body: Readable.from([Buffer.from(JSON.stringify({ type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }))]),
});

/** Sends `script.length` simple turns through the real server; the fake cheap provider answers from the script. */
async function run(script: readonly (string | 'ok')[]) {
  const config = loadConfig({
    CLASSIFIER: 'heuristic',
    ANTHROPIC_API_KEY: 'k',
    ARGON_TIER: 'off',
    LOG_LEVEL: 'fatal',
    TELEMETRY_ENABLED: 'false',
    CHEAP_ROUTE: 'fallback',
    CHEAP_BASE_URL: 'http://127.0.0.1:1/v1',
    CHEAP_API_KEY: 'k',
    CHEAP_MODEL: 'm',
  });
  const simple = { simple: 0.95, standard: 0.03, structural: 0.02, risk: 0.05, textOnly: 0.95 };
  const router = new Router({ name: 'scripted', classify: async () => simple } as any, new TtlLruStore<any>(100, 60_000), {
    policy: { minCheapProbability: 0.9, standardRoute: 'primary', standardEnabled: false, argonEnabled: false },
    primaryClasses: new Set(['auxiliary']),
    classifierMaxChars: 4000,
    classifierTimeoutMs: 1500,
  } as any);
  const queue = [...script];
  const cheap: Provider = {
    name: 'cheap',
    send: async () => {
      const next = queue.shift();
      return next === 'ok' ? ok() : { kind: 'unavailable', reason: next ?? 'script exhausted' };
    },
  };
  const primary: Provider = { name: 'anthropic', send: async () => ok() };
  const breaker = new CircuitBreaker(3, 300_000, 1);
  const app = buildServer({ config, router, telemetry: { record: () => {}, close: async () => {} }, providers: { primary, cheap }, cheapBreaker: breaker } as any);
  for (let i = 0; i < script.length; i++) {
    await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { 'content-type': 'application/json' },
      payload: { model: 'claude', max_tokens: 64, messages: [{ role: 'user', content: `pergunta ${i}` }] },
    });
  }
  await app.close();
  return breaker;
}

describe('cheap breaker through the server', () => {
  it('three over-context 400s in a row do not open it', async () => {
    assert.equal((await run([OVER_CONTEXT, OVER_CONTEXT, OVER_CONTEXT])).state, 'closed');
  });

  it('three real HTTP 500s open it', async () => {
    assert.equal((await run(['HTTP 500: boom', 'HTTP 500: boom', 'HTTP 500: boom'])).state, 'open');
  });

  it('two first-byte timeouts behind a busy slot stay neutral', async () => {
    assert.equal((await run([BUSY_TIMEOUT, BUSY_TIMEOUT])).state, 'closed');
  });

  it('three in a row behind a busy slot open it: the slot is stuck, not just busy', async () => {
    assert.equal((await run([BUSY_TIMEOUT, BUSY_TIMEOUT, BUSY_TIMEOUT])).state, 'open');
  });

  it('an answer in between resets the streak', async () => {
    assert.equal((await run([BUSY_TIMEOUT, BUSY_TIMEOUT, 'ok', BUSY_TIMEOUT, BUSY_TIMEOUT])).state, 'closed');
  });
});
