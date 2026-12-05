import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import type { Classification } from '../src/classifier/classifier.js';
import { loadConfig } from '../src/config.js';
import type { Tier } from '../src/domain/policy.js';
import type { Provider, ProviderResult } from '../src/providers/provider.js';
import { buildServer } from '../src/proxy/server.js';
import { MessagesBody } from '../src/routing/messages-body.js';
import { Router, type RequestContext } from '../src/routing/router.js';
import { TtlLruStore } from '../src/routing/session-store.js';

const SIMPLE: Classification = { simple: 0.9, standard: 0.08, structural: 0.02, textOnly: 0.3 };
const TEXT_ONLY: Classification = { ...SIMPLE, textOnly: 0.97 };
const RISKY: Classification = { ...SIMPLE, riskScores: { security_sensitive: 0.8, destructive_or_production: 0.1, requires_inspection: 0.1 } };

function router(next: () => Classification | Error, { riskVeto = true, gemini = true } = {}) {
  return new Router(
    { name: 'scripted', classify: async () => { const r = next(); if (r instanceof Error) throw r; return r; } },
    new TtlLruStore<Tier>(100, 60_000),
    {
      policy: { argonEnabled: true },
      primaryClasses: new Set(['auxiliary', 'compaction']),
      classifierTimeoutMs: 1_000,
      classifierMaxChars: 4_000,
      ...(gemini ? { geminiPolicy: { enabled: true, minTextOnly: 0.8, pressureMinTextOnly: 0.6, replacesCheap: true } } : {}),
      inklingFirst: { maxInputTokens: 90_000, riskVeto },
    },
  );
}

const user = (text: string) => ({ role: 'user', content: [{ type: 'text', text }] });
const toolTurn = (id: string) => [
  user('lê o arquivo'),
  { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Read', input: {} }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] },
];

function ctx(messages: unknown[], overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    body: MessagesBody.parse({ model: 'claude-opus-5-5', messages }),
    rawByteLength: 30_000,
    sessionId: 'S1',
    agentId: undefined,
    requestClass: 'main',
    contextCompacted: false,
    ...overrides,
  };
}

describe('ROUTER_MODE=inkling-first: router', () => {
  it('sends a main-session human turn that fits to the local model', async () => {
    const d = await router(() => SIMPLE).decide(ctx([user('oi')]));
    assert.equal(d.route, 'cheap');
    assert.equal(d.reason, 'inkling:turn');
  });

  it('leaves subagents on the legacy rules', async () => {
    const d = await router(() => SIMPLE).decide(ctx([user('oi')], { agentId: 'a1' }));
    assert.notEqual(d.route, 'cheap');
    assert.ok(!d.reason.startsWith('inkling:'), d.reason);
  });

  it('tries agy first on a text-only turn', async () => {
    const d = await router(() => TEXT_ONLY).decide(ctx([user('explica X')]));
    assert.deepEqual([d.route, d.reason], ['free', 'inkling:text']);
  });

  it('skips agy when the Gemini tier is off', async () => {
    const d = await router(() => TEXT_ONLY, { gemini: false }).decide(ctx([user('explica X')]));
    assert.deepEqual([d.route, d.reason], ['cheap', 'inkling:turn']);
  });

  it('sends a risky turn to Claude, unless ROUTER_RISK_VETO=off', async () => {
    const on = await router(() => RISKY).decide(ctx([user('apaga o banco')]));
    assert.deepEqual([on.route, on.reason], ['primary', 'inkling:risk-veto']);
    const off = await router(() => RISKY, { riskVeto: false }).decide(ctx([user('apaga o banco')]));
    assert.equal(off.route, 'cheap');
  });

  it('fails closed to Claude when the classifier fails and the veto is on', async () => {
    const d = await router(() => new Error('jev down')).decide(ctx([user('oi')]));
    assert.deepEqual([d.route, d.reason], ['primary', 'passthrough:classifier-failed']);
  });

  it('keeps a turn over the local context on Claude without asking JEV', async () => {
    let calls = 0;
    const d = await router(() => { calls++; return SIMPLE; }).decide(ctx([user('oi')], { rawByteLength: 300_000 }));
    assert.deepEqual([d.route, d.reason, calls], ['primary', 'escalated:context', 0]);
  });

  it('hands a tool_result back to the model whose tool_use id it answers', async () => {
    const r = router(() => SIMPLE);
    const inkling = await r.decide(ctx(toolTurn('toolu_jevink_call_1')));
    assert.deepEqual([inkling.route, inkling.reason], ['cheap', 'inkling:loop']);
    const agy = await r.decide(ctx(toolTurn('toolu_jev_abc')));
    assert.deepEqual([agy.route, agy.reason], ['free', 'inkling:loop']);
    const claude = await r.decide(ctx(toolTurn('toolu_01ABC')));
    assert.equal(claude.route, 'primary');
  });

  it('moves the local model\'s loop to Claude once it outgrows the context', async () => {
    const d = await router(() => SIMPLE).decide(ctx(toolTurn('toolu_jevink_call_1'), { rawByteLength: 300_000 }));
    assert.deepEqual([d.route, d.reason], ['primary', 'escalated:context']);
  });

  it('serves auxiliaries that fit locally and leaves compaction on Claude', async () => {
    const r = router(() => SIMPLE);
    const aux = await r.decide(ctx([user('título')], { requestClass: 'auxiliary' }));
    assert.deepEqual([aux.route, aux.reason], ['cheap', 'inkling:auxiliary']);
    const compaction = await r.decide(ctx([user('resuma')], { requestClass: 'compaction' }));
    assert.equal(compaction.route, 'primary');
  });

  it('refuses inkling-first without a local model configured', () => {
    assert.throws(() => loadConfig({ CLASSIFIER: 'heuristic', ROUTER_MODE: 'inkling-first' }), /inkling-first needs the local model/);
  });
});

const answer = (text: string): ProviderResult => ({
  kind: 'response',
  status: 200,
  headers: { 'content-type': 'application/json' },
  body: Readable.from([Buffer.from(JSON.stringify({ type: 'message', role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }))]),
});

async function serve(cheap: Provider, requestClass = 'main') {
  const config = loadConfig({
    CLASSIFIER: 'heuristic',
    ANTHROPIC_API_KEY: 'k',
    LOG_LEVEL: 'fatal',
    TELEMETRY_ENABLED: 'false',
    ROUTER_MODE: 'inkling-first',
    CHEAP_ROUTE: 'first',
    CHEAP_BASE_URL: 'http://127.0.0.1:1/v1',
    CHEAP_API_KEY: 'k',
    CHEAP_MODEL: 'inkling',
  });
  const rows: { routeReason: string; hops?: readonly { hop: string; failure: string }[] | null }[] = [];
  const app = buildServer({
    config,
    router: router(() => SIMPLE),
    providers: { primary: { name: 'anthropic', send: async () => answer('claude') }, cheap },
    telemetry: { record: (r: any) => rows.push(r), close: async () => {} },
  } as any);
  const res = await app.inject({
    method: 'POST',
    url: '/v1/messages',
    headers: { 'content-type': 'application/json', 'x-claude-code-session-id': 'S1', 'x-claude-code-request-class': requestClass },
    payload: { model: 'claude-opus-5-5', max_tokens: 64, messages: [user('oi')] },
  });
  await new Promise((r) => setTimeout(r, 20)); // telemetry records on socket close
  await app.close();
  return { res, rows };
}

describe('ROUTER_MODE=inkling-first: server', () => {
  it('relays the local model\'s answer', async () => {
    const { res } = await serve({ name: 'cheap', send: async () => answer('local') });
    assert.equal(res.headers['x-jev-route'], 'cheap; reason=inkling:turn');
    assert.match(res.body, /local/);
  });

  it('falls back to Claude, with the reason in x-jev-route and the failure in hops', async () => {
    const { res, rows } = await serve({ name: 'cheap', send: async () => ({ kind: 'unavailable', reason: 'HTTP 500: boom' }) });
    assert.equal(res.headers['x-jev-route'], 'primary; reason=escalated:inkling-failed');
    assert.match(res.body, /claude/);
    assert.deepEqual(rows[0]?.hops?.map((h) => `${h.hop}:${h.failure}`), ['cheap:HTTP 500']);
  });

  it('sends an auxiliary to Claude without queueing when the slot is busy', async () => {
    let sent = 0;
    const { res, rows } = await serve({ name: 'cheap', busy: async () => true, send: async () => { sent++; return answer('local'); } }, 'auxiliary');
    assert.equal(sent, 0);
    assert.equal(res.headers['x-jev-route'], 'primary; reason=escalated:inkling-failed');
    assert.deepEqual(rows[0]?.hops?.map((h) => `${h.hop}:${h.failure}`), ['cheap:skipped']);
  });
});
