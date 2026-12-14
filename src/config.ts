import { z } from 'zod';
import { defaultTelemetryDbPath, jevHome } from './paths.js';
import { join } from 'node:path';
import { homedir } from 'node:os';

const bool = z.enum(['true', 'false']).transform((v) => v === 'true');
const csv = z.string().transform((v) => new Set(v.split(',').map((s) => s.trim()).filter(Boolean)));

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

export function expandEnv(str: string, env: NodeJS.ProcessEnv): string {
  return str.replace(/%([^%]+)%/g, (_, name) => env[name] ?? '');
}

export function parseModelMap(raw?: string): Record<string, string> {
  if (!raw?.trim()) return {};
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    try {
      return JSON.parse(trimmed);
    } catch {}
  }
  const map: Record<string, string> = {};
  for (const part of trimmed.split(',')) {
    const [k, v] = part.split(':').map((s) => s.trim());
    if (k && v) map[k] = v;
  }
  return map;
}

export function resolveAgyClaudeModel(model: string, map?: Record<string, string>): string {
  return map?.[model] ?? model;
}

const Env = z
  .object({
    HOST: z.string().default('127.0.0.1'),
    PORT: z.coerce.number().int().min(1).max(65_535).default(8787),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

    SUPERVISOR_ENABLED: bool.default(true),
    // 0 = PORT + 1. Loopback-only: it accepts `jev-router reload`.
    CONTROL_PORT: z.coerce.number().int().min(0).max(65_535).default(0),
    RELOAD_DRAIN_MS: z.coerce.number().int().min(0).default(120_000),

    ANTHROPIC_UPSTREAM_URL: z.url().default('https://api.anthropic.com'),
    UPSTREAM_AUTH_MODE: z.enum(['passthrough', 'inject']).default('passthrough'),
    ANTHROPIC_API_KEY: z.string().min(1).optional(),
    PROXY_AUTH_TOKEN: z.string().min(16).optional(),
    UPSTREAM_TIMEOUT_MS: z.coerce.number().int().positive().default(600_000),
    BODY_LIMIT_BYTES: z.coerce.number().int().positive().default(32 * 1024 * 1024),

    CLASSIFIER: z.enum(['jev', 'heuristic']).default('jev'),
    TYPESAFE_API_KEY: z.string().min(1).optional(),
    JEV_API_URL: z.url().default('https://api.typesafe.ai/v1/systemone'),
    JEV_MODEL: z.string().default('jev-latest'),
    JEV_TIMEOUT_MS: z.coerce.number().int().positive().default(1_500),
    CLASSIFIER_MAX_CHARS: z.coerce.number().int().positive().default(4_000),

    ROUTER_MIN_CHEAP_PROBABILITY: z.coerce.number().min(0).max(1).default(0.9),
    ROUTER_MIN_STANDARD_PROBABILITY: z.coerce.number().min(0).max(1).default(0.75),
    ROUTER_PRIMARY_CLASSES: csv.default(new Set(['auxiliary', 'compaction'])),
    FAILOVER_ON_PRIMARY_RATE_LIMIT: bool.default(true),
    // inkling-first: main-session turns that fit go to the local model first (routing redesign, phase 4).
    ROUTER_MODE: z.enum(['legacy', 'inkling-first']).default('legacy'),
    ROUTER_RISK_VETO: z.enum(['on', 'off']).default('on'),
    // inkling-first: agy model for turns JEV scores as text-only (textOnly >= 0.95).
    INKLING_FIRST_TEXT_MODEL: z.string().default('gemini-4-hydrogen-high'),

    // Quota routing: from QUOTA_PRESSURE of the binding Claude window the cheap bars drop;
    // from QUOTA_CRITICAL a new human turn may leave a Claude-pinned session.
    QUOTA_ROUTING: bool.default(true),
    QUOTA_PRESSURE: z.coerce.number().min(0).max(1).default(0.8),
    QUOTA_CRITICAL: z.coerce.number().min(0).max(1).default(0.95),
    QUOTA_PRESSURE_MIN_STANDARD: z.coerce.number().min(0).max(1).default(0.6),
    SESSION_TTL_MS: z.coerce.number().int().positive().default(6 * 60 * 60 * 1000),

    PRIMARY_PROFILES: bool.default(false),

    TELEMETRY_ENABLED: bool.default(true),
    TELEMETRY_DIAGNOSTICS: bool.default(false),
    TELEMETRY_DB_PATH: z.string().min(1).optional(),
    GEMINI_TIER: z.enum(['off', 'on']).default('off'),
    GEMINI_TIER_BIN: z.string().optional(),
    GEMINI_TIER_MODEL: z.string().default('gemini-4-hydrogen-low'),
    GEMINI_TIER_TIMEOUT_MS: z.coerce.number().int().positive().default(300_000),
    GEMINI_TIER_MIN_TEXT_ONLY: z.coerce.number().min(0).max(1).default(0.8),
    GEMINI_TIER_PRESSURE_MIN_TEXT_ONLY: z.coerce.number().min(0).max(1).default(0.6),
    GEMINI_TIER_FROM_PRIMARY: bool.default(true),
    GEMINI_TIER_MAX_CONCURRENCY: z.coerce.number().int().min(1).max(4).default(1),
    GEMINI_TIER_MAX_PROMPT_CHARS: z.coerce.number().int().positive().default(150_000), // UTF-8 bytes; agy drops input past ~187 KB
    GEMINI_TIER_BREAKER_FAILURES: z.coerce.number().int().min(1).default(3),
    GEMINI_TIER_BREAKER_COOLDOWN_MS: z.coerce.number().int().positive().default(300_000),
    GEMINI_TIER_HOME: z.string().optional(), // defaults to <jevHome()>/agy-home in loadConfig
    ARGON_TIER: z.enum(['off', 'on']).default('on'),
    ARGON_MODEL_LOW: z.string().default('gemini-4-neon-medium'),
    ARGON_MODEL_MEDIUM: z.string().default('gemini-4-carbon-medium'),
    ARGON_MODEL_HIGH: z.string().default('gemini-4-neon-high'),
    // Argon reasons silently for long stretches: its own no-output limits (Flash/Cursor keep TIER_*).
    ARGON_FIRST_BYTE_TIMEOUT_MS: z.coerce.number().int().positive().default(180_000),
    ARGON_IDLE_TIMEOUT_MS: z.coerce.number().int().positive().default(180_000),
    AGY_CLAUDE_SUBSTITUTE: z.enum(['off', 'on']).default('on'),
    AGY_CLAUDE_MODEL_MAP: z.string().optional(),
    CURSOR_TIER: z.enum(['off', 'on']).default('off'),
    CURSOR_TIER_BIN: z.string().optional(),
    CURSOR_TIER_MODEL: z.string().default('auto'),
    CURSOR_TIER_TIMEOUT_MS: z.coerce.number().int().positive().default(180_000),
    CURSOR_TIER_MAX_PROMPT_CHARS: z.coerce.number().int().positive().default(200_000),
    CURSOR_TIER_MAX_CONCURRENCY: z.coerce.number().int().min(1).max(4).default(1),
    CURSOR_TIER_BREAKER_FAILURES: z.coerce.number().int().min(1).default(3),
    CURSOR_TIER_BREAKER_COOLDOWN_MS: z.coerce.number().int().positive().default(300_000),
    CURSOR_FIRST_BYTE_TIMEOUT_MS: z.coerce.number().int().positive().default(90_000),
    CURSOR_HANG_COOLDOWN_MS: z.coerce.number().int().positive().default(3_600_000),
    CURSOR_CODING: z.enum(['off', 'on']).default('on'),
    CURSOR_CODING_MAX_TEXT_ONLY: z.coerce.number().min(0).max(1).default(0.75),
    CURSOR_CODING_MIN_MASS: z.coerce.number().min(0).max(1).default(0.5),
    CURSOR_MID_BAND: z.enum(['off', 'on']).default('off'),
    CHEAP_MIN_STICKY_SECTIONS: z.coerce.number().int().min(0).max(50).default(5),
    CHEAP_ESCALATE_MIN_CONFIDENCE: z.coerce.number().min(0).max(1).default(0.95),
    TIER_FIRST_BYTE_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
    TIER_IDLE_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
    KEEPALIVE_INTERVAL_MS: z.coerce.number().int().positive().default(15_000),

    // Local Ollama on the free path. 'first': tried before Flash (2026-11-05 decision); on failure the turn goes on to Flash -> Argon -> Claude.
    // 'fallback': tried only after Flash and Argon fail, right before Claude. Off by default.
    CHEAP_ROUTE: z.enum(['off', 'fallback', 'first']).default('off'),
    CHEAP_BASE_URL: z.url().optional(),
    CHEAP_API_KEY: z.string().min(1).optional(),
    CHEAP_MODEL: z.string().min(1).optional(),
    CHEAP_MAX_OUTPUT_TOKENS: z.coerce.number().int().positive().default(6_000),
    CHEAP_TIMEOUT_MS: z.coerce.number().int().positive().default(600_000),
    // Estimated (bytes/3) over this, the cheap hop is skipped without a request: server context minus a margin.
    CHEAP_MAX_INPUT_TOKENS: z.coerce.number().int().positive().default(90_000),
    // First byte = estimated prefill + 30 s, capped here; CHEAP_TIMEOUT_MS is the whole attempt.
    CHEAP_FIRST_BYTE_MAX_MS: z.coerce.number().int().positive().default(300_000),
    CHEAP_IDLE_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  })
  .superRefine((env, ctx) => {
    if (env.QUOTA_CRITICAL < env.QUOTA_PRESSURE) {
      ctx.addIssue({ code: 'custom', path: ['QUOTA_CRITICAL'], message: 'must be >= QUOTA_PRESSURE' });
    }
    if (env.CONTROL_PORT === 0 && env.PORT === 65_535) {
      ctx.addIssue({ code: 'custom', path: ['CONTROL_PORT'], message: 'PORT is 65535: set CONTROL_PORT explicitly' });
    }
    if (env.CLASSIFIER === 'jev' && !env.TYPESAFE_API_KEY) {
      ctx.addIssue({ code: 'custom', path: ['TYPESAFE_API_KEY'], message: 'required when CLASSIFIER=jev' });
    }
    if (env.UPSTREAM_AUTH_MODE === 'inject' && !env.ANTHROPIC_API_KEY) {
      ctx.addIssue({ code: 'custom', path: ['ANTHROPIC_API_KEY'], message: 'required when UPSTREAM_AUTH_MODE=inject' });
    }
    // A key-injecting proxy reachable from the network is an open relay to your bill.
    if (env.UPSTREAM_AUTH_MODE === 'inject' && !LOOPBACK.has(env.HOST) && !env.PROXY_AUTH_TOKEN) {
      ctx.addIssue({
        code: 'custom',
        path: ['PROXY_AUTH_TOKEN'],
        message: 'required when UPSTREAM_AUTH_MODE=inject and HOST is not loopback',
      });
    }
    if (env.ROUTER_MODE === 'inkling-first' && env.CHEAP_ROUTE === 'off') {
      ctx.addIssue({ code: 'custom', path: ['ROUTER_MODE'], message: 'inkling-first needs the local model: set CHEAP_ROUTE and CHEAP_*' });
    }
    if (env.CHEAP_ROUTE === 'fallback' || env.CHEAP_ROUTE === 'first') {
      if (!env.CHEAP_BASE_URL) ctx.addIssue({ code: 'custom', path: ['CHEAP_BASE_URL'], message: 'required when CHEAP_ROUTE is fallback or first' });
      if (!env.CHEAP_API_KEY) ctx.addIssue({ code: 'custom', path: ['CHEAP_API_KEY'], message: 'required when CHEAP_ROUTE is fallback or first' });
      if (!env.CHEAP_MODEL) ctx.addIssue({ code: 'custom', path: ['CHEAP_MODEL'], message: 'required when CHEAP_ROUTE is fallback or first' });
    }
  });

/** Env vars that were removed: an old .env that still sets them is otherwise ignored without a word. */
const REMOVED_ENV = ['ROUTER_ALLOW_ESCALATION', 'SESSION_MAX_ENTRIES'] as const;

export function removedEnvSet(env: NodeJS.ProcessEnv = process.env): string[] {
  return REMOVED_ENV.filter((name) => env[name] !== undefined);
}

/**
 * Control port without the rest of the config: `jev-router reload` must work
 * without provider keys. Same rule as loadConfig (0 = PORT + 1).
 */
export function controlPort(env: NodeJS.ProcessEnv = process.env): number {
  return Number(env['CONTROL_PORT'] || 0) || Number(env['PORT'] || 8787) + 1;
}

export type Config = Readonly<ReturnType<typeof loadConfig>>;

/** Parse once at boot; any misconfiguration kills the process before it listens. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid configuration:\n${z.prettifyError(parsed.error)}`);
  }
  const e = parsed.data;
  const trimSlash = (url: string) => url.replace(/\/+$/, '');

  let geminiBin = e.GEMINI_TIER_BIN;
  if (!geminiBin) {
    geminiBin = process.platform === 'win32'
      ? join(env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'agy', 'bin', 'agy.exe')
      : 'agy';
  } else {
    geminiBin = expandEnv(geminiBin, env);
  }

  const cursorBin = e.CURSOR_TIER_BIN
    ? expandEnv(e.CURSOR_TIER_BIN, env)
    : process.platform === 'win32'
      ? join(env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'cursor-agent')
      : join(homedir(), '.local', 'share', 'cursor-agent'); // where the Linux installer puts it

  return {
    host: e.HOST,
    port: e.PORT,
    logLevel: e.LOG_LEVEL,
    supervisor: { enabled: e.SUPERVISOR_ENABLED, controlPort: e.CONTROL_PORT || e.PORT + 1, drainMs: e.RELOAD_DRAIN_MS },
    quota: {
      enabled: e.QUOTA_ROUTING,
      pressure: e.QUOTA_PRESSURE,
      critical: e.QUOTA_CRITICAL,
      minStandardProbability: e.QUOTA_PRESSURE_MIN_STANDARD,
    },
    primary: {
      baseUrl: trimSlash(e.ANTHROPIC_UPSTREAM_URL),
      authMode: e.UPSTREAM_AUTH_MODE,
      apiKey: e.ANTHROPIC_API_KEY,
      timeoutMs: e.UPSTREAM_TIMEOUT_MS,
    },
    primaryProfiles: e.PRIMARY_PROFILES,
    proxyAuthToken: e.PROXY_AUTH_TOKEN,
    bodyLimitBytes: e.BODY_LIMIT_BYTES,
    classifier:
      e.CLASSIFIER === 'jev'
        ? {
            kind: 'jev' as const,
            apiUrl: e.JEV_API_URL,
            apiKey: e.TYPESAFE_API_KEY!,
            model: e.JEV_MODEL,
            timeoutMs: e.JEV_TIMEOUT_MS,
            maxChars: e.CLASSIFIER_MAX_CHARS,
          }
        : { kind: 'heuristic' as const, timeoutMs: e.JEV_TIMEOUT_MS, maxChars: e.CLASSIFIER_MAX_CHARS },
    router: {
      minCheapProbability: e.ROUTER_MIN_CHEAP_PROBABILITY,
      minStandardProbability: e.ROUTER_MIN_STANDARD_PROBABILITY,
      primaryClasses: e.ROUTER_PRIMARY_CLASSES,
      failoverOnPrimaryRateLimit: e.FAILOVER_ON_PRIMARY_RATE_LIMIT,
      sessionTtlMs: e.SESSION_TTL_MS,
      mode: e.ROUTER_MODE,
      riskVeto: e.ROUTER_RISK_VETO === 'on',
      inklingTextModel: e.INKLING_FIRST_TEXT_MODEL,
    },
    gemini:
      e.GEMINI_TIER === 'off'
        ? undefined
        : {
            bin: geminiBin,
            model: e.GEMINI_TIER_MODEL,
            timeoutMs: e.GEMINI_TIER_TIMEOUT_MS,
            minTextOnly: e.GEMINI_TIER_MIN_TEXT_ONLY,
            pressureMinTextOnly: e.GEMINI_TIER_PRESSURE_MIN_TEXT_ONLY,
            fromPrimary: e.GEMINI_TIER_FROM_PRIMARY,
            maxConcurrency: e.GEMINI_TIER_MAX_CONCURRENCY,
            maxPromptChars: e.GEMINI_TIER_MAX_PROMPT_CHARS,
            breakerFailures: e.GEMINI_TIER_BREAKER_FAILURES,
            breakerCooldownMs: e.GEMINI_TIER_BREAKER_COOLDOWN_MS,
            home: e.GEMINI_TIER_HOME ?? join(jevHome(env), 'agy-home'),
          },
    argon: {
      enabled: e.ARGON_TIER === 'on',
      modelLow: e.ARGON_MODEL_LOW,
      modelMedium: e.ARGON_MODEL_MEDIUM,
      modelHigh: e.ARGON_MODEL_HIGH,
      firstByteMs: e.ARGON_FIRST_BYTE_TIMEOUT_MS,
      idleMs: e.ARGON_IDLE_TIMEOUT_MS,
    },
    agyClaude: {
      substitute: e.AGY_CLAUDE_SUBSTITUTE === 'on',
      modelMap: parseModelMap(e.AGY_CLAUDE_MODEL_MAP),
    },
    cursor:
      e.CURSOR_TIER === 'off'
        ? undefined
        : {
            bin: cursorBin,
            model: e.CURSOR_TIER_MODEL,
            timeoutMs: e.CURSOR_TIER_TIMEOUT_MS,
            firstByteTimeoutMs: e.CURSOR_FIRST_BYTE_TIMEOUT_MS,
            hangCooldownMs: e.CURSOR_HANG_COOLDOWN_MS,
            maxPromptChars: e.CURSOR_TIER_MAX_PROMPT_CHARS,
            maxConcurrency: e.CURSOR_TIER_MAX_CONCURRENCY,
            breakerFailures: e.CURSOR_TIER_BREAKER_FAILURES,
            breakerCooldownMs: e.CURSOR_TIER_BREAKER_COOLDOWN_MS,
            midBand: e.CURSOR_MID_BAND === 'on',
          },
    cursorCoding: e.CURSOR_CODING === 'on',
    cursorCodingMaxTextOnly: e.CURSOR_CODING_MAX_TEXT_ONLY,
    cursorCodingMinMass: e.CURSOR_CODING_MIN_MASS,
    cheapSticky: {
      minSections: e.CHEAP_MIN_STICKY_SECTIONS,
      escalateMinConfidence: e.CHEAP_ESCALATE_MIN_CONFIDENCE,
    },
    cheap:
      e.CHEAP_ROUTE === 'fallback' || e.CHEAP_ROUTE === 'first'
        ? {
            position: e.CHEAP_ROUTE,
            baseUrl: trimSlash(e.CHEAP_BASE_URL!),
            apiKey: e.CHEAP_API_KEY!,
            model: e.CHEAP_MODEL!,
            maxOutputTokens: e.CHEAP_MAX_OUTPUT_TOKENS,
            timeoutMs: e.CHEAP_TIMEOUT_MS,
            maxInputTokens: e.CHEAP_MAX_INPUT_TOKENS,
            firstByteMaxMs: e.CHEAP_FIRST_BYTE_MAX_MS,
            idleTimeoutMs: e.CHEAP_IDLE_TIMEOUT_MS,
          }
        : undefined,
    timeouts: {
      firstByteMs: e.TIER_FIRST_BYTE_TIMEOUT_MS,
      idleMs: e.TIER_IDLE_TIMEOUT_MS,
      keepaliveIntervalMs: e.KEEPALIVE_INTERVAL_MS,
    },
    // dbPath is undefined when telemetry is disabled.
    telemetry: { dbPath: e.TELEMETRY_ENABLED ? (e.TELEMETRY_DB_PATH ?? defaultTelemetryDbPath(env)) : undefined, diagnostics: e.TELEMETRY_DIAGNOSTICS },
  };
}
