import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { renderGeminiPrompt } from '../src/providers/gemini/prompt.js';
import { loadConfig } from '../src/config.js';
import type { MessagesBody } from '../src/routing/messages-body.js';

// Regression (2026-11-30): agy keeps only the first ~187 KB of its input and drops the END, where the latest
// user message sits. A 361512-byte prompt lost its last line. The budget is in UTF-8 bytes because that is
// what agy cuts; Portuguese accents are 2 bytes each, so a char count lets an oversize prompt through.
describe('Gemini prompt budget counts UTF-8 bytes', () => {
  const body = (text: string): MessagesBody => ({ model: 'm', max_tokens: 10, messages: [
    { role: 'user', content: 'pergunta antiga' },
    { role: 'assistant', content: 'resposta antiga' },
    { role: 'user', content: text },
  ] } as MessagesBody);

  it('drops history when the prompt fits in chars but not in bytes', () => {
    const latest = 'ação '.repeat(150); // 750 chars, 1050 bytes
    const full = renderGeminiPrompt(body(latest), 1_000_000)!;
    const budget = Buffer.byteLength(full, 'utf8') - 1;
    assert.ok(full.length <= budget, 'a char count would have kept the whole prompt');
    const prompt = renderGeminiPrompt(body(latest), budget)!;
    assert.ok(prompt, 'the latest message alone fits');
    assert.ok(Buffer.byteLength(prompt, 'utf8') <= budget, `prompt is ${Buffer.byteLength(prompt, 'utf8')} bytes`);
    assert.ok(prompt.includes(latest.trim()), 'the latest user message is kept whole');
    assert.ok(!prompt.includes('pergunta antiga'), 'older history is what gets dropped');
  });

  it('declines when the latest message alone is over the byte budget', () => {
    assert.equal(renderGeminiPrompt(body('é'.repeat(1000)), 1500), undefined); // 1000 chars, 2000 bytes
  });

  // agy cuts the END of an oversize prompt, where the latest message sits: the request is repeated at the top.
  it('repeats the latest human request at the top, skipping tool_result-only turns, reminders and handoff', () => {
    const b = { model: 'm', max_tokens: 10, messages: [
      { role: 'user', content: '<system-reminder>lembrete</system-reminder>rode os testes do cheap' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: '555 pass' }, { type: 'text', text: '<session_handoff>h</session_handoff>' }] },
    ] } as unknown as MessagesBody;
    const prompt = renderGeminiPrompt(b, 1_000_000)!;
    const task = prompt.indexOf('REQUEST THAT STARTED');
    assert.ok(task >= 0 && task < prompt.indexOf('### User'), 'task section comes before the transcript');
    assert.match(prompt.slice(task, prompt.indexOf('### User')), /REQUEST THAT STARTED[^\n]*\nrode os testes do cheap\n\n$/);
  });

  it('defaults to 150_000, under the ~187 KB agy keeps', () => {
    const config = loadConfig({ CHEAP_API_KEY: 'test-key', CLASSIFIER: 'heuristic', GEMINI_TIER: 'on' });
    assert.equal(config.gemini?.maxPromptChars, 150_000);
  });
});
