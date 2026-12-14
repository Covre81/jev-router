import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ComplexityClassifier } from '../src/classifier/classifier.js';
import type { ComplexityDistribution } from '../src/domain/complexity.js';
import type { Tier } from '../src/domain/policy.js';
import { MessagesBody } from '../src/routing/messages-body.js';
import { Router, type RequestContext } from '../src/routing/router.js';
import { TtlLruStore } from '../src/routing/session-store.js';

const SIMPLE: ComplexityDistribution = { simple: 0.92, standard: 0.06, structural: 0.02 };
const MID: ComplexityDistribution = { simple: 0.3, standard: 0.4, structural: 0.3 };
const MID_CONFIDENT: ComplexityDistribution = { simple: 0.02, standard: 0.02, structural: 0.96 };

const user = (text: string) => ({ role: 'user', content: [{ type: 'text', text }] });
const asst = { role: 'assistant', content: [{ type: 'text', text: 'ok' }] };

function ctx(fresh = false): RequestContext {
  return {
    body: MessagesBody.parse({ model: 'claude-opus-5-5', messages: fresh ? [user('a')] : [user('a'), asst, user('b'), asst, user('c')] }),
    rawByteLength: 30_000,
    sessionId: 'S1',
    agentId: undefined,
    requestClass: 'main',
    contextCompacted: false,
  };
}

function setup(next: { d: ComplexityDistribution }) {
  const classifier: ComplexityClassifier = { name: 's', classify: async () => next.d };
  const router = new Router(classifier, new TtlLruStore<Tier>(100, 60_000), {
    policy: { minCheapProbability: 0.8, argonEnabled: true },
    primaryClasses: new Set(),
    classifierTimeoutMs: 1_000,
    classifierMaxChars: 4_000,
    cheapMinStickySections: 5,
    cheapEscalateMinConfidence: 0.95,
  });
  return router;
}

describe('cheap sticky sections', () => {
  it('holds cheap until minSections, then leaves on high confidence', async () => {
    const next = { d: SIMPLE };
    const router = setup(next);
    const first = await router.decide(ctx(true));
    assert.equal(first.route, 'free');
    next.d = MID_CONFIDENT;
    for (let i = 0; i < 4; i++) router.recordCheapSuccess(first);
    const held = await router.decide(ctx());
    assert.equal(held.route, 'free');
    assert.equal(held.reason, 'cheap:sticky');
    router.recordCheapSuccess(first);
    const left = await router.decide(ctx());
    assert.equal(left.route, 'argon');
    assert.equal(left.reason, 'cheap:escalate-confidence');
    assert.equal(router.cheapSections(first.conversationKey), 0);
  });

  it('holds mid-band scores below the confidence bar even after enough sections', async () => {
    const next = { d: SIMPLE };
    const router = setup(next);
    const first = await router.decide(ctx(true));
    for (let i = 0; i < 6; i++) router.recordCheapSuccess(first);
    next.d = MID;
    assert.equal((await router.decide(ctx())).reason, 'cheap:sticky');
  });

  it('hard risk always leaves to primary', async () => {
    const next = { d: SIMPLE };
    const router = setup(next);
    const first = await router.decide(ctx(true));
    next.d = { ...SIMPLE, risk: 0.99 } as ComplexityDistribution;
    router.recordCheapSuccess(first);
    const dec = await router.decide(ctx());
    assert.equal(dec.route, 'primary');
  });

  it('does not hold with 0 cheap successes (falls through to normal scoring)', async () => {
    const next = { d: SIMPLE };
    const router = setup(next);
    await router.decide(ctx(true));
    next.d = MID;
    const dec = await router.decide(ctx());
    assert.notEqual(dec.reason, 'cheap:sticky');
    assert.equal(dec.route, 'argon');
  });

  it('leaving cheap into Cursor mid-band keeps cheap:escalate-confidence visible', async () => {
    const next = { d: SIMPLE };
    const classifier: ComplexityClassifier = { name: 's', classify: async () => next.d };
    const router = new Router(classifier, new TtlLruStore<Tier>(100, 60_000), {
      policy: { minCheapProbability: 0.8, argonEnabled: true },
      primaryClasses: new Set(),
      classifierTimeoutMs: 1_000,
      classifierMaxChars: 4_000,
      cheapMinStickySections: 2,
      cursorEnabled: true,
      cursorMidBand: true,
    });
    const first = await router.decide(ctx(true));
    router.recordCheapSuccess(first);
    router.recordCheapSuccess(first);
    next.d = MID_CONFIDENT;
    const dec = await router.decide(ctx());
    assert.equal(dec.route, 'cursor');
    assert.equal(dec.reason, 'cheap:escalate-confidence');
  });
});
