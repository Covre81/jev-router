import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import { request } from 'undici';
import type { AddressInfo } from 'node:net';
import { loadConfig } from '../src/config.js';
import { Router } from '../src/routing/router.js';
import { TtlLruStore } from '../src/routing/session-store.js';
import { CircuitBreaker } from '../src/providers/breaker.js';
import { buildServer, retryAfterMs } from '../src/proxy/server.js';
import type { Provider, ProviderRequest, ProviderResult } from '../src/providers/provider.js';

const jsonResponse = (text: string, toolUse = false): ProviderResult => ({
  kind: 'response',
  status: 200,
  headers: { 'content-type': 'application/json' },
  body: Readable.from([Buffer.from(
    JSON.stringify({
      type: 'message',
      role: 'assistant',
      model: 'stub',
      content: toolUse
        ? [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'x' } }]
        : [{ type: 'text', text }],
      stop_reason: toolUse ? 'tool_use' : 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
    })
  )]),
});

const ORIGINAL_429_BODY = JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: '5h limit hit' } });

function stub(name: string, fn: (r: ProviderRequest) => ProviderResult) {
  const p = {
    name,
    hits: 0,
    async send(r: ProviderRequest) {
      p.hits++;
      return fn(r);
    },
  };
  return p as typeof p & Provider;
}

async function createTestServer(opts: {
  cursor?: Provider & { hits: number };
  gemini?: Provider & { hits: number };
  primary?: Provider & { hits: number };
  classification?: any;
  quota?: () => any;
  telemetry?: any;
}) {
  const config = loadConfig({
    CLASSIFIER: 'heuristic',
    LOG_LEVEL: 'fatal',
    CURSOR_TIER: 'on',
    GEMINI_TIER: 'on',
    ARGON_TIER: 'off',
  });
  const classifier = { name: 'scripted', classify: async () => opts.classification ?? ({ simple: 0, standard: 0, structural: 1, risk: 0.1, textOnly: 1 }) };
  const router = new Router(classifier as any, new TtlLruStore<any>(100, 60_000), {
    policy: { minCheapProbability: 0.9, standardRoute: 'primary', standardEnabled: false, argonEnabled: false },
    primaryClasses: new Set(['auxiliary']),
    cheapContextTokens: 100_000,
    classifierMaxChars: 4000,
    classifierTimeoutMs: 1500,
    ...(opts.quota ? { quota: { level: () => (opts.quota!()?.utilization >= 1 ? 'critical' : 'none'), current: opts.quota } } : {}),
  } as any);
  const providers: any = {
    primary: opts.primary,
    ...(opts.cursor ? { cursor: opts.cursor } : {}),
    ...(opts.gemini ? { gemini: opts.gemini } : {}),
  };
  const proxy: any = buildServer({
    config,
    router,
    providers,
    ...(opts.telemetry ? { telemetry: opts.telemetry } : {}),
    ...(opts.cursor ? { cursorBreaker: new CircuitBreaker(3, 300_000, 1) } : {}),
    ...(opts.gemini ? { geminiBreaker: new CircuitBreaker(3, 300_000, 1) } : {}),
  } as any);
  await proxy.listen({ port: 0, host: '127.0.0.1' });
  return { proxy, url: `http://127.0.0.1:${(proxy.server.address() as AddressInfo).port}` };
}

const rateLimitedPrimary = (status = 429) =>
  stub('primary', () => ({
    kind: 'response',
    status,
    headers: { 'content-type': 'application/json', 'x-original': 'yes' },
    body: Readable.from([Buffer.from(ORIGINAL_429_BODY)]),
  }));

const send = (url: string, body: unknown, session = 'cascade-s1') =>
  request(`${url}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-claude-code-session-id': session },
    body: JSON.stringify(body),
  });

describe('failover cascade Claude -> Cursor -> Gemini', () => {
  it('1. primary 429 served by Cursor; tool-loop turn sticks to Cursor', async () => {
    const primary = rateLimitedPrimary();
    const cursor = stub('cursor', () => jsonResponse('cursor ok', true));
    const gemini = stub('gemini', () => jsonResponse('gemini ok'));
    const { proxy, url } = await createTestServer({ primary, cursor, gemini });
    try {
      const r1 = await send(url, { model: 'claude', messages: [{ role: 'user', content: 'hello' }] });
      assert.equal(r1.statusCode, 200);
      assert.equal(r1.headers['x-jev-route'], 'cursor; reason=failover:primary-rate-limited');
      await r1.body.text();

      const r2 = await send(url, {
        model: 'claude',
        messages: [
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'file body' }] },
        ],
      });
      assert.equal(r2.statusCode, 200);
      assert.equal(r2.headers['x-jev-route'], 'cursor; reason=sticky');
      await r2.body.text();

      assert.equal(primary.hits, 1, 'primary rate limited once');
      assert.equal(cursor.hits, 2, 'cursor served initial failover and continuation');
      assert.equal(gemini.hits, 0);
    } finally {
      await proxy.close();
    }
  });

  it('2. Cursor unavailable => Gemini serves', async () => {
    const primary = rateLimitedPrimary();
    const cursor = stub('cursor', () => ({ kind: 'unavailable', reason: 'process exited 1' }));
    const gemini = stub('gemini', () => jsonResponse('gemini ok'));
    const { proxy, url } = await createTestServer({ primary, cursor, gemini });
    try {
      const r = await send(url, { model: 'claude', messages: [{ role: 'user', content: 'hello' }] });
      assert.equal(r.statusCode, 200);
      assert.equal(r.headers['x-jev-route'], 'free; reason=failover:cursor-unavailable');
      await r.body.text();
      assert.equal(primary.hits, 1);
      assert.equal(cursor.hits, 1);
      assert.equal(gemini.hits, 1);
    } finally {
      await proxy.close();
    }
  });

  it('3. Cursor+Gemini unavailable => 429 relayed verbatim', async () => {
    const primary = rateLimitedPrimary();
    const cursor = stub('cursor', () => ({ kind: 'unavailable', reason: 'cursor down' }));
    const gemini = stub('gemini', () => ({ kind: 'unavailable', reason: 'gemini down' }));
    const { proxy, url } = await createTestServer({ primary, cursor, gemini });
    try {
      const r = await send(url, { model: 'claude', messages: [{ role: 'user', content: 'hello' }] });
      assert.equal(r.statusCode, 429);
      assert.equal(r.headers['x-original'], 'yes');
      assert.deepEqual(await r.body.json(), JSON.parse(ORIGINAL_429_BODY));
      assert.equal(primary.hits, 1);
      assert.equal(cursor.hits, 1);
      assert.equal(gemini.hits, 1);
    } finally {
      await proxy.close();
    }
  });

  it('4. all down => original 429 relayed verbatim', async () => {
    const primary = rateLimitedPrimary();
    const { proxy, url } = await createTestServer({ primary });
    try {
      const r = await send(url, { model: 'claude', messages: [{ role: 'user', content: 'hello' }] });
      assert.equal(r.statusCode, 429);
      assert.equal(r.headers['x-original'], 'yes');
      await r.body.text();
      assert.equal(primary.hits, 1);
    } finally {
      await proxy.close();
    }
  });

  it('5. quota probe (max_tokens=1) 429 => never cascades', async () => {
    const primary = rateLimitedPrimary();
    const cursor = stub('cursor', () => jsonResponse('cursor ok'));
    const gemini = stub('gemini', () => jsonResponse('gemini ok'));
    const { proxy, url } = await createTestServer({ primary, cursor, gemini });
    try {
      const r = await send(url, { model: 'claude', max_tokens: 1, messages: [{ role: 'user', content: 'hello' }] });
      assert.equal(r.statusCode, 429);
      assert.equal(r.headers['x-original'], 'yes');
      await r.body.text();
      assert.equal(primary.hits, 1);
      assert.equal(cursor.hits, 0);
      assert.equal(gemini.hits, 0);
    } finally {
      await proxy.close();
    }
  });

  it('6. throwing Cursor provider => Gemini serves (cascade advances)', async () => {
    const primary = rateLimitedPrimary();
    const cursor = stub('cursor', () => { throw new Error('boom'); });
    const gemini = stub('gemini', () => jsonResponse('gemini ok'));
    const { proxy, url } = await createTestServer({ primary, cursor, gemini });
    try {
      const r = await send(url, { model: 'claude', messages: [{ role: 'user', content: 'hello' }] });
      assert.equal(r.statusCode, 200);
      assert.equal(r.headers['x-jev-route'], 'free; reason=failover:cursor-unavailable');
      await r.body.text();
      assert.equal(primary.hits, 1);
      assert.equal(cursor.hits, 1);
      assert.equal(gemini.hits, 1);
    } finally {
      await proxy.close();
    }
  });

  it('7. primary 529 served by Cursor', async () => {
    const primary = rateLimitedPrimary(529);
    const cursor = stub('cursor', () => jsonResponse('cursor ok'));
    const { proxy, url } = await createTestServer({ primary, cursor });
    try {
      const r = await send(url, { model: 'claude', messages: [{ role: 'user', content: 'hello' }] });
      assert.equal(r.statusCode, 200);
      assert.equal(r.headers['x-jev-route'], 'cursor; reason=failover:primary-rate-limited');
      await r.body.text();
      assert.equal(primary.hits, 1);
      assert.equal(cursor.hits, 1);
    } finally {
      await proxy.close();
    }
  });
});

// A 429 that says when to come back is a token-bucket refill: waiting a few seconds and asking
// Claude again keeps the prompt cache, while failing over pays a cache miss on every tier change.
describe('primary 429 with retry-after', () => {
  const limited = (retryAfter?: string): ProviderResult => ({
    kind: 'response',
    status: 429,
    headers: { 'content-type': 'application/json', ...(retryAfter === undefined ? {} : { 'retry-after': retryAfter }) },
    body: Readable.from([Buffer.from(ORIGINAL_429_BODY)]),
  });
  const sequence = (...results: (() => ProviderResult)[]) => {
    let i = 0;
    return stub('primary', () => results[Math.min(i++, results.length - 1)]!());
  };
  const ask = (url: string) => send(url, { model: 'claude', messages: [{ role: 'user', content: 'hello' }] });

  it('waits the advertised time and retries Claude once instead of failing over', async () => {
    const primary = sequence(() => limited('0.05'), () => jsonResponse('primary ok'));
    const cursor = stub('cursor', () => jsonResponse('cursor ok'));
    const { proxy, url } = await createTestServer({ primary, cursor });
    try {
      const t0 = Date.now();
      const r = await ask(url);
      assert.ok(Date.now() - t0 >= 45, 'honored the advertised wait (50 ms)');
      assert.equal(r.statusCode, 200);
      assert.match(String(r.headers['x-jev-route']), /^primary/);
      assert.match(await r.body.text(), /primary ok/);
      assert.equal(primary.hits, 2);
      assert.equal(cursor.hits, 0);
    } finally {
      await proxy.close();
    }
  });

  it('does not retry a 429 without retry-after (spend limit): goes straight to the cascade', async () => {
    const primary = sequence(() => limited());
    const cursor = stub('cursor', () => jsonResponse('cursor ok'));
    const { proxy, url } = await createTestServer({ primary, cursor });
    try {
      const r = await ask(url);
      assert.equal(r.headers['x-jev-route'], 'cursor; reason=failover:primary-rate-limited');
      await r.body.text();
      assert.equal(primary.hits, 1);
    } finally {
      await proxy.close();
    }
  });

  it('does not wait out a long retry-after: the cascade answers now', async () => {
    const primary = sequence(() => limited('60'));
    const cursor = stub('cursor', () => jsonResponse('cursor ok'));
    const { proxy, url } = await createTestServer({ primary, cursor });
    try {
      const t0 = Date.now();
      const r = await ask(url);
      await r.body.text();
      assert.ok(Date.now() - t0 < 5_000, 'did not sleep for 60 s');
      assert.equal(r.headers['x-jev-route'], 'cursor; reason=failover:primary-rate-limited');
      assert.equal(primary.hits, 1);
    } finally {
      await proxy.close();
    }
  });

  it('does not start the cascade when the client left during the wait', async () => {
    const primary = sequence(() => limited('0.4'));
    const cursor = stub('cursor', () => jsonResponse('cursor ok'));
    const { proxy, url } = await createTestServer({ primary, cursor });
    try {
      const ac = new AbortController();
      const pending = request(`${url}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-claude-code-session-id': 'abort-s1' },
        body: JSON.stringify({ model: 'claude', messages: [{ role: 'user', content: 'hello' }] }),
        signal: ac.signal,
      }).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 80));
      ac.abort();
      await pending;
      await new Promise((r) => setTimeout(r, 700)); // past the advertised wait
      assert.equal(cursor.hits, 0, 'nobody is listening: no tier should be called');
      assert.equal(primary.hits, 1);
    } finally {
      await proxy.close();
    }
  });

  it('does not record a 5xx retry as retry-after:ok', async () => {
    const logs: any[] = [];
    const primary = sequence(() => limited('0.05'), () => ({
      kind: 'response', status: 503, headers: { 'content-type': 'application/json' },
      body: Readable.from([Buffer.from('{"type":"error"}')]),
    }));
    const { proxy, url } = await createTestServer({ primary, telemetry: { record: (e: any) => logs.push(e), close: async () => {} } });
    try {
      const r = await ask(url);
      await r.body.text();
      assert.equal(r.statusCode, 503);
      await new Promise((r2) => setTimeout(r2, 50));
      assert.ok(logs.length > 0);
      assert.notEqual(logs.at(-1).upstreamFailure, 'retry-after:ok');
    } finally {
      await proxy.close();
    }
  });

  it('retries once only: a second 429 continues down the cascade', async () => {
    const primary = sequence(() => limited('0.05'));
    const cursor = stub('cursor', () => jsonResponse('cursor ok'));
    const { proxy, url } = await createTestServer({ primary, cursor });
    try {
      const r = await ask(url);
      assert.equal(r.headers['x-jev-route'], 'cursor; reason=failover:primary-rate-limited');
      await r.body.text();
      assert.equal(primary.hits, 2);
      assert.equal(cursor.hits, 1);
    } finally {
      await proxy.close();
    }
  });
});

describe('retryAfterMs', () => {
  it('accepts short positive waits only', () => {
    assert.equal(retryAfterMs({ 'retry-after': '5' }), 5_000);
    assert.equal(retryAfterMs({ 'retry-after': ['2'] }), 2_000);
    assert.equal(retryAfterMs({ 'retry-after': '10' }), 10_000);
    for (const bad of [undefined, '0', '-3', '11', '60', 'abc', 'Wed, 21 Oct 2026 07:28:00 GMT']) {
      assert.equal(retryAfterMs(bad === undefined ? {} : { 'retry-after': bad }), undefined, String(bad));
    }
  });
});

describe('the proxy records the reaction to the previous turn on the next row', () => {
  it('stores prev_tool_errors / prev_interrupted from the request body', async () => {
    const logs: any[] = [];
    const primary = stub('primary', () => jsonResponse('ok'));
    const { proxy, url } = await createTestServer({ primary, telemetry: { record: (e: any) => logs.push(e), close: async () => {} } });
    try {
      const t1 = [{ role: 'user', content: 'hello' }];
      await (await send(url, { model: 'claude', messages: t1 }, 'reaction-s1')).body.text();
      const assistantTurn = { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} }] };
      await (await send(url, {
        model: 'claude',
        messages: [...t1, assistantTurn, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', is_error: true, content: 'boom' }] }],
      }, 'reaction-s1')).body.text();
      await (await send(url, {
        model: 'claude',
        messages: [...t1, assistantTurn, { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] }],
      }, 'reaction-s1')).body.text();
      await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual(logs.map((l) => [l.prevToolErrors, l.prevInterrupted]), [[0, false], [1, false], [0, true]]);
    } finally {
      await proxy.close();
    }
  });
});

describe('cheap-first ladders and Cursor after a Gemini miss', () => {
  const FREE_DIST = { simple: 0.95, standard: 0.03, structural: 0.02, risk: 0.05, textOnly: 0.95 };
  const MID_DIST = { simple: 0.3, standard: 0.4, structural: 0.3, risk: 0.05, textOnly: 0.9 };
  const failing = (reason = 'HTTP 500'): ProviderResult => ({ kind: 'unavailable', reason });

  async function ladderServer(opts: { dist: any; cursorMidBand?: boolean; cheapRoute?: 'first' | 'fallback'; cheap: () => ProviderResult; gemini: () => ProviderResult; cursor: () => ProviderResult }) {
    const order: string[] = [];
    const traced = (name: string, fn: () => ProviderResult) => stub(name, () => { order.push(name); return fn(); });
    const cheap = traced('cheap', opts.cheap);
    const gemini = traced('gemini', opts.gemini);
    const cursor = traced('cursor', opts.cursor);
    const primary = traced('primary', () => jsonResponse('claude ok'));
    const config = loadConfig({
      CLASSIFIER: 'heuristic', LOG_LEVEL: 'fatal', CURSOR_TIER: 'on', GEMINI_TIER: 'on', ARGON_TIER: 'on',
      CHEAP_ROUTE: opts.cheapRoute ?? 'first', CHEAP_BASE_URL: 'http://127.0.0.1:1/v1', CHEAP_API_KEY: 'k', CHEAP_MODEL: 'local',
      ...(opts.cursorMidBand ? { CURSOR_MID_BAND: 'on' } : {}),
    });
    const classifier = { name: 'scripted', classify: async () => opts.dist };
    const router = new Router(classifier as any, new TtlLruStore<any>(100, 60_000), {
      policy: { minCheapProbability: 0.8, argonEnabled: true },
      primaryClasses: new Set(['auxiliary']),
      cheapContextTokens: 100_000,
      classifierMaxChars: 4000,
      classifierTimeoutMs: 1500,
      cursorEnabled: true,
      cursorMidBand: opts.cursorMidBand === true,
      cheapMinStickySections: 5,
    } as any);
    const calls: string[] = [];
    const recordCheapSuccess = router.recordCheapSuccess.bind(router);
    const clearCheapHold = router.clearCheapHold.bind(router);
    router.recordCheapSuccess = (d) => { calls.push('success'); recordCheapSuccess(d); };
    router.clearCheapHold = (d) => { calls.push('clear'); clearCheapHold(d); };
    const proxy: any = buildServer({
      config, router,
      providers: { primary, cursor, gemini, cheap } as any,
      cursorBreaker: new CircuitBreaker(3, 300_000, 1),
      geminiBreaker: new CircuitBreaker(3, 300_000, 1),
      cheapBreaker: new CircuitBreaker(3, 300_000, 1),
    } as any);
    await proxy.listen({ port: 0, host: '127.0.0.1' });
    return { proxy, url: `http://127.0.0.1:${(proxy.server.address() as AddressInfo).port}`, order, calls, router, gemini };
  }

  const turn = (url: string, session: string) =>
    send(url, { model: 'claude', messages: [{ role: 'user', content: 'explain this' }] }, session);

  it('free: cheap miss + flash miss -> Cursor answers before Argon is tried', async () => {
    const s = await ladderServer({ dist: FREE_DIST, cursorMidBand: true, cheap: () => failing(), gemini: () => failing(), cursor: () => jsonResponse('cursor ok') });
    try {
      const r = await turn(s.url, 'ladder-free-cursor');
      assert.equal(r.headers['x-jev-route'], 'cursor; reason=escalated:flash-failed');
      assert.equal((await r.body.json() as any).content[0].text, 'cursor ok');
      assert.deepEqual(s.order, ['cheap', 'gemini', 'cursor']);
      assert.ok(s.calls.includes('clear'));
      assert.ok(!s.calls.includes('success'));
    } finally {
      await s.proxy.close();
    }
  });

  it('free: Cursor miss falls on to Argon (same agy provider, after Cursor)', async () => {
    const s = await ladderServer({ dist: FREE_DIST, cursorMidBand: true, cheap: () => failing(), gemini: () => failing(), cursor: () => failing() });
    try {
      const r = await turn(s.url, 'ladder-free-argon');
      assert.equal(r.statusCode, 200);
      await r.body.text();
      assert.deepEqual(s.order.slice(0, 3), ['cheap', 'gemini', 'cursor']);
      assert.ok(s.order.indexOf('cursor') < s.order.lastIndexOf('gemini'), 'Argon (gemini provider) runs after Cursor');
    } finally {
      await s.proxy.close();
    }
  });

  it('free: cheap success serves cheap-first and records the success', async () => {
    const s = await ladderServer({ dist: FREE_DIST, cheap: () => jsonResponse('local ok'), gemini: () => failing(), cursor: () => failing() });
    try {
      const r = await turn(s.url, 'ladder-free-cheap');
      assert.equal(r.headers['x-jev-route'], 'cheap; reason=cheap:local-first');
      await r.body.text();
      assert.deepEqual(s.order, ['cheap']);
      assert.deepEqual(s.calls, ['success']);
    } finally {
      await s.proxy.close();
    }
  });

  it('free: flash quota drops the cheap hold before substituting', async () => {
    // fallback position: cheap is not tried before Flash, so only the quota branch can clear the hold.
    const s = await ladderServer({
      dist: FREE_DIST, cheapRoute: 'fallback', cheap: () => failing(),
      gemini: () => failing('quota'), cursor: () => failing(),
    });
    try {
      const r = await turn(s.url, 'ladder-free-quota');
      assert.equal(r.statusCode, 200);
      await r.body.text();
      assert.ok(s.order[0] === 'gemini');
      assert.deepEqual(s.calls, ['clear']);
    } finally {
      await s.proxy.close();
    }
  });

  it('cursor mid-band: cheap goes first and a hit never reaches Cursor', async () => {
    const s = await ladderServer({ dist: MID_DIST, cursorMidBand: true, cheap: () => jsonResponse('local ok'), gemini: () => failing(), cursor: () => jsonResponse('cursor ok') });
    try {
      const r = await turn(s.url, 'ladder-mid-cheap');
      assert.equal(r.headers['x-jev-route'], 'cheap; reason=cheap:local-first');
      await r.body.text();
      assert.deepEqual(s.order, ['cheap']);
      assert.deepEqual(s.calls, ['success']);
    } finally {
      await s.proxy.close();
    }
  });

  it('cursor mid-band: cheap miss goes on to Cursor and drops the cheap hold', async () => {
    const s = await ladderServer({ dist: MID_DIST, cursorMidBand: true, cheap: () => failing(), gemini: () => failing(), cursor: () => jsonResponse('cursor ok') });
    try {
      const r = await turn(s.url, 'ladder-mid-cursor');
      assert.equal(r.headers['x-jev-route'], 'cursor; reason=cursor:mid-band');
      await r.body.text();
      assert.deepEqual(s.order, ['cheap', 'cursor']);
      assert.deepEqual(s.calls, ['clear']);
    } finally {
      await s.proxy.close();
    }
  });

  it('mid-band off: flash miss goes straight to Argon, Cursor is not tried', async () => {
    const s = await ladderServer({ dist: FREE_DIST, cheap: () => failing(), gemini: () => failing(), cursor: () => jsonResponse('cursor ok') });
    try {
      const r = await turn(s.url, 'ladder-off-free');
      await r.body.text();
      assert.ok(!s.order.includes('cursor'), `cursor must not run: ${s.order}`);
      assert.deepEqual(s.order.slice(0, 3), ['cheap', 'gemini', 'gemini']);
    } finally {
      await s.proxy.close();
    }
  });

  it('mid-band off: a cursor-routed turn does not try cheap first', async () => {
    const CODING_DIST = { simple: 0.1, standard: 0.4, structural: 0.5, risk: 0.1, textOnly: 0.1 };
    const s = await ladderServer({ dist: CODING_DIST, cheap: () => jsonResponse('local ok'), gemini: () => failing(), cursor: () => jsonResponse('cursor ok') });
    try {
      const r = await turn(s.url, 'ladder-off-cursor');
      assert.ok(String(r.headers['x-jev-route']).startsWith('cursor;'), String(r.headers['x-jev-route']));
      await r.body.text();
      assert.deepEqual(s.order, ['cursor']);
    } finally {
      await s.proxy.close();
    }
  });
});
