import { createHash, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type { Dispatcher } from 'undici';
import type { BuildInfo } from '../build-info.js';
import { resolveAgyClaudeModel, type Config } from '../config.js';
import {
  hardRiskVeto,
  selectArgonProfile,
  bumpArgonProfile,
  type ArgonProfile,
  type EscalationReason,
  type PrimaryProfile,
  type Route,
  type Tier,
} from '../domain/policy.js';
import type { Provider, ProviderRequest, ProviderResult } from '../providers/provider.js';
import type { QuotaStore } from '../quota.js';
import { ModelQuotaState, QUOTA_DEFAULT_COOLDOWN_MS } from '../providers/quota-state.js';
import { buildTransitionHandoff, withTransitionHandoff } from '../context/transition-handoff.js';
import { CircuitBreaker } from '../providers/breaker.js';
import { SLOT_BUSY_SUFFIX } from '../providers/openai/provider.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { hasImageDocumentOrToolChoice, lastHumanText, latestHumanText, parseMessagesBody, reactionOf, type MessagesBody } from '../routing/messages-body.js';
import type { HopFailure } from '../telemetry/schema.js';
import { withPrimaryProfile } from '../routing/primary-profile.js';
import type { RouteDecision, RouteReason, Router } from '../routing/router.js';
import { auditExchange, auditFailure, type ExchangeContext } from '../telemetry/audit.js';
import { noopTelemetry, type TelemetrySink } from '../telemetry/recorder.js';
import { forwardableHeaders, presentedCredential, single } from './headers.js';

export interface ServerDeps {
  readonly config: Config;
  readonly router: Router;
  readonly providers: {
    readonly primary: Provider;
    readonly gemini?: Provider | undefined;
    readonly cursor?: Provider | undefined;
    /** Local Ollama fallback: only tried when Flash (Gemini) is busy/unhealthy/unavailable. */
    readonly cheap?: Provider | undefined;
  };
  readonly telemetry?: TelemetrySink;
  readonly build?: BuildInfo;
  readonly quota?: QuotaStore;
  readonly quotaState?: ModelQuotaState;
  readonly geminiBreaker?: import('../providers/breaker.js').CircuitBreaker;
  readonly argonBreaker?: import('../providers/breaker.js').CircuitBreaker;
  readonly cursorBreaker?: import('../providers/breaker.js').CircuitBreaker;
  /** Breaker for the local model; built with 3 failures / 5 min / 1 call when omitted. */
  readonly cheapBreaker?: import('../providers/breaker.js').CircuitBreaker;
  /** Log destination override (tests capture hop logs); default is stdout. */
  readonly logStream?: NodeJS.WritableStream;
  readonly timeouts?: {
    readonly firstByteMs?: number;
    readonly idleMs?: number;
    readonly keepaliveIntervalMs?: number;
  };
}

/** Primary statuses that mean "no quota/capacity right now" (opt-in failover). */
const PRIMARY_RATE_LIMITED = new Set([429, 529]);
/** Longest `retry-after` worth waiting out before failing over: the client is blocked meanwhile. */
const RETRY_AFTER_MAX_MS = 10_000;

/**
 * How long a 429/529 asks us to wait, when that is short enough to be worth it. A 429 without the
 * header (the spend-limit one) or with a long wait is not retried.
 */
export function retryAfterMs(headers: Readonly<Record<string, string | string[] | undefined>>): number | undefined {
  const raw = headers['retry-after'];
  const seconds = Number(Array.isArray(raw) ? raw[0] : raw);
  const ms = seconds * 1000;
  return Number.isFinite(ms) && ms > 0 && ms <= RETRY_AFTER_MAX_MS ? ms : undefined;
}

function anthropicError(type: string, message: string) {
  return { type: 'error', error: { type, message } };
}

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

async function collectBodyBuffer(body: Readable | AsyncIterable<Buffer | string | Uint8Array>): Promise<Buffer> {
  if (typeof (body as any).toArray === 'function') {
    const arr = await (body as any).toArray();
    return Buffer.concat(arr.map((c: any) => (typeof c === 'string' ? Buffer.from(c) : Buffer.from(c))));
  }
  const chunks: Buffer[] = [];
  for await (const chunk of body) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

let lastQuotaHeaderNamesStr: string | undefined;
let loggedNoQuotaHeaders = false;

export function rateLimitHeaderNames(headers: Record<string, string | string[]>): string[] {
  return Object.keys(headers)
    .filter((k) => k.toLowerCase().startsWith('anthropic-ratelimit'))
    .sort();
}

export function isQuotaProbe(body: MessagesBody | undefined): boolean {
  return typeof body?.max_tokens === 'number' && body.max_tokens <= 1;
}

/** Consecutive first-byte timeouts behind a busy slot that open the cheap breaker (the slot is stuck). */
const CHEAP_BUSY_STRIKES = 3;
const CHEAP_BUSY_COOLDOWN_MS = 300_000;

/** Failure codes that point at the `agy` process or network rather than at one model. */
const AGY_UNWELL: ReadonlySet<string> = new Set(['timeout', 'first-byte-timeout', 'idle-timeout', 'network']);

export function failureCode(reason: string): string {
  if (reason.startsWith('HTTP ')) {
    const match = reason.match(/^HTTP \d{3}/);
    if (match) return match[0];
  }
  const low = reason.toLowerCase();
  // First: the tool name after it may contain "empty" or "timeout".
  if (low.startsWith('tool attempt')) return 'tool-attempt';
  if (low.startsWith('quota')) return 'quota';
  if (low.includes('first-byte-timeout')) return 'first-byte-timeout';
  if (low.includes('idle-timeout')) return 'idle-timeout';
  if (low.includes('empty')) return 'empty';
  if (low.startsWith('exit')) return 'exit';
  if (low.includes('timeout') || low.includes('deadline')) return 'timeout';
  if (low.startsWith('network:')) return 'network';
  if (low.startsWith('not translatable')) return 'not translatable';
  if (low.startsWith('bad response')) return 'bad response';
  if (low === 'aborted') return 'aborted';
  if (low.startsWith('skip-context')) return 'skip-context';
  if (low.startsWith('skipped')) return 'skipped';
  return 'other';
}

/**
 * Breaker outcome of a failed cheap hop. An input the local model cannot take (an image in the history,
 * a prompt over its context) says nothing about the server's health, so it must not open the breaker.
 */
export function cheapHopOutcome(reason: string): 'neutral' | 'failure' {
  if (reason.startsWith('not translatable') || reason === 'aborted' || reason.startsWith('skip-context')) return 'neutral';
  // The single slot is shared with other clients: waiting behind their prefill says nothing about the server's
  // health. A timeout on an idle slot does: that is a hung server.
  if (reason.startsWith('first-byte-timeout') && reason.endsWith(SLOT_BUSY_SUFFIX)) return 'neutral';
  if (reason.startsWith('HTTP 400') && reason.includes('exceed_context_size')) return 'neutral';
  return 'failure';
}

class StreamKeepAlive {
  private timer: NodeJS.Timeout | undefined;
  private headersFlushed = false;

  constructor(
    private readonly reply: FastifyReply,
    private readonly intervalMs: number,
  ) {}

  start() {
    this.timer = setInterval(() => {
      this.sendPing();
    }, this.intervalMs);
  }

  sendPing() {
    if (this.reply.raw.destroyed || this.reply.raw.writableEnded) {
      this.stop();
      return;
    }
    if (!this.headersFlushed) {
      this.headersFlushed = true;
      this.reply.raw.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
    }
    this.reply.raw.write('event: ping\ndata: {"type": "ping"}\n\n');
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  didSendHeaders(): boolean {
    return this.headersFlushed || this.reply.raw.headersSent;
  }
}

export function buildServer({
  config,
  router,
  providers,
  telemetry = noopTelemetry,
  build,
  quota,
  quotaState: injectedQuotaState,
  geminiBreaker,
  argonBreaker,
  cursorBreaker,
  cheapBreaker: cheapBreakerOption,
  logStream,
  timeouts,
}: ServerDeps): FastifyInstance {
  // ponytail: same defaults as the Gemini breaker (3 failures, 5 min, one call at a time); env knobs when needed.
  // A dead or hung local Ollama then costs at most 3 timeouts instead of one per free turn.
  const cheapBreaker = cheapBreakerOption ?? (providers.cheap ? new CircuitBreaker(3, 300_000, 1) : undefined);
  // A first-byte timeout behind a busy slot is neutral, but a slot that stays busy is a stuck server too:
  // CHEAP_BUSY_STRIKES in a row open the breaker.
  let busyTimeouts = 0;
  const startedAt = new Date().toISOString();

  const app = Fastify({
    logger: logStream ? { level: config.logLevel, stream: logStream } : { level: config.logLevel },
    bodyLimit: config.bodyLimitBytes,
    exposeHeadRoutes: false,
  });

  const quotaState = injectedQuotaState ?? new ModelQuotaState(() => Date.now(), app.log);

  let cursorConsecutiveFirstByteTimeouts = 0;
  let loggedCursorHang = false;

  const sendPrimary = async (req: ProviderRequest): Promise<ProviderResult> => {
    const result = await providers.primary.send(req);
    if (result.kind === 'response') {
      quota?.observe(result.headers);
      if (config.telemetry?.diagnostics && req.url.startsWith('/v1/messages')) {
        try {
          const names = rateLimitHeaderNames(result.headers);
          if (names.length > 0) {
            const namesStr = names.join(',');
            if (namesStr !== lastQuotaHeaderNamesStr) {
              lastQuotaHeaderNamesStr = namesStr;
              app.log.info({ quotaHeaderNames: names }, 'anthropic rate-limit headers seen');
            }
          } else if (result.status >= 200 && result.status < 300) {
            if (!loggedNoQuotaHeaders) {
              loggedNoQuotaHeaders = true;
              app.log.info('no anthropic-ratelimit headers on responses');
            }
          }
        } catch (err) {}
      }
    }
    return result;
  };

  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

  const proxyToken = config.primary.authMode === 'inject' ? config.proxyAuthToken : undefined;
  if (proxyToken) {
    app.addHook('onRequest', async (req, reply) => {
      if (req.url === '/healthz' || req.url.startsWith('/route/')) return;
      const presented = presentedCredential(req.headers);
      if (!presented || !sameSecret(presented, proxyToken)) {
        return reply.code(401).send(anthropicError('authentication_error', 'invalid proxy token'));
      }
    });
  }

  app.get('/healthz', async () => {
    const knownModels = [
      config.gemini?.model ?? 'gemini-4-hydrogen-low',
      config.argon.modelLow,
      config.argon.modelMedium,
      config.argon.modelHigh,
      resolveAgyClaudeModel('claude-sonnet-5-5-low', config.agyClaude?.modelMap),
      resolveAgyClaudeModel('claude-sonnet-5-5-medium', config.agyClaude?.modelMap),
      resolveAgyClaudeModel('claude-sonnet-5-5-high', config.agyClaude?.modelMap),
      resolveAgyClaudeModel('claude-opus-5-5-high', config.agyClaude?.modelMap),
      'cursor',
    ];
    return {
      ok: true,
      sha: build?.sha ?? null,
      builtAt: build?.builtAt ?? null,
      startedAt,
      pid: process.pid,
      quota: quota?.current() ? { ...quota.current(), level: quota.level() } : null,
      gemini: config.gemini ? { model: config.gemini.model, breaker: geminiBreaker?.state, inFlight: geminiBreaker?.inFlight } : null,
      argon: config.argon.enabled ? { breaker: argonBreaker?.state, inFlight: argonBreaker?.inFlight } : null,
      cursor: config.cursor ? { model: config.cursor.model, breaker: cursorBreaker?.state, inFlight: cursorBreaker?.inFlight } : null,
      cheap: config.cheap ? { model: config.cheap.model, position: config.cheap.position, breaker: cheapBreaker?.state, inFlight: cheapBreaker?.inFlight } : null,
      models: quotaState.snapshot(knownModels),
    };
  });

  const lastRoutes = new Map<string, { route: string; reason: string; at: string }>();
  app.get<{ Params: { session: string } }>('/route/:session', async (req, reply) => {
    const last = lastRoutes.get(`${req.params.session}:main`);
    return last ?? reply.code(404).send({ error: 'no decision for this session' });
  });

  app.post('/v1/messages', handleMessages);
  app.all('*', async (req, reply) => relay(reply, await sendPrimary(providerRequest(req, reply))));

  async function handleMessages(req: FastifyRequest, reply: FastifyReply) {
    const startedAt = performance.now();
    const startedAtMs = Date.now();
    const base = providerRequest(req, reply);
    if (!base.body || !base.rawBody) return relay(reply, await sendPrimary(base));

    const isStreaming = (base.body as { stream?: boolean }).stream === true;
    const keepaliveInterval = timeouts?.keepaliveIntervalMs ?? config.timeouts?.keepaliveIntervalMs ?? 15_000;
    const keepAlive = isStreaming ? new StreamKeepAlive(reply, keepaliveInterval) : null;
    if (keepAlive) keepAlive.start();

    const context = {
      body: base.body,
      rawByteLength: base.rawBody.length,
      sessionId: single(req.headers, 'x-claude-code-session-id'),
      agentId: single(req.headers, 'x-claude-code-agent-id'),
      requestClass: single(req.headers, 'x-claude-code-request-class'),
      contextCompacted: single(req.headers, 'x-claude-code-context-compacted') !== undefined,
    };
    const decision = await router.decide(context);

    let activeBase = base;
    if (decision.modelTransition && decision.previousTier && decision.tier && decision.tier !== 'primary' && base.body) {
      try {
        const handoffBlock = await buildTransitionHandoff({
          body: base.body,
          previousTier: decision.previousTier,
          currentTier: decision.tier,
        });
        const handoffBody = withTransitionHandoff(base.body, handoffBlock);
        activeBase = {
          ...base,
          body: handoffBody,
          rawBody: Buffer.from(JSON.stringify(handoffBody)),
        };
        req.log.info(
          { conversation: decision.conversationKey, from: decision.previousTier, to: decision.tier },
          'model transition handoff injected',
        );
      } catch (err) {
        req.log.warn({ err, conversation: decision.conversationKey }, 'model transition handoff failed');
      }
    }

    let upstreamFailureState: { failure?: string; status?: number; rateLimitHeaders?: string } | undefined;

    const hops: HopFailure[] = [];
    const logHopFailure = (hop: 'flash' | 'argon' | 'agy-claude' | 'cursor' | 'claude' | 'cheap', rawReason: string, durationMs: number) => {
      const entry = { hop, ms: Math.round(durationMs), failure: failureCode(rawReason), detail: rawReason.slice(0, 200) };
      hops.push(entry);
      req.log.warn({ hop, reason: entry.failure, detail: entry.detail, ms: entry.ms }, 'hop failed');
    };

    const exchange = (route: Route, modelOverride?: string, effortOverride?: string): ExchangeContext => {
      let diagnostics: ExchangeContext['diagnostics'];
      if (config.telemetry?.diagnostics) {
        try {
          const body = base.body!;
          const stringify = (v: unknown) => (v !== undefined ? JSON.stringify(v) : undefined);
          const hash16 = (s: string | undefined) => (s ? createHash('sha256').update(s).digest('hex').slice(0, 16) : undefined);
          const sysStr = stringify(body.system);
          const toolsStr = stringify(body['tools']);
          const ccCompaction = single(req.headers, 'x-claude-code-compaction');
          const ccContextCompacted = single(req.headers, 'x-claude-code-context-compacted');
          const compaction = ccCompaction ?? (ccContextCompacted ? `context-compacted:${ccContextCompacted}` : undefined);

          diagnostics = {
            ccSessionId: single(req.headers, 'x-claude-code-session-id'),
            agentType: single(req.headers, 'x-claude-code-agent-type'),
            promptId: single(req.headers, 'x-claude-code-prompt-id'),
            compaction,
            systemHash: hash16(sysStr),
            toolsHash: hash16(toolsStr),
            systemChars: sysStr?.length,
            toolsChars: toolsStr?.length,
            maxTokens: typeof body.max_tokens === 'number' ? body.max_tokens : undefined,
            thinkingType: typeof body['thinking'] === 'object' && body['thinking'] ? (body['thinking'] as any).type : undefined,
            thinkingBudget: typeof body['thinking'] === 'object' && body['thinking'] ? (body['thinking'] as any).budget_tokens : undefined,
          };
        } catch (err) {
          req.log.warn({ err }, 'diagnostics capture failed');
        }
      }
      return {
        startedAt,
        startedAtMs,
        humanText: latestHumanText(base.body!),
        requestClass: single(req.headers, 'x-claude-code-request-class'),
        model:
          route === 'primary'
            ? (modelOverride ?? base.body!.model)
            : route === 'free' || route === 'gemini'
              ? (modelOverride ?? config.gemini?.model ?? 'gemini-4-hydrogen-low')
              : route === 'argon'
                ? (modelOverride ?? config.argon.modelMedium)
                : (modelOverride ?? config.cursor?.model ?? 'auto'),
        requestedModel: base.body!.model,
        effort:
          effortOverride ??
          (route === 'primary' ? (base.body!['output_config'] as { effort?: string } | undefined)?.effort : undefined),
        toolsOffered: Array.isArray(base.body!['tools']) ? base.body!['tools'].length : 0,
        reaction: reactionOf(base.body!),
        quotaUtilization: quota?.current()?.utilization,
        diagnostics,
        upstream: upstreamFailureState,
        hops,
        turnText: lastHumanText(base.body!),
      };
    };

    const tryCursor = async (
      r: ProviderRequest,
    ): Promise<
      | { kind: 'response'; result: ProviderResult }
      | { kind: 'quota'; resetAt: number }
      | { kind: 'skipped' }
      | { kind: 'failed'; reason: string }
    > => {
      const provider = providers.cursor;
      const breaker = cursorBreaker;
      if (!provider || !breaker || breaker.state === 'open') return { kind: 'skipped' };
      if (!quotaState.isAvailable('cursor')) return { kind: 'quota', resetAt: 0 };
      if (!breaker.acquire()) return { kind: 'skipped' };
      const hopStart = performance.now();
      let outcome: 'success' | 'failure' | 'neutral' = 'failure';
      try {
        let res: ProviderResult;
        try {
          res = await provider.send(r);
        } catch (err) {
          const rawReason = err instanceof Error ? err.message : String(err);
          logHopFailure('cursor', rawReason, performance.now() - hopStart);
          upstreamFailureState = { failure: failureCode(rawReason) };
          if (rawReason.includes('first-byte-timeout')) {
            cursorConsecutiveFirstByteTimeouts++;
            const maxFailures = config.cursor?.breakerFailures ?? 3;
            if (cursorConsecutiveFirstByteTimeouts >= maxFailures) {
              const hangCooldown = config.cursor?.hangCooldownMs ?? 3_600_000;
              cursorBreaker?.forceOpen(hangCooldown);
              if (!loggedCursorHang) {
                loggedCursorHang = true;
                req.log.warn('cursor disabled: repeated first-byte timeouts (check auth/session: scheduled task S4U?)');
              }
            }
          }
          return { kind: 'failed', reason: rawReason };
        }
        if (res.kind === 'response') {
          outcome = 'success';
          cursorConsecutiveFirstByteTimeouts = 0;
          loggedCursorHang = false;
          return { kind: 'response', result: res };
        }
        if (res.quota || res.reason === 'quota' || res.reason.startsWith('quota')) {
          outcome = 'neutral';
          const resetAt = res.quota?.resetAt ?? (Date.now() + QUOTA_DEFAULT_COOLDOWN_MS);
          quotaState.markExhausted('cursor', resetAt, res.reason);
          logHopFailure('cursor', 'quota', performance.now() - hopStart);
          return { kind: 'quota', resetAt };
        }
        const isRoutingMiss = res.reason === 'model asked for tools' || res.reason.startsWith('tool attempt:');
        const overBudget = res.reason === 'transcript budget exceeded';
        if (res.reason === 'aborted' || isRoutingMiss || overBudget) outcome = 'neutral';
        logHopFailure('cursor', res.reason, performance.now() - hopStart);
        upstreamFailureState = { failure: failureCode(res.reason) };
        const statusMatch = res.reason.match(/^HTTP (\d+)/);
        if (statusMatch && statusMatch[1]) upstreamFailureState.status = parseInt(statusMatch[1], 10);
        if (res.reason.includes('first-byte-timeout')) {
          cursorConsecutiveFirstByteTimeouts++;
          const maxFailures = config.cursor?.breakerFailures ?? 3;
          if (cursorConsecutiveFirstByteTimeouts >= maxFailures) {
            const hangCooldown = config.cursor?.hangCooldownMs ?? 3_600_000;
            cursorBreaker?.forceOpen(hangCooldown);
            if (!loggedCursorHang) {
              loggedCursorHang = true;
              req.log.warn('cursor disabled: repeated first-byte timeouts (check auth/session: scheduled task S4U?)');
            }
          }
        }
        return { kind: 'failed', reason: res.reason };
      } finally {
        breaker.release(outcome);
      }
    };

    type FlashResult =
      | { kind: 'response'; result: ProviderResult }
      | { kind: 'quota'; resetAt: number }
      | { kind: 'skipped'; reason: 'skipped:gemini-busy' | 'skipped:gemini-unhealthy' }
      | { kind: 'failed'; reason: 'failover:gemini-unavailable' };

    const tryFlash = async (r: ProviderRequest, textModel?: string): Promise<FlashResult> => {
      const flashModel = textModel ?? config.gemini?.model ?? 'gemini-4-hydrogen-low';
      if (!quotaState.isAvailable(flashModel)) {
        return { kind: 'quota', resetAt: 0 };
      }
      const provider = providers.gemini;
      const breaker = geminiBreaker;
      if (!provider || !breaker || breaker.state === 'open') {
        upstreamFailureState = { failure: 'skipped' };
        return { kind: 'skipped', reason: 'skipped:gemini-unhealthy' };
      }
      if (!breaker.acquire()) {
        upstreamFailureState = { failure: 'skipped' };
        return { kind: 'skipped', reason: 'skipped:gemini-busy' };
      }
      const hopStart = performance.now();
      let outcome: 'success' | 'failure' | 'neutral' = 'failure';
      try {
        let res: ProviderResult;
        try {
          res = await provider.send(textModel ? { ...r, modelOverride: textModel } : r);
        } catch (err) {
          const rawReason = err instanceof Error ? err.message : String(err);
          logHopFailure('flash', rawReason, performance.now() - hopStart);
          upstreamFailureState = { failure: failureCode(rawReason) };
          return { kind: 'failed', reason: 'failover:gemini-unavailable' };
        }
        if (res.kind === 'response') {
          outcome = 'success';
          return { kind: 'response', result: res };
        }
        if (res.quota || res.reason === 'quota' || res.reason.startsWith('quota')) {
          outcome = 'neutral';
          const resetAt = res.quota?.resetAt ?? (Date.now() + QUOTA_DEFAULT_COOLDOWN_MS);
          quotaState.markExhausted(flashModel, resetAt, res.reason);
          logHopFailure('flash', 'quota', performance.now() - hopStart);
          return { kind: 'quota', resetAt };
        }
        const isRoutingMiss = res.reason === 'model asked for tools' || res.reason.startsWith('tool attempt:');
        const overBudget = res.reason === 'transcript budget exceeded';
        if (res.reason === 'aborted' || isRoutingMiss || overBudget) outcome = 'neutral';
        logHopFailure('flash', res.reason, performance.now() - hopStart);
        upstreamFailureState = { failure: failureCode(res.reason) };
        const statusMatch = res.reason.match(/^HTTP (\d+)/);
        if (statusMatch && statusMatch[1]) upstreamFailureState.status = parseInt(statusMatch[1], 10);
        return { kind: 'failed', reason: 'failover:gemini-unavailable' };
      } finally {
        breaker.release(outcome);
      }
    };

    /**
     * Local Ollama fallback: tried once, only after Flash itself gave up
     * (busy/unhealthy/unavailable). Never retried, never bumped — on failure
     * the existing Argon/Claude cascade below still runs unchanged.
     */
    const tryCheap = async (r: ProviderRequest): Promise<{ kind: 'response'; result: ProviderResult } | { kind: 'failed' }> => {
      const provider = providers.cheap;
      // Open or busy breaker: skip at once (no cheap:* failure recorded, nothing was tried).
      if (!provider || !cheapBreaker?.acquire()) return { kind: 'failed' };
      const hopStart = performance.now();
      let res: ProviderResult;
      let outcome: 'success' | 'failure' | 'neutral' = 'failure';
      // The `cheap:` prefix keeps this hop's failure apart from Flash's in upstream_failure;
      // route_reason stays Flash's (it drives Gemini-skip stats and the Claude escalation).
      // ponytail: a later hop that also fails (Argon) overwrites it, last failure wins as for every hop.
      const failed = (reason: string) => {
        logHopFailure('cheap', reason, performance.now() - hopStart);
        upstreamFailureState = { failure: `cheap:${failureCode(reason)}` };
        return { kind: 'failed' as const };
      };
      try {
        try {
          res = await provider.send(r);
        } catch (err) {
          if (r.signal.aborted) outcome = 'neutral'; // the client left; the server may be fine
          return failed(err instanceof Error ? err.message : String(err));
        }
        if (res.kind !== 'response') {
          outcome = cheapHopOutcome(res.reason);
          if (res.reason.endsWith(SLOT_BUSY_SUFFIX) && ++busyTimeouts >= CHEAP_BUSY_STRIKES) {
            cheapBreaker.forceOpen(CHEAP_BUSY_COOLDOWN_MS);
            busyTimeouts = 0;
          }
          return failed(res.reason);
        }
        outcome = 'success';
        busyTimeouts = 0;
        return { kind: 'response', result: res };
      } finally {
        cheapBreaker.release(outcome);
      }
    };

    const getArgonModel = (profile: ArgonProfile): string => {
      if (profile === 'low') return config.argon.modelLow;
      if (profile === 'high') return config.argon.modelHigh;
      return config.argon.modelMedium;
    };

    type ArgonResult =
      | { kind: 'response'; result: ProviderResult }
      | { kind: 'quota'; resetAt: number }
      | { kind: 'skipped' }
      | { kind: 'failed'; reason: string };

    const tryArgon = async (
      profile: ArgonProfile,
      r: ProviderRequest,
    ): Promise<ArgonResult> => {
      const model = getArgonModel(profile);
      if (!quotaState.isAvailable(model)) {
        return { kind: 'quota', resetAt: 0 };
      }
      const provider = providers.gemini;
      const breaker = argonBreaker ?? geminiBreaker;
      if (!config.argon.enabled || !provider || !breaker || breaker.state === 'open') {
        return { kind: 'skipped' };
      }
      if (!breaker.acquire()) {
        return { kind: 'skipped' };
      }
      const hopStart = performance.now();
      let outcome: 'success' | 'failure' | 'neutral' = 'failure';
      try {
        let res: ProviderResult;
        try {
          res = await provider.send({ ...r, modelOverride: model });
        } catch (err) {
          const rawReason = err instanceof Error ? err.message : String(err);
          logHopFailure('argon', rawReason, performance.now() - hopStart);
          upstreamFailureState = { failure: failureCode(rawReason) };
          return { kind: 'failed', reason: rawReason };
        }
        if (res.kind === 'response') {
          outcome = 'success';
          return { kind: 'response', result: res };
        }
        if (res.quota || res.reason === 'quota' || res.reason.startsWith('quota')) {
          outcome = 'neutral';
          const resetAt = res.quota?.resetAt ?? (Date.now() + QUOTA_DEFAULT_COOLDOWN_MS);
          quotaState.markExhausted(model, resetAt, res.reason);
          logHopFailure('argon', `quota (${model})`, performance.now() - hopStart);
          return { kind: 'quota', resetAt };
        }
        const isRoutingMiss = res.reason === 'model asked for tools' || res.reason.startsWith('tool attempt:');
        const overBudget = res.reason === 'transcript budget exceeded';
        if (res.reason === 'aborted' || isRoutingMiss || overBudget) outcome = 'neutral';
        logHopFailure('argon', res.reason, performance.now() - hopStart);
        upstreamFailureState = { failure: failureCode(res.reason) };
        const statusMatch = res.reason.match(/^HTTP (\d+)/);
        if (statusMatch && statusMatch[1]) upstreamFailureState.status = parseInt(statusMatch[1], 10);
        return { kind: 'failed', reason: res.reason };
      } finally {
        breaker.release(outcome);
      }
    };

    const tryAgyClaude = async (
      modelName: string,
      r: ProviderRequest,
    ): Promise<{ kind: 'response'; result: ProviderResult } | { kind: 'skipped' } | { kind: 'quota'; resetAt: number } | { kind: 'failed'; reason: string }> => {
      if (!config.agyClaude?.substitute || !providers.gemini) {
        return { kind: 'skipped' };
      }
      const mappedModel = resolveAgyClaudeModel(modelName, config.agyClaude.modelMap);
      if (!quotaState.isAvailable(mappedModel)) {
        return { kind: 'quota', resetAt: 0 };
      }
      const breaker = geminiBreaker;
      if (breaker && breaker.state === 'open') {
        return { kind: 'skipped' };
      }
      if (breaker && !breaker.acquire()) {
        return { kind: 'skipped' };
      }
      const hopStart = performance.now();
      let outcome: 'success' | 'failure' | 'neutral' = 'failure';
      try {
        let res: ProviderResult;
        try {
          res = await providers.gemini.send({ ...r, modelOverride: mappedModel });
        } catch (err) {
          const rawReason = err instanceof Error ? err.message : String(err);
          logHopFailure('agy-claude', rawReason, performance.now() - hopStart);
          upstreamFailureState = { failure: failureCode(rawReason) };
          return { kind: 'failed', reason: rawReason };
        }
        if (res.kind === 'response') {
          outcome = 'success';
          return { kind: 'response', result: res };
        }
        if (res.quota || res.reason === 'quota' || res.reason.startsWith('quota')) {
          outcome = 'neutral';
          const resetAt = res.quota?.resetAt ?? (Date.now() + QUOTA_DEFAULT_COOLDOWN_MS);
          quotaState.markExhausted(mappedModel, resetAt, res.reason);
          logHopFailure('agy-claude', `quota (${mappedModel})`, performance.now() - hopStart);
          return { kind: 'quota', resetAt };
        }
        const isRoutingMiss = res.reason === 'model asked for tools' || res.reason.startsWith('tool attempt:');
        const overBudget = res.reason === 'transcript budget exceeded';
        if (res.reason === 'aborted' || isRoutingMiss || overBudget) outcome = 'neutral';
        logHopFailure('agy-claude', res.reason, performance.now() - hopStart);
        upstreamFailureState = { failure: failureCode(res.reason) };
        return { kind: 'failed', reason: res.reason };
      } finally {
        breaker?.release(outcome);
      }
    };

    const sendClaude = async (
      b: ProviderRequest,
      dec: RouteDecision,
    ): Promise<{ result: ProviderResult; dec: RouteDecision; served?: PrimaryProfile }> => {
      const profile = dec.primaryProfile;
      const profiled = profile && b.rawBody ? withPrimaryProfile(b.rawBody, profile) : undefined;
      if (!profile || !profiled) return { result: await sendPrimary(b), dec };
      const first = await sendPrimary({ ...b, rawBody: profiled });
      if (first.kind !== 'response' || first.status !== 400) return { result: first, dec, served: profile };
      const errorBuf = await collectBodyBuffer(first.body);
      const error = errorBuf.toString('utf8').slice(0, 500);
      const result = await sendPrimary(b);
      if (result.kind !== 'response' || result.status < 200 || result.status >= 300) return { result, dec };
      req.log.warn({ profile, error }, 'primary profile refused, cleared');
      router.refusePrimaryProfile(dec);
      const refused: RouteDecision = { ...dec, reason: 'profile:refused' };
      return { result, dec: refused };
    };

    const relayClaude = async (b: ProviderRequest, dec: RouteDecision) => {
      const c = await sendClaude(b, dec);
      return safeRelay(c.result, c.dec, exchange('primary', c.served?.model, c.served?.effort));
    };

    const safeRelay = async (
      result: ProviderResult,
      dec: RouteDecision,
      exch?: ExchangeContext,
    ) => {
      if (keepAlive) keepAlive.stop();

      const servedModel = exch?.model ?? (dec.route === 'primary' ? base.body!.model : config.gemini?.model ?? 'gemini-4-hydrogen-low');
      const servedEffort = exch?.effort;
      req.log.info(
        {
          route: dec.route,
          tier: dec.tier ?? dec.route,
          model: servedModel,
          effort: servedEffort,
          reason: dec.reason,
          ...(dec.substitutedFrom ? { substitutedFrom: dec.substitutedFrom } : {}),
        },
        'routing decision',
      );

      if (keepAlive && keepAlive.didSendHeaders()) {
        const audited = dec && exch;
        if (result.kind === 'response') {
          if (result.status >= 400) {
            const errBuf = await collectBodyBuffer(result.body);
            const errStr = errBuf.toString('utf8');
            let errJson: string;
            try {
              const parsed = JSON.parse(errStr);
              if (parsed && typeof parsed === 'object' && parsed.type === 'error') {
                errJson = errStr;
              } else {
                errJson = JSON.stringify(anthropicError('api_error', errStr || `HTTP ${result.status}`));
              }
            } catch {
              errJson = JSON.stringify(anthropicError('api_error', errStr || `HTTP ${result.status}`));
            }
            reply.raw.write(`event: error\ndata: ${errJson}\n\n`);
            reply.raw.end();
          } else {
            const body = audited
              ? auditExchange(telemetry, reply.raw, result, dec, exch, (err) =>
                  reply.log.warn({ err }, 'telemetry failed'),
                )
              : result.body;
            for await (const chunk of body) {
              reply.raw.write(chunk);
            }
            reply.raw.end();
          }
        } else {
          if (audited) auditFailure(telemetry, dec, exch, result.reason);
          const errJson = JSON.stringify(anthropicError('api_error', `jev-router: ${result.reason}`));
          reply.raw.write(`event: error\ndata: ${errJson}\n\n`);
          reply.raw.end();
        }
        return reply;
      }
      return relay(reply, result, dec, req, exch);
    };

    const runArgonQuotaLadder = async (
      startingProfile: ArgonProfile,
      fromModel: string,
    ): Promise<FastifyReply> => {
      // 1. Argon models from startingProfile up to high
      let curProf: ArgonProfile | null = startingProfile;
      while (curProf !== null) {
        const argonAttempt = await tryArgon(curProf, activeBase);
        if (argonAttempt.kind === 'response') {
          router.markFallbackLoop(decision, 'argon');
          const argonModel = getArgonModel(curProf);
          const reason: RouteReason = `quota-substitute:${fromModel}->${argonModel}`;
          const routeDec: RouteDecision = { ...decision, route: 'argon', tier: 'argon', reason, substitutedFrom: fromModel };
          return safeRelay(argonAttempt.result, routeDec, exchange('argon', argonModel, curProf));
        }
        curProf = bumpArgonProfile(curProf);
      }

      // 2. Agy claude substitute
      const agyClaudeSubModel =
        startingProfile === 'high'
          ? 'claude-opus-5-5-high'
          : startingProfile === 'medium'
            ? 'claude-sonnet-5-5-high'
            : 'claude-sonnet-5-5-medium';

      const agyClaudeAttempt = await tryAgyClaude(agyClaudeSubModel, activeBase);
      if (agyClaudeAttempt.kind === 'response') {
        router.markFallbackLoop(decision, 'free');
        const reason: RouteReason = `quota-substitute:${fromModel}->${agyClaudeSubModel}`;
        const routeDec: RouteDecision = { ...decision, route: 'free', tier: 'free', reason, substitutedFrom: fromModel };
        return safeRelay(agyClaudeAttempt.result, routeDec, exchange('free', agyClaudeSubModel));
      }

      // 3. Anthropic Claude floor:
      const claudeFloor: PrimaryProfile =
        startingProfile === 'high'
          ? { model: 'claude-opus-5-5', effort: 'high' }
          : startingProfile === 'medium'
            ? { model: 'claude-sonnet-5-5', effort: 'high' }
            : { model: 'claude-sonnet-5-5', effort: 'medium' };

      router.clearFallbackLoop(decision, 'primary');
      const reason: RouteReason = `quota-substitute:${fromModel}->claude`;
      const routeDec: RouteDecision = await router.profileForFallback(
        { ...decision, route: 'primary', tier: 'primary', reason, substitutedFrom: fromModel },
        context,
        'gemini-failed',
        claudeFloor,
      );
      return relayClaude(base, routeDec);
    };

    // ROUTER_MODE=inkling-first: agy (text-only turns) and the local model, then Claude. Cursor, Neon and
    // Carbon stay out of the automatic path; every failed hop is in `hops` and the reason in x-jev-route.
    if (decision.reason.startsWith('inkling:') && decision.route !== 'primary') {
      const toClaude = (reason: RouteReason) => relayClaude(base, { ...decision, route: 'primary', tier: 'primary', reason });
      if (decision.route === 'free') {
        const textModel = config.router.inklingTextModel;
        const agy = await tryFlash(activeBase, textModel);
        if (agy.kind === 'response') return safeRelay(agy.result, decision, exchange('free', textModel));
        // agy's own tool loop: the local model never saw its calls, Claude reads them in the transcript.
        if (decision.reason === 'inkling:loop') return toClaude('escalated:text-failed');
      }
      const hopsBefore = hops.length;
      // Title/summary calls do not queue behind another client's prefill on the single slot.
      const slotBusy = decision.reason === 'inkling:auxiliary' && (await providers.cheap?.busy?.(base.signal));
      const local = slotBusy ? ({ kind: 'failed' } as const) : await tryCheap(activeBase);
      if (local.kind === 'response') {
        const reason: RouteReason = decision.route === 'free' ? 'escalated:text-failed' : decision.reason;
        return safeRelay(local.result, { ...decision, route: 'cheap', reason }, exchange('cheap', config.cheap?.model));
      }
      if (hops.length === hopsBefore) logHopFailure('cheap', slotBusy ? 'skipped: slot busy' : 'skipped: breaker open or busy', 0);
      return toClaude('escalated:inkling-failed');
    }

    // Execution chain based on routed decision
    if (decision.route === 'cursor') {
      // Trial (CURSOR_MID_BAND=on): cheap always goes first when configured, whatever its position.
      if (config.cursor?.midBand === true && providers.cheap && config.cheap) {
        const cheapAttempt = await tryCheap(activeBase);
        if (cheapAttempt.kind === 'response') {
          router.recordCheapSuccess(decision);
          router.markFallbackLoop(decision, 'free');
          const routeDec: RouteDecision = { ...decision, route: 'cheap', tier: 'free', reason: 'cheap:local-first' };
          return safeRelay(cheapAttempt.result, routeDec, exchange('cheap', config.cheap.model));
        }
        router.clearCheapHold(decision);
      }
      const cursorRes = hasImageDocumentOrToolChoice(base.body!) ? ({ kind: 'skipped' as const }) : await tryCursor(activeBase);
      if (cursorRes.kind === 'response') {
        router.markFallbackLoop(decision, 'cursor');
        return safeRelay(cursorRes.result, decision, exchange('cursor'));
      }

      if (cursorRes.kind === 'quota') {
        const startingProfile: ArgonProfile = selectArgonProfile(decision.distribution ?? { simple: 0, standard: 1, structural: 0 }) ?? 'low';
        return runArgonQuotaLadder(startingProfile, 'cursor');
      }

      // Cursor failed -> fall back to Argon (starting profile from selectArgonProfile)
      let curProfile: ArgonProfile | null = selectArgonProfile(decision.distribution ?? { simple: 0, standard: 1, structural: 0 }) ?? 'low';
      while (curProfile !== null) {
        const argonAttempt = await tryArgon(curProfile, activeBase);
        if (argonAttempt.kind === 'response') {
          router.markFallbackLoop(decision, 'argon');
          const argonModel = getArgonModel(curProfile);
          const routeDec: RouteDecision = { ...decision, route: 'argon', tier: 'argon', reason: 'escalated:cursor-failed' };
          return safeRelay(argonAttempt.result, routeDec, exchange('argon', argonModel, curProfile));
        }
        if (argonAttempt.kind === 'quota') {
          return runArgonQuotaLadder(curProfile, getArgonModel(curProfile));
        }
        if (argonAttempt.kind === 'skipped') {
          break; // skip without bump to Claude
        }
        curProfile = bumpArgonProfile(curProfile);
      }

      // Argon exhausted or skipped -> Claude
      router.clearFallbackLoop(decision, 'primary');
      const routeDec: RouteDecision = await router.profileForFallback(
        { ...decision, route: 'primary', tier: 'primary', reason: 'escalated:argon-failed' },
        context,
        'gemini-failed',
      );
      return relayClaude(base, routeDec);
    }

    if (decision.route === 'free') {
      if (providers.cheap && config.cheap?.position === 'first') {
        const cheapAttempt = await tryCheap(activeBase);
        if (cheapAttempt.kind === 'response') {
          router.recordCheapSuccess(decision);
          router.markFallbackLoop(decision, 'free');
          const routeDec: RouteDecision = { ...decision, route: 'cheap', tier: 'free', reason: 'cheap:local-first' };
          return safeRelay(cheapAttempt.result, routeDec, exchange('cheap', config.cheap?.model));
        }
        router.clearCheapHold(decision);
      }

      // Flash eligibility (tool_choice, image, document) is decided once, in Router.decideTier.
      const flashRes = await tryFlash(activeBase);
      // Read the cause now: later hops (Argon, the local Ollama fallback) overwrite upstreamFailureState.
      const flashAgyUnwell = flashRes.kind === 'failed' && AGY_UNWELL.has(upstreamFailureState?.failure ?? '');
      if (flashRes.kind === 'response') {
        router.clearCheapHold(decision);
        router.markFallbackLoop(decision, 'free');
        return safeRelay(flashRes.result, decision, exchange('free', config.gemini?.model));
      }

      const flashModel = config.gemini?.model ?? 'gemini-4-hydrogen-low';
      if (flashRes.kind === 'quota') {
        router.clearCheapHold(decision);
        // Flash exhausted substitution ladder
        if (config.argon.enabled) {
          for (const prof of ['low', 'medium', 'high'] as const) {
            const argonAttempt = await tryArgon(prof, activeBase);
            if (argonAttempt.kind === 'response') {
              router.markFallbackLoop(decision, 'argon');
              const argonModel = getArgonModel(prof);
              const reason: RouteReason = `quota-substitute:${flashModel}->${argonModel}`;
              const routeDec: RouteDecision = { ...decision, route: 'argon', tier: 'argon', reason, substitutedFrom: flashModel };
              return safeRelay(argonAttempt.result, routeDec, exchange('argon', argonModel, prof));
            }
          }
        }
        // agy claude-sonnet-5-5-low
        const agyClaudeAttempt = await tryAgyClaude('claude-sonnet-5-5-low', activeBase);
        if (agyClaudeAttempt.kind === 'response') {
          router.markFallbackLoop(decision, 'free');
          const reason: RouteReason = `quota-substitute:${flashModel}->claude-sonnet-5-5-low`;
          const routeDec: RouteDecision = { ...decision, route: 'free', tier: 'free', reason, substitutedFrom: flashModel };
          return safeRelay(agyClaudeAttempt.result, routeDec, exchange('free', 'claude-sonnet-5-5-low'));
        }
        // Anthropic with floor sonnet low
        router.clearGeminiLoop(decision, 'primary');
        const reason: RouteReason = `quota-substitute:${flashModel}->claude`;
        const routeDec: RouteDecision = await router.profileForFallback(
          { ...decision, route: 'primary', tier: 'primary', reason, substitutedFrom: flashModel },
          context,
          'gemini-failed',
          { model: 'claude-sonnet-5-5', effort: 'low' },
        );
        return relayClaude(base, routeDec);
      }

      const flashFailureReason = flashRes.reason;
      router.clearCheapHold(decision);

      // Trial (CURSOR_MID_BAND=on): Flash missed (not quota) -> Cursor before Argon. inkling-first keeps it out unless an agent asked.
      const cursorAllowed = config.router.mode !== 'inkling-first' || context.agentId !== undefined;
      if (config.cursor?.midBand === true && cursorAllowed && !hasImageDocumentOrToolChoice(base.body!)) {
        const cursorRes = await tryCursor(activeBase);
        if (cursorRes.kind === 'response') {
          router.markFallbackLoop(decision, 'cursor');
          return safeRelay(
            cursorRes.result,
            { ...decision, route: 'cursor', tier: 'cursor', reason: 'escalated:flash-failed' },
            exchange('cursor'),
          );
        }
      }

      let argonFailed = false;
      // Argon runs through the same `agy` as Flash. A timeout or network loss (flashAgyUnwell, read
      // right after tryFlash) means agy itself is unwell, and history shows Argon never rescued such
      // a turn while adding up to its own 180 s limit.
      if (config.argon.enabled && flashRes.kind !== 'skipped' && !flashAgyUnwell) {
        let curProfile: ArgonProfile | null = selectArgonProfile(decision.distribution ?? { simple: 1, standard: 0, structural: 0 }) ?? 'low';
        while (curProfile !== null) {
          const argonAttempt = await tryArgon(curProfile, activeBase);
          if (argonAttempt.kind === 'response') {
            router.markFallbackLoop(decision, 'argon');
            const argonModel = getArgonModel(curProfile);
            const routeDec: RouteDecision = { ...decision, route: 'argon', tier: 'argon', reason: 'escalated:flash-failed' };
            return safeRelay(argonAttempt.result, routeDec, exchange('argon', argonModel, curProfile));
          }
          if (argonAttempt.kind === 'quota') {
            return runArgonQuotaLadder(curProfile, getArgonModel(curProfile));
          }
          if (argonAttempt.kind === 'skipped') {
            break;
          }
          argonFailed = true;
          curProfile = bumpArgonProfile(curProfile);
        }
      }

      if (providers.cheap && config.cheap?.position === 'fallback') {
        const cheapAttempt = await tryCheap(activeBase);
        if (cheapAttempt.kind === 'response') {
          router.recordCheapSuccess(decision);
          router.markFallbackLoop(decision, 'free');
          const routeDec: RouteDecision = { ...decision, route: 'cheap', tier: 'free', reason: 'cheap:local-fallback', substitutedFrom: flashModel };
          return safeRelay(cheapAttempt.result, routeDec, exchange('cheap', config.cheap?.model));
        }
      }

      // Claude fallback
      if (flashFailureReason !== 'skipped:gemini-busy') {
        router.clearGeminiLoop(decision, 'primary');
      }
      const fallbackReason = argonFailed ? 'escalated:argon-failed' : flashFailureReason;
      const escalationKind: EscalationReason = flashFailureReason === 'skipped:gemini-busy' ? 'gemini-busy' : 'gemini-failed';
      const routeDec: RouteDecision = await router.profileForFallback(
        { ...decision, route: 'primary', tier: 'primary', reason: fallbackReason },
        context,
        escalationKind,
      );
      return relayClaude(base, routeDec);
    }

    if (decision.route === 'argon') {
      let curProfile: ArgonProfile | null = decision.argonProfile ?? selectArgonProfile(decision.distribution ?? { simple: 0, standard: 1, structural: 0 }) ?? 'low';
      let isFirst = true;
      while (curProfile !== null) {
        const argonAttempt = await tryArgon(curProfile, activeBase);
        if (argonAttempt.kind === 'response') {
          router.markFallbackLoop(decision, 'argon');
          const argonModel = getArgonModel(curProfile);
          const reason: RouteReason = isFirst ? (`argon:${curProfile}` as RouteReason) : 'escalated:argon-failed';
          const routeDec: RouteDecision = { ...decision, route: 'argon', tier: 'argon', reason };
          return safeRelay(argonAttempt.result, routeDec, exchange('argon', argonModel, curProfile));
        }
        if (argonAttempt.kind === 'quota') {
          const argonModel = getArgonModel(curProfile);
          return runArgonQuotaLadder(curProfile, argonModel);
        }
        if (argonAttempt.kind === 'skipped') {
          break;
        }
        isFirst = false;
        curProfile = bumpArgonProfile(curProfile);
      }

      router.clearFallbackLoop(decision, 'primary');
      const routeDec: RouteDecision = await router.profileForFallback(
        { ...decision, route: 'primary', tier: 'primary', reason: 'escalated:argon-failed' },
        context,
        'gemini-failed',
      );
      return relayClaude(base, routeDec);
    }

    // Default: primary (Claude)
    const claude = await sendClaude(activeBase, decision);
    const primary = claude.result;
    const primaryDecision = claude.dec;

    if (
      primary.kind === 'unavailable' ||
      !config.router.failoverOnPrimaryRateLimit ||
      !PRIMARY_RATE_LIMITED.has(primary.status)
    ) {
      return safeRelay(primary, primaryDecision, exchange('primary', claude.served?.model, claude.served?.effort));
    }

    if (isQuotaProbe(base.body)) {
      const quotaHeaderNames = rateLimitHeaderNames(primary.headers);
      req.log.info({ status: primary.status, quotaHeaderNames }, 'primary rate-limited probe passed through');
      upstreamFailureState = { status: primary.status, rateLimitHeaders: quotaHeaderNames.join(',') };
      return safeRelay(primary, primaryDecision, exchange('primary', claude.served?.model, claude.served?.effort));
    }

    const quotaHeaderNames = rateLimitHeaderNames(primary.headers);
    req.log.warn({ status: primary.status, quotaHeaderNames, conversation: decision.conversationKey }, 'primary rate-limited, failing over (cascade Cursor -> Gemini)');

    const errorBody = await collectBodyBuffer(primary.body);
    const skipCli = hasImageDocumentOrToolChoice(base.body!);
    const primaryFailure = { status: primary.status, rateLimitHeaders: quotaHeaderNames.join(',') };

    // Token-bucket 429: wait what Anthropic asked and ask Claude again, once. A retry on Claude keeps
    // the prompt cache; every tier change below pays a cache miss.
    const wait = retryAfterMs(primary.headers);
    if (wait !== undefined) {
      const clientLeft = await sleep(wait, true, { signal: activeBase.signal }).then(() => false, () => true);
      if (clientLeft) {
        // Nobody is listening: do not start the cascade (it would take breaker slots for nothing).
        return safeRelay({ ...primary, body: Readable.from([errorBody]) }, decision, exchange('primary'));
      }
      const again = await sendClaude(activeBase, decision);
      if (again.result.kind === 'response' && !PRIMARY_RATE_LIMITED.has(again.result.status)) {
        const ok = again.result.status < 400;
        req.log.info({ waitedMs: wait, status: again.result.status }, ok ? 'primary 429 cleared after retry-after' : 'primary retry-after retry answered with an error');
        upstreamFailureState = { ...primaryFailure, failure: ok ? 'retry-after:ok' : 'retry-after:error' };
        return safeRelay(again.result, again.dec, exchange('primary', again.served?.model, again.served?.effort));
      }
      if (again.result.kind === 'response') await collectBodyBuffer(again.result.body); // drain the second 429
    }

    const vetoed = decision.distribution ? hardRiskVeto(decision.distribution) : await router.cascadeRiskVeto(base.body!);
    if (vetoed) {
      upstreamFailureState = primaryFailure;
      const original: ProviderResult = { ...primary, body: Readable.from([errorBody]) };
      return safeRelay(original, decision, exchange('primary'));
    }

    // inkling-first keeps Cursor out of the automatic path, the 429 cascade included.
    const cursorAllowed = config.router.mode !== 'inkling-first' || context.agentId !== undefined;
    if (!skipCli) {
      const cursorRes = cursorAllowed ? await tryCursor(activeBase) : ({ kind: 'skipped' } as const);
      if (cursorRes.kind === 'response') {
        router.markFallbackLoop(decision, 'cursor');
        upstreamFailureState = primaryFailure;
        return safeRelay(
          cursorRes.result,
          { ...decision, route: 'cursor', tier: 'cursor', reason: 'failover:primary-rate-limited', fallbackLoop: 'cursor' },
          exchange('cursor'),
        );
      }

      const flashRes = await tryFlash(activeBase);
      if (flashRes.kind === 'response') {
        router.markFallbackLoop(decision, 'free');
        upstreamFailureState = primaryFailure;
        return safeRelay(
          flashRes.result,
          {
            ...decision,
            route: 'free',
            tier: 'free',
            reason: providers.cursor ? 'failover:cursor-unavailable' : 'failover:primary-rate-limited',
            fallbackLoop: 'free',
          },
          exchange('free', config.gemini?.model),
        );
      }
    }

    // All cascade tiers failed: relay original 429/529
    const original: ProviderResult = { ...primary, body: Readable.from([errorBody]) };
    return safeRelay(original, decision, exchange('primary'));
  }

  function providerRequest(req: FastifyRequest, reply: FastifyReply): ProviderRequest {
    const controller = new AbortController();
    reply.raw.once('close', () => {
      if (!reply.raw.writableFinished) controller.abort();
    });
    const rawBody = Buffer.isBuffer(req.body) && req.body.length > 0 ? req.body : undefined;
    const body: MessagesBody | undefined = rawBody && req.url.startsWith('/v1/messages') ? parseMessagesBody(rawBody) : undefined;
    return {
      method: req.method as Dispatcher.HttpMethod,
      url: req.url,
      headers: forwardableHeaders(req.headers),
      rawBody,
      body,
      signal: controller.signal,
    };
  }

  function relay(
    reply: FastifyReply,
    result: ProviderResult,
    decision?: RouteDecision,
    req?: FastifyRequest,
    exchange?: ExchangeContext,
  ) {
    const audited = decision && exchange;
    if (result.kind === 'unavailable') {
      reply.log.warn({ route: decision?.route, reason: result.reason }, 'upstream unavailable');
      if (audited) auditFailure(telemetry, decision, exchange, result.reason);
      return reply.code(502).send(anthropicError('api_error', `jev-router: ${result.reason}`));
    }
    if (decision) {
      reply.header('x-jev-route', `${decision.route}; reason=${decision.reason}`);
      if (decision.substitutedFrom) {
        reply.header('x-jev-substituted-from', decision.substitutedFrom);
      }
      const key = decision.conversationKey;
      if (key?.endsWith(':main')) {
        lastRoutes.delete(key);
        lastRoutes.set(key, { route: decision.route, reason: decision.reason, at: new Date().toISOString() });
        if (lastRoutes.size > 500) lastRoutes.delete(lastRoutes.keys().next().value!);
      }
    }
    reply.code(result.status).headers(result.headers);
    const body = audited
      ? auditExchange(telemetry, reply.raw, result, decision, exchange, (err) =>
          reply.log.warn({ err }, 'telemetry failed'),
        )
      : result.body;
    return reply.send(body);
  }

  app.setErrorHandler((err, req, reply) => {
    if (reply.raw.destroyed) return;
    if (reply.raw.headersSent) {
      try {
        reply.raw.write(`event: error\ndata: {"type":"error","error":{"type":"api_error","message":"jev-router: upstream error"}}\n\n`);
        reply.raw.end();
      } catch {}
      return;
    }
    const status = (err as unknown as { statusCode?: number }).statusCode;
    if (status !== undefined && status >= 400 && status < 500) {
      const message = (err as unknown as { message?: string }).message || 'request error';
      return reply.code(status).send(anthropicError(status === 413 ? 'request_too_large' : 'invalid_request_error', message));
    }
    req.log.error({ err }, 'request failed');
    return reply.code(502).send(anthropicError('api_error', 'jev-router: upstream unreachable'));
  });

  return app;
}
