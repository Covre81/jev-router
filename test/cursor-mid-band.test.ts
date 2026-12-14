import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ComplexityClassifier } from '../src/classifier/classifier.js';
import type { Tier } from '../src/domain/policy.js';
import { MessagesBody } from '../src/routing/messages-body.js';
import { Router, type RequestContext } from '../src/routing/router.js';
import { TtlLruStore } from '../src/routing/session-store.js';

// Non-coding mid-band: textOnly high, so isCodingTurn is false.
const MID = { simple: 0.3, standard: 0.4, structural: 0.3, textOnly: 0.9 };

function ctx(): RequestContext {
  return {
    body: MessagesBody.parse({ model: 'claude-opus-5-5', messages: [{ role: 'user', content: [{ type: 'text', text: 'explain' }] }] }),
    rawByteLength: 30_000,
    sessionId: 'S1',
    agentId: undefined,
    requestClass: 'main',
    contextCompacted: false,
  };
}

const mk = (cursorMidBand: boolean, cursorEnabled = true) =>
  new Router({ name: 's', classify: async () => MID } as ComplexityClassifier, new TtlLruStore<Tier>(100, 60_000), {
    policy: { minCheapProbability: 0.8, argonEnabled: true },
    primaryClasses: new Set(),
    classifierTimeoutMs: 1_000,
    classifierMaxChars: 4_000,
    cursorEnabled,
    cursorMidBand,
  });

describe('Cursor mid-band', () => {
  it('routes argon-scored non-coding turns to cursor', async () => {
    const dec = await mk(true).decide(ctx());
    assert.equal(dec.route, 'cursor');
    assert.equal(dec.reason, 'cursor:mid-band');
  });
  it('stays on argon when midBand is off', async () => {
    assert.equal((await mk(false).decide(ctx())).route, 'argon');
  });
  it('stays on argon when cursor is disabled', async () => {
    assert.equal((await mk(true, false).decide(ctx())).route, 'argon');
  });
});
