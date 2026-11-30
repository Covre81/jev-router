import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { openTelemetryDb } from '../src/telemetry/db.js';
import { auditFailure, promptHash, type ExchangeContext } from '../src/telemetry/audit.js';
import { INSERT_ROUTER_LOG, insertParams, type NewRouterLog } from '../src/telemetry/schema.js';

// Regression (2026-11-30): upstream_failure kept only the last hop's code, so a turn that bounced
// cheap -> Flash -> Argon -> Claude showed one reason, the `not translatable` / HTTP 400 cause was lost,
// and the rows of one tool loop could not be grouped under the human request that started it.
describe('telemetry: hops, ttfb and turn_id', () => {
  const hops = [
    { hop: 'cheap', ms: 12, failure: 'skip-context', detail: 'skip-context: ~120000 tokens > 90000' },
    { hop: 'flash', ms: 5400, failure: 'other', detail: 'tool attempt: malformed jev_tool_use block' },
  ];

  it('round-trips through the migrated database', () => {
    const db = openTelemetryDb(':memory:');
    const row: NewRouterLog = { createdAt: new Date(), finalProvider: 'anthropic', routeReason: 'r', outcome: 'ok', latencyMs: 1, hops, ttfbMs: 830, turnId: 'abc' };
    db.prepare(INSERT_ROUTER_LOG).run(insertParams(row));
    const got = db.prepare('SELECT hops, ttfb_ms, turn_id FROM router_logs').get() as any;
    assert.deepEqual(JSON.parse(got.hops), hops);
    assert.equal(got.ttfb_ms, 830);
    assert.equal(got.turn_id, 'abc');
    // No failed hop: NULL, not '[]', so "hops IS NOT NULL" finds the bounced turns.
    db.prepare(INSERT_ROUTER_LOG).run(insertParams({ ...row, hops: [] }));
    assert.equal((db.prepare('SELECT hops FROM router_logs ORDER BY id DESC').get() as any).hops, null);
    db.close();
  });

  it('a tool_result continuation has no human_prompt_hash but keeps the turn_id of its request', () => {
    const rows: NewRouterLog[] = [];
    const sink = { record: (r: NewRouterLog) => void rows.push(r), close: async () => {} };
    const ctx: ExchangeContext = {
      startedAt: performance.now(), startedAtMs: Date.now(), humanText: undefined, turnText: 'rode os testes',
      requestClass: 'main', model: 'm', requestedModel: 'm', toolsOffered: 3, hops,
    };
    auditFailure(sink, { route: 'primary', reason: 'sticky', conversationKey: 'k' }, ctx, 'network: x');
    assert.equal(rows[0]!.humanPromptHash, null);
    assert.equal(rows[0]!.turnId, promptHash('rode os testes'));
    assert.deepEqual(rows[0]!.hops, hops);
    assert.equal(rows[0]!.ttfbMs, null);
  });
});
