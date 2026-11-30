import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { anthropicResponseFromCliText } from '../src/providers/gemini/provider.js';

const usage = { inputTokens: 10, outputTokens: 5 };
const respond = (rawText: string, allowedTools?: readonly string[]) =>
  anthropicResponseFromCliText({ rawText, usage, model: 'gemini-4-hydrogen-high', stream: false, ...(allowedTools ? { allowedTools } : {}) });

async function bodyJson(res: Awaited<ReturnType<typeof respond>>): Promise<any> {
  assert.equal(res.kind, 'response');
  if (res.kind !== 'response') throw new Error('unreachable');
  let s = '';
  for await (const chunk of res.body) s += chunk.toString();
  return JSON.parse(s);
}

describe('CLI tiers: fake or broken tool calls fail the hop instead of ending the turn as text', () => {
  // Regression (2026-11-29): the agy-served turn printed this block as text. `\x27` is not a JSON escape, so
  // JSON.parse failed, the block stayed in the answer, nothing ran, and the session bounced between providers.
  const realBroken = String.raw`<jev_tool_use>{"name": "Bash", "input": {"command": "python3 -c 'import sqlite3; print(1) WHERE path NOT LIKE \x27_lint/%\x27'", "description": "Lê as páginas"}}</jev_tool_use>`;

  it('a <jev_tool_use> block that does not parse is a failure', () => {
    const res = respond(realBroken);
    assert.equal(res.kind, 'unavailable');
    if (res.kind === 'unavailable') assert.match(res.reason, /^tool attempt: malformed/);
  });

  it('a well-formed <jev_tool_use> block still becomes a real tool_use', async () => {
    const json = await bodyJson(respond('<jev_tool_use>{"name": "Bash", "input": {"command": "ls"}}</jev_tool_use>', ['Bash', 'Read']));
    assert.equal(json.stop_reason, 'tool_use');
    assert.equal(json.content.at(-1).type, 'tool_use');
    assert.equal(json.content.at(-1).name, 'Bash');
  });

  it('mimicking the transcript rendering of a tool call is a failure', () => {
    for (const text of [
      'Vou rodar.\n[assistant called tool Bash with input: {"command":"ls"}]',
      'Resultado:\n[tool result: 536 pass, 0 fail]',
      'Vou ler.\n<function_calls>\n<invoke name="Read"><parameter name="file_path">/a</parameter></invoke>\n</function_calls>',
      '<invoke name="Bash">ls</invoke>',
    ]) {
      const res = respond(text);
      assert.equal(res.kind, 'unavailable', text);
      if (res.kind === 'unavailable') assert.match(res.reason, /^tool attempt: /);
    }
  });

  it('a tool name the client did not offer is a failure', () => {
    const res = respond('<jev_tool_use>{"name": "run_command", "input": {"cmd": "ls"}}</jev_tool_use>', ['Bash', 'Read']);
    assert.equal(res.kind, 'unavailable');
    if (res.kind === 'unavailable') assert.match(res.reason, /^tool attempt: unknown tool run_command/);
  });

  it('without a tools list, any well-formed name is accepted (no regression for tool-less requests)', async () => {
    const json = await bodyJson(respond('<jev_tool_use>{"name": "Bash", "input": {}}</jev_tool_use>'));
    assert.equal(json.stop_reason, 'tool_use');
  });

  it('mentioning <invoke> mid-sentence is not a tool attempt', async () => {
    const json = await bodyJson(respond('O formato antigo usava <invoke name="X"> dentro do texto.', ['Bash']));
    assert.equal(json.stop_reason, 'end_turn');
  });

  // Regression (2026-11-30): the two transcript markers were not anchored to the line start, so an answer that
  // merely quoted them (this repository documents them) lost its hop and escalated a tier.
  it('quoting a transcript marker mid-sentence is not a tool attempt', async () => {
    for (const text of ['O parser rejeita linhas como `[tool result: x]` no meio do texto.', 'Escreve [assistant called tool Bash] no log.']) {
      const json = await bodyJson(respond(text, ['Bash']));
      assert.equal(json.stop_reason, 'end_turn', text);
    }
  });

  it('a plain Markdown answer passes untouched', async () => {
    const json = await bodyJson(respond('A rota cheap respondeu em 3 s.\n\n- item 1\n- item 2', ['Bash']));
    assert.equal(json.stop_reason, 'end_turn');
    assert.equal(json.content[0].text, 'A rota cheap respondeu em 3 s.\n\n- item 1\n- item 2');
  });
});
