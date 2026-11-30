import { Readable } from 'node:stream';
import { request } from 'undici';
import type { Provider, ProviderRequest, ProviderResult } from '../provider.js';
import { readSseData } from './sse.js';
import { estimateInputTokens } from '../../routing/messages-body.js';
import { NotTranslatableError, toChatCompletion } from './translate-request.js';
import { toAnthropicMessage, toAnthropicStream, TranslationError, withErrorEvent } from './translate-response.js';

export interface OpenAICompatibleOptions {
  /** e.g. https://api.groq.com/openai/v1 or https://openrouter.ai/api/v1 */
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly maxOutputTokens: number;
  readonly timeoutMs: number;
  /** Skip without calling the server when the request is estimated over this (server context minus margin). */
  readonly maxInputTokens?: number;
  /** Cap on the wait for the first byte; the wait itself grows with the prompt (prefill). */
  readonly firstByteMaxMs?: number;
  /** Longest gap between two body chunks once the answer started. */
  readonly idleTimeoutMs?: number;
}

// Measured on the P40 (2026-11-30): ~370-500 tok/s on small prompts; an 80k-token prompt took up to ~330 s.
const PREFILL_TOKENS_PER_S = 240;
const SLOTS_PROBE_MS = 2_000;
/** Ends the reason of a first-byte timeout that happened while another client held the slot. */
export const SLOT_BUSY_SUFFIX = ' (slot busy)';

/** First-byte wait for a prompt of `rawBytes`: prefill time plus 30 s, capped by `maxMs` and the total. */
export function cheapFirstByteMs(rawBytes: number, maxMs: number, totalMs: number): number {
  const prefillMs = (estimateInputTokens(rawBytes) / PREFILL_TOKENS_PER_S) * 1000 + 30_000;
  return Math.round(Math.min(prefillMs, maxMs, totalMs));
}

/**
 * Cheap provider: any OpenAI-compatible `/chat/completions` endpoint, wrapped
 * so the client still sees the Anthropic Messages wire format.
 *
 * Every failure before the first byte reaches the client is reported as
 * `unavailable` (never thrown), so the caller can fail over to the primary.
 */
export class OpenAICompatibleProvider implements Provider {
  readonly name: string;

  constructor(private readonly options: OpenAICompatibleOptions) {
    this.name = `openai-compatible:${new URL(options.baseUrl).host}`;
  }

  /**
   * llama-server's `/slots`: is any slot already processing? Any other server, an error or a slow answer
   * reads as "not busy", so a timeout then counts against the server.
   */
  private async slotBusy(signal: AbortSignal): Promise<boolean> {
    try {
      const res = await request(`${this.options.baseUrl.replace(/\/v1\/?$/, '')}/slots`, {
        headers: { authorization: `Bearer ${this.options.apiKey}` },
        signal: AbortSignal.any([signal, AbortSignal.timeout(SLOTS_PROBE_MS)]),
      });
      if (res.statusCode !== 200) {
        await res.body.dump();
        return false;
      }
      const slots = await res.body.json();
      return Array.isArray(slots) && slots.some((s) => (s as { is_processing?: unknown })?.is_processing === true);
    } catch {
      return false;
    }
  }

  async send(req: ProviderRequest): Promise<ProviderResult> {
    if (!req.body) return { kind: 'unavailable', reason: 'unparseable body' };
    const max = this.options.maxInputTokens;
    if (max !== undefined && req.rawBody) {
      const estimated = estimateInputTokens(req.rawBody.length);
      if (estimated > max) return { kind: 'unavailable', reason: `skip-context: ~${estimated} tokens > ${max}` };
    }

    let chat;
    try {
      chat = toChatCompletion(req.body, { model: this.options.model, maxOutputTokens: this.options.maxOutputTokens });
    } catch (err) {
      if (err instanceof NotTranslatableError) return { kind: 'unavailable', reason: `not translatable: ${err.message}` };
      throw err;
    }

    const total = this.options.timeoutMs;
    // llama-server answers headers at once and pings with SSE comments while it prefills (measured
    // 2026-11-30: headers at 0.5 s, first `:` at 30 s), so the deadlines run on `data:` events, not bytes.
    const firstByte = chat.stream
      ? cheapFirstByteMs(req.rawBody?.length ?? 0, this.options.firstByteMaxMs ?? total, total)
      : total; // a non-streamed answer only arrives after the whole generation: only the total applies
    const idle = this.options.idleTimeoutMs ?? total;
    // Asked before our request lands, so a busy slot is someone else's work, not our own prefill.
    const busy = chat.stream && (await this.slotBusy(req.signal)) ? SLOT_BUSY_SUFFIX : '';
    const deadline = new AbortController();
    let timedOut: string | undefined;
    let timer: NodeJS.Timeout | undefined;
    const arm = (ms: number, why: string) => {
      clearTimeout(timer);
      timer = setTimeout(() => { timedOut = why; deadline.abort(); }, ms);
      timer.unref();
    };
    const totalTimer = setTimeout(() => { timedOut = `timeout: total ${total} ms`; deadline.abort(); }, total);
    totalTimer.unref();
    const disarm = () => { clearTimeout(timer); clearTimeout(totalTimer); };
    arm(firstByte, `first-byte-timeout: ${firstByte} ms${busy}`);
    let res;
    try {
      res = await request(`${this.options.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.options.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify(chat),
        signal: AbortSignal.any([req.signal, deadline.signal]),
        headersTimeout: total,
        bodyTimeout: total,
      });
    } catch (err) {
      disarm();
      if (req.signal.aborted) throw err;
      if (timedOut) return { kind: 'unavailable', reason: timedOut };
      return { kind: 'unavailable', reason: `network: ${(err as Error).message}` };
    }
    if (!chat.stream) disarm();

    if (res.statusCode !== 200) {
      disarm();
      const detail = (await res.body.text()).slice(0, 300);
      return { kind: 'unavailable', reason: `HTTP ${res.statusCode}: ${detail}` };
    }

    if (!chat.stream) {
      try {
        const message = toAnthropicMessage(await res.body.json(), this.options.model);
        // A reasoning model can spend max_tokens thinking and answer nothing.
        if (message.content.length === 0) return { kind: 'unavailable', reason: `empty response (${message.stop_reason})` };
        return {
          kind: 'response',
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: Readable.from([JSON.stringify(message)]),
        };
      } catch (err) {
        if (err instanceof TranslationError || err instanceof SyntaxError) {
          return { kind: 'unavailable', reason: `bad response: ${err.message}` };
        }
        throw err;
      }
    }

    // Each `data:` event moves the deadline: the first ends the first-byte wait, the rest re-arm the idle one.
    async function* watched(source: AsyncIterable<string>): AsyncGenerator<string> {
      try {
        for await (const data of source) {
          arm(idle, `idle-timeout: ${idle} ms`);
          yield data;
        }
      } finally {
        disarm();
      }
    }
    const events = withErrorEvent(toAnthropicStream(watched(readSseData(res.body)), this.options.model), () => {
      if (!req.signal.aborted) req.onStreamFailure?.();
    });
    // ponytail: hold events until the first content block, so a reasoning-only answer
    // fails over before the client sees a byte; after that, text streams live as before.
    // No content block before message_delta, an error event or the end = nothing for the client.
    const it = events[Symbol.asyncIterator]();
    const head: string[] = [];
    let hasContent = false;
    for (let next = await it.next(); !next.done; next = await it.next()) {
      head.push(next.value);
      if (next.value.startsWith('event: content_block_start')) {
        hasContent = true;
        break;
      }
      if (next.value.startsWith('event: message_delta') || next.value.startsWith('event: error')) break;
    }
    if (!hasContent) {
      await it.return(undefined);
      const error = head.find((e) => e.startsWith('event: error'));
      const detail = error ? (JSON.parse(error.slice(error.indexOf('data: ') + 6)) as { error: { message: string } }).error.message : '';
      if (timedOut) return { kind: 'unavailable', reason: timedOut };
      return { kind: 'unavailable', reason: error ? `stream failed before content: ${detail}` : 'empty response (stream)' };
    }
    async function* replay(): AsyncGenerator<string> {
      yield* head;
      for (let next = await it.next(); !next.done; next = await it.next()) yield next.value;
    }
    return {
      kind: 'response',
      status: 200,
      headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
      body: Readable.from(replay()),
    };
  }
}
