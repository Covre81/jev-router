import assert from 'node:assert/strict';
import { it } from 'node:test';
import { openTelemetryDb } from '../src/telemetry/db.js';
import { SqliteTelemetry } from '../src/telemetry/recorder.js';
import type { NewRouterLog } from '../src/telemetry/schema.js';
import { cheapShare } from '../src/telemetry/statusline.js';

// Regression: `today N/M cheap` counted only the local Ollama hop ('openai'),
// so Flash/Argon ('gemini') and Cursor turns left N stuck at 0.
it('counts every turn served off Claude (Ollama, Gemini, Cursor) as cheap', () => {
  const db = openTelemetryDb(':memory:');
  const sink = new SqliteTelemetry(db);
  const row = (finalProvider: NewRouterLog['finalProvider'], outcome: NewRouterLog['outcome'] = 'ok'): NewRouterLog => ({
    createdAt: new Date(),
    sessionId: 's:main',
    requestClass: 'main',
    humanPromptHash: 'h',
    finalProvider,
    routeReason: 'classified',
    outcome,
    httpStatus: 200,
    latencyMs: 10,
  });
  for (const p of ['openai', 'gemini', 'cursor', 'anthropic'] as const) sink.record(row(p));
  sink.record(row('gemini', 'stream_error'));
  sink.flush();
  assert.deepEqual({ ...cheapShare(db, new Date(0)) }, { cheap: 3, total: 5 });
  db.close();
});
