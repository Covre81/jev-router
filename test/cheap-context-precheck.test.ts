import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import { OpenAICompatibleProvider } from '../src/providers/openai/provider.js';
import { cheapHopOutcome, failureCode } from '../src/proxy/server.js';
import { loadConfig } from '../src/config.js';
import type { ProviderRequest } from '../src/providers/provider.js';

// Regression (2026-11-29): Claude Code turns of 31k-109k tokens were sent to a 32k-context llama-server,
// paid an HTTP 400 each, and three in a row opened the breaker, so even small turns then skipped the local
// model for 5 minutes. Most main turns are over 90k tokens: skip them before any request, and an
// over-context 400 says nothing about the server's health.
describe('cheap route: context precheck and breaker outcome', () => {
  let server: Server;
  let url: string;
  let hits = 0;

  before(async () => {
    server = createServer((req, res) => {
      hits++;
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 1 } }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  });
  after(() => server.close());
  beforeEach(() => { hits = 0; });

  const req = (text: string): ProviderRequest => {
    const body = { model: 'claude', max_tokens: 50, messages: [{ role: 'user', content: text }] };
    const rawBody = Buffer.from(JSON.stringify(body));
    return { method: 'POST', url: '/v1/messages', headers: {}, rawBody, body: body as any, signal: new AbortController().signal } as ProviderRequest;
  };
  const provider = () => new OpenAICompatibleProvider({ baseUrl: url, apiKey: 'k', model: 'inkling-2-mini', maxOutputTokens: 100, timeoutMs: 5_000, maxInputTokens: 1_000 });

  it('a prompt estimated over the limit is skipped without calling the server', async () => {
    const res = await provider().send(req('x'.repeat(6_000))); // ~2000 estimated tokens
    assert.equal(res.kind, 'unavailable');
    if (res.kind === 'unavailable') assert.match(res.reason, /^skip-context: /);
    assert.equal(hits, 0);
  });

  it('a prompt under the limit still goes to the server', async () => {
    const res = await provider().send(req('Responda OK.'));
    assert.equal(res.kind, 'response');
    assert.equal(hits, 1);
  });

  it('skip-context gets its own telemetry code', () => {
    assert.equal(failureCode('skip-context: ~2000 tokens > 1000'), 'skip-context');
  });

  it('over-context 400 and skip-context are neutral for the breaker; a real 500 is a failure', () => {
    const over400 = 'HTTP 400: {"error":{"code":400,"message":"request (102131 tokens) exceeds the available context size (100096 tokens), try increasing it","type":"exceed_context_size_error"}}';
    assert.equal(cheapHopOutcome(over400), 'neutral');
    assert.equal(cheapHopOutcome('skip-context: ~2000 tokens > 1000'), 'neutral');
    assert.equal(cheapHopOutcome('not translatable: image'), 'neutral');
    assert.equal(cheapHopOutcome('first-byte-timeout: 30286 ms (slot busy)'), 'neutral');
    assert.equal(cheapHopOutcome('first-byte-timeout: 30286 ms'), 'failure');
    assert.equal(cheapHopOutcome('idle-timeout: 60000 ms'), 'failure');
    assert.equal(cheapHopOutcome('HTTP 500: boom'), 'failure');
    assert.equal(cheapHopOutcome('network: Headers Timeout Error'), 'failure');
  });

  it('CHEAP_MAX_INPUT_TOKENS defaults to 90_000', () => {
    const c = loadConfig({ CLASSIFIER: 'heuristic', CHEAP_ROUTE: 'first', CHEAP_BASE_URL: 'http://127.0.0.1:1/v1', CHEAP_API_KEY: 'k', CHEAP_MODEL: 'm' });
    assert.equal(c.cheap?.maxInputTokens, 90_000);
  });
});
