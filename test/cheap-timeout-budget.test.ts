import assert from 'node:assert/strict';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { cheapFirstByteMs, OpenAICompatibleProvider } from '../src/providers/openai/provider.js';
import { cheapHopOutcome, failureCode } from '../src/proxy/server.js';
import { loadConfig } from '../src/config.js';
import type { ProviderRequest } from '../src/providers/provider.js';

// Regression (2026-11-30): one CHEAP_TIMEOUT_MS served as first-byte and idle timeout at once. At 100 s a 50k-token
// cold prefill (110-135 s on the P40) always timed out; at 600 s a hung server held the turn for 10 minutes and
// a stream that kept trickling never ended. Now: first byte grows with the prompt, idle and total are separate.
describe('cheap route: per-attempt timeout budget', () => {
  let server: Server;
  let url: string;
  const open: ServerResponse[] = [];

  before(async () => {
    server = createServer((req, res) => {
      req.resume();
      open.push(res);
      const mode = req.url?.split('/')[1];
      if (req.url?.endsWith('/slots')) {
        // llama-server's slot list; only the 'busy' server has a slot already working for someone else.
        // The slots* modes break the probe in one way each; the chat endpoint of all of them hangs.
        if (mode === 'slots500') return void res.writeHead(500).end('boom');
        if (mode === 'slotsjunk') return void res.writeHead(200).end('<html>not json');
        if (mode === 'slotsslow') return void open.push(res); // never answers; the probe's own deadline must cut it
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(mode === 'slotsempty' ? [] : mode === 'slotsnofield' ? [{ id: 0 }] : [{ id: 0, is_processing: mode === 'busy' }]));
        return;
      }
      if (mode === 'hang' || mode === 'busy' || mode?.startsWith('slots')) return; // never answers
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (mode === 'ping') {
        // llama-server while it prefills: headers at once, then only SSE comments
        const t = setInterval(() => res.write(':\n\n'), 50);
        res.on('close', () => clearInterval(t));
        return;
      }
      const chunk = (delta: object) => `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', model: 'm', choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`;
      res.write(chunk({ role: 'assistant' }));
      if (mode === 'stall') return; // headers and one chunk, then silence
      // trickle: reasoning chunks forever, never a content block
      const t = setInterval(() => res.write(chunk({ reasoning_content: '.' })), 50);
      res.on('close', () => clearInterval(t));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => {
    for (const r of open) r.destroy();
    server.close();
  });

  const req = (): ProviderRequest => {
    const body = { model: 'claude', max_tokens: 50, stream: true, messages: [{ role: 'user', content: 'oi' }] };
    return { method: 'POST', url: '/v1/messages', headers: {}, rawBody: Buffer.from(JSON.stringify(body)), body: body as any, signal: new AbortController().signal } as ProviderRequest;
  };
  const provider = (mode: string) =>
    new OpenAICompatibleProvider({ baseUrl: `${url}/${mode}`, apiKey: 'k', model: 'm', maxOutputTokens: 50, timeoutMs: 3_000, firstByteMaxMs: 300, idleTimeoutMs: 300 });

  async function timed(mode: string) {
    const t0 = Date.now();
    const res = await provider(mode).send(req());
    return { res, ms: Date.now() - t0 };
  }

  it('a server that never answers fails at the first-byte cap', async () => {
    const { res, ms } = await timed('hang');
    assert.equal(res.kind, 'unavailable');
    if (res.kind === 'unavailable') assert.equal(failureCode(res.reason), 'first-byte-timeout', res.reason);
    assert.ok(ms < 2_900, `took ${ms} ms`); // the reason already proves it was not the total
  });

  // Measured 2026-11-30: llama-server sent headers at 0.5 s and a `:` comment at 30 s of a prefill. A deadline on
  // headers or raw bytes never fires there; it has to wait for the first `data:` event.
  // Regression (2026-11-30): every first-byte-timeout was neutral for the breaker, so a hung server never opened it
  // and each turn paid the whole wait. Only a slot already busy with another client's work is neutral.
  it('a first-byte timeout on an idle slot counts against the server', async () => {
    const { res } = await timed('hang');
    assert.equal(res.kind, 'unavailable');
    if (res.kind === 'unavailable') assert.equal(cheapHopOutcome(res.reason), 'failure', res.reason);
  });

  it('a first-byte timeout behind a busy slot is neutral', async () => {
    const { res } = await timed('busy');
    assert.equal(res.kind, 'unavailable');
    if (res.kind === 'unavailable') {
      assert.equal(failureCode(res.reason), 'first-byte-timeout', res.reason);
      assert.equal(cheapHopOutcome(res.reason), 'neutral', res.reason);
    }
  });

  // The probe goes to <base without /v1>/slots. Every other test uses a base with no /v1, so this is the real shape.
  it('a base URL ending in /v1 still finds the busy slot', async () => {
    const p = new OpenAICompatibleProvider({ baseUrl: `${url}/busy/v1`, apiKey: 'k', model: 'm', maxOutputTokens: 50, timeoutMs: 3_000, firstByteMaxMs: 300, idleTimeoutMs: 300 });
    const res = await p.send(req());
    assert.equal(res.kind, 'unavailable');
    if (res.kind === 'unavailable') assert.equal(cheapHopOutcome(res.reason), 'neutral', res.reason);
  });

  // A probe that fails any way reads as "slot free", so the timeout counts against the server.
  for (const mode of ['slots500', 'slotsjunk', 'slotsempty', 'slotsnofield', 'slotsslow']) {
    it(`a /slots probe answering '${mode}' reads as idle`, async () => {
      const { res } = await timed(mode);
      assert.equal(res.kind, 'unavailable');
      if (res.kind === 'unavailable') {
        assert.equal(failureCode(res.reason), 'first-byte-timeout', res.reason);
        assert.equal(cheapHopOutcome(res.reason), 'failure', res.reason);
      }
    });
  }

  it('headers plus SSE comment pings, no data, still fail at the first-byte cap', async () => {
    const { res, ms } = await timed('ping');
    assert.equal(res.kind, 'unavailable');
    if (res.kind === 'unavailable') assert.equal(failureCode(res.reason), 'first-byte-timeout', res.reason);
    assert.ok(ms < 2_900, `took ${ms} ms`);
  });

  it('a stream that goes silent fails at the idle timeout, before the total', async () => {
    const { res, ms } = await timed('stall');
    assert.equal(res.kind, 'unavailable');
    if (res.kind === 'unavailable') assert.equal(failureCode(res.reason), 'idle-timeout', res.reason);
    assert.ok(ms < 2_900, `took ${ms} ms`);
  });

  it('a stream that trickles forever is cut at the total', async () => {
    const { res, ms } = await timed('trickle');
    assert.equal(res.kind, 'unavailable');
    if (res.kind === 'unavailable') assert.match(res.reason, /^timeout: total/, res.reason);
    assert.ok(ms >= 2_900, `took ${ms} ms`);
  });

  it('first byte grows with the prompt and is capped', () => {
    assert.equal(cheapFirstByteMs(300, 300_000, 420_000), 30_417); // ~100 tokens: the 30 s floor
    assert.equal(cheapFirstByteMs(150_000, 300_000, 420_000), 238_333); // ~50k tokens: ~208 s of prefill + 30 s
    assert.equal(cheapFirstByteMs(900_000, 300_000, 420_000), 300_000); // capped
    assert.equal(cheapFirstByteMs(900_000, 300_000, 60_000), 60_000); // never past the total
  });

  // Regression (2026-11-30): the total still defaulted to 60 s, and the first byte never waits past the total,
  // so without a .env line the 300 s cap never applied and a 50k-token prefill always timed out.
  it('with the default config a big prompt gets the full first-byte cap', () => {
    const c = loadConfig({ CLASSIFIER: 'heuristic', CHEAP_ROUTE: 'first', CHEAP_BASE_URL: 'http://127.0.0.1:1/v1', CHEAP_API_KEY: 'k', CHEAP_MODEL: 'm' });
    assert.equal(cheapFirstByteMs(240_000, c.cheap!.firstByteMaxMs!, c.cheap!.timeoutMs), 300_000); // ~80k tokens
  });
});
