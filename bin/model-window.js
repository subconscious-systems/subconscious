import {
  agentInputs,
  MODEL_LIMITS,
  resolveRefs,
  staticLookup,
} from './agent-data.js';
import { catalogEntriesFromMetadata } from './model-capabilities.js';

/**
 * Per-model context windows and compaction thresholds.
 *
 * The gateway refuses a request whose input plus max_tokens is over the
 * model's real window. Each harness compacts at a point it derives from the
 * window subc gives it, so subc derives that window from the launch model's
 * `limits.context_length` in /v1/models. A model that lists at least the
 * window an agent's packaged defaults were tuned for (the server-pruned
 * marathon models list 5,000,000) keeps the packaged defaults.
 */

/** Assumed for a model that neither the catalog nor subc's package lists. */
export const FALLBACK_CONTEXT_LENGTH = 1_000_000;
/** Tokens the context may grow between two compaction checks. */
export const GROWTH_HEADROOM = 65_536;
/** The largest growth in one request that bench measured. */
export const MEASURED_GROWTH = 23_655;
const COMPACT_FRACTION = 0.9;
/** Reply budget assumed for a harness whose max_tokens is not known. */
const DEFAULT_REPLY_TOKENS = 65_536;
// Claude Code 2.1.311 sends max_tokens 32000 to a model it does not know
// (`qk=32000` in Wfe), caps CLAUDE_CODE_MAX_OUTPUT_TOKENS at 128000 for it
// (`vK=128000`), and compacts at window - min(maxOutput, 20000) - 13000
// (UQ and iQ). 2.1.153 uses the same buffers (c6H, iD4=20000).
const CLAUDE_REPLY_TOKENS = 32_000;
export const CLAUDE_MAX_REPLY_TOKENS = 128_000;
const CLAUDE_SUMMARY_BUFFER = 20_000;
const CLAUDE_COMPACT_BUFFER = 13_000;
// pi-coding-agent 0.73.1 compacts when context > contextWindow - 16384
// (shouldCompact, DEFAULT_COMPACTION_SETTINGS.reserveTokens).
const PI_RESERVE_TOKENS = 16_384;

const positive = (value) => {
  const text = String(value ?? '').trim();
  const number = Number(text);
  return /^[1-9][0-9]*$/.test(text) && Number.isSafeInteger(number)
    ? number
    : undefined;
};

/**
 * The input-token count at which a harness should compact: 90% of the
 * window, and never closer to the window than the reply budget plus the
 * growth headroom. When that is below half the window, a small window
 * settles for the measured growth instead, still at most half the window.
 * The result plus the reply plus MEASURED_GROWTH never passes the window;
 * it is zero or less when even that cannot fit.
 */
export function compactionPoint(contextLength, replyTokens) {
  const preferred = Math.min(
    Math.floor(contextLength * COMPACT_FRACTION),
    contextLength - replyTokens - GROWTH_HEADROOM,
  );
  const half = Math.floor(contextLength / 2);
  if (preferred >= half) return preferred;
  return Math.max(
    preferred,
    Math.min(half, contextLength - replyTokens - MEASURED_GROWTH),
  );
}

/**
 * Claude Code's reply budget: the larger of the launch env's
 * CLAUDE_CODE_MAX_OUTPUT_TOKENS and the value subc read from Claude's
 * settings files. Only the settings value is capped where Claude Code caps
 * it: a caller that sets a larger env value can put that max_tokens on the
 * wire (bench's proxy sends 262144), so it is honored.
 */
function claudeReply(env) {
  const launch = positive(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS);
  const settings = positive(env.SUBC_CLAUDE_SETTINGS_MAX_OUTPUT_TOKENS);
  const set = [
    launch,
    settings === undefined
      ? undefined
      : Math.min(settings, CLAUDE_MAX_REPLY_TOKENS),
  ].filter((value) => value !== undefined);
  return set.length ? Math.max(...set) : CLAUDE_REPLY_TOKENS;
}

const piReply = (env) => positive(env.PI_MAX_TOKENS) ?? DEFAULT_REPLY_TOKENS;
const dshReply = (env) =>
  positive(env.DEEPSEEK_HARNESS_MAX_TOKENS) ?? DEFAULT_REPLY_TOKENS;
const number = (value) => positive(value) ?? 0;

/**
 * Per agent: the input whose packaged default is the window it was tuned
 * for, whether each catalog model gets its own value, and the derived
 * inputs in order. Each derivation sees the values set before it.
 */
const RULES = {
  'claude-code': {
    anchor: 'CLAUDE_CODE_MAX_CONTEXT_TOKENS',
    perModel: false,
    reply: claudeReply,
    compactsAt: (env) =>
      Math.min(
        number(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS),
        number(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW),
      ) -
      Math.min(claudeReply(env), CLAUDE_SUMMARY_BUFFER) -
      CLAUDE_COMPACT_BUFFER,
    derive: [
      ['CLAUDE_CODE_MAX_CONTEXT_TOKENS', (context) => context],
      [
        'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
        (context, env) => {
          const reply = claudeReply(env);
          return (
            compactionPoint(context, reply) +
            Math.min(reply, CLAUDE_SUMMARY_BUFFER) +
            CLAUDE_COMPACT_BUFFER
          );
        },
      ],
    ],
  },
  codex: {
    anchor: 'CODEX_CONTEXT_WINDOW',
    perModel: true,
    // UNVERIFIED: no max_output_tokens was found in Codex's requests, so the
    // shared reply budget is assumed.
    reply: () => DEFAULT_REPLY_TOKENS,
    compactsAt: (env) => number(env.CODEX_AUTO_COMPACT_TOKEN_LIMIT),
    derive: [
      ['CODEX_CONTEXT_WINDOW', (context) => context],
      ['CODEX_MAX_CONTEXT_WINDOW', (_, env) => env.CODEX_CONTEXT_WINDOW],
      [
        'CODEX_AUTO_COMPACT_TOKEN_LIMIT',
        // A smaller window the user chose caps the model's.
        (context, env) =>
          compactionPoint(
            Math.min(context, positive(env.CODEX_CONTEXT_WINDOW) ?? context),
            DEFAULT_REPLY_TOKENS,
          ),
      ],
    ],
  },
  pi: {
    anchor: 'PI_CONTEXT_WINDOW',
    perModel: true,
    reply: piReply,
    compactsAt: (env) => number(env.PI_CONTEXT_WINDOW) - PI_RESERVE_TOKENS,
    derive: [
      [
        'PI_CONTEXT_WINDOW',
        (context, env) =>
          compactionPoint(context, piReply(env)) + PI_RESERVE_TOKENS,
      ],
    ],
  },
  'deepseek-harness': {
    // dsh-compaction-basic compacts at min(0.8 x window, window - output -
    // 65536) (thresholdRatio, headroomTokens), so it needs the real window.
    anchor: 'DEEPSEEK_HARNESS_CONTEXT_WINDOW',
    perModel: true,
    reply: dshReply,
    compactsAt: (env) => {
      const window = number(env.DEEPSEEK_HARNESS_CONTEXT_WINDOW);
      return Math.min(
        Math.floor(window * 0.8),
        window - dshReply(env) - GROWTH_HEADROOM,
      );
    },
    derive: [['DEEPSEEK_HARNESS_CONTEXT_WINDOW', (context) => context]],
  },
};

export function modelWindowInputs(agent) {
  return (RULES[agent?.id]?.derive ?? []).map(([name]) => name);
}

/** An input's packaged default as a string, references resolved. */
export function packagedDefault(agent, name) {
  const input = agentInputs(agent).find((entry) => entry.name === name);
  if (input?.default === undefined) return undefined;
  return String(resolveRefs(input.default, staticLookup(agent)));
}

export function listedContextLength(model, entries = []) {
  const entry = entries.find((candidate) => candidate?.id === model);
  return positive(entry?.limits?.context_length);
}

/** The window subc packages for a known model, for when the fetch fails. */
export function packagedContextLength(model) {
  return Object.hasOwn(MODEL_LIMITS, model)
    ? positive(MODEL_LIMITS[model].context_length)
    : undefined;
}

/** The catalog's window, else the packaged one, else undefined. */
export function knownContextLength(model, entries = []) {
  return listedContextLength(model, entries) ?? packagedContextLength(model);
}

/** True when the model's window is below what the agent was tuned for. */
export function derivesWindow(agent, context) {
  const rule = RULES[agent?.id];
  if (!rule) return false;
  const tuned = positive(packagedDefault(agent, rule.anchor));
  return tuned === undefined || context < tuned;
}

/**
 * Where the harness compacts with these resolved values, the reply budget
 * it sends, and whether both plus MEASURED_GROWTH fit in `context`.
 */
export function harnessFit(agent, env, context) {
  const rule = RULES[agent.id];
  const compactAt = rule.compactsAt(env);
  const reply = rule.reply(env);
  return {
    compactAt,
    reply,
    fits: compactAt > 0 && compactAt + reply + MEASURED_GROWTH <= context,
  };
}

function clamp(agent, name, value) {
  const input = agentInputs(agent).find((entry) => entry.name === name);
  let number = Math.floor(Number(value));
  if (input?.min !== undefined) number = Math.max(input.min, number);
  if (input?.max !== undefined) number = Math.min(input.max, number);
  return String(number);
}

/**
 * The derived values for one model, as strings keyed by input name. Names
 * in `explicit` keep their value in `env` and are left out of the result.
 */
export function modelWindowValues(agent, env, model, entries, explicit) {
  const rule = RULES[agent.id];
  if (!rule) return {};
  const context = knownContextLength(model, entries) ?? FALLBACK_CONTEXT_LENGTH;
  const keepDefaults = !derivesWindow(agent, context);
  const view = { ...env };
  const values = {};
  for (const [name, derive] of rule.derive) {
    if (explicit.has(name)) continue;
    const value = keepDefaults
      ? packagedDefault(agent, name)
      : clamp(agent, name, derive(context, view));
    view[name] = value;
    values[name] = value;
  }
  return values;
}

/**
 * Apply per-model windows to resolved inputs. Runs only on a subc launch
 * env, which always carries SUBC_MODEL_METADATA (`[]` when discovery gave
 * no metadata). An agent that writes one catalog entry per model also gets
 * SUBC_MODEL_WINDOWS: one line per model, `ID<TAB>NAME=VALUE...`.
 */
export function applyModelWindows(agent, resolved, explicit) {
  const rule = RULES[agent.id];
  if (!rule || !resolved.MODEL || resolved.SUBC_MODEL_METADATA === undefined)
    return resolved;
  const entries = catalogEntriesFromMetadata(resolved.SUBC_MODEL_METADATA);
  const next = {
    ...resolved,
    ...modelWindowValues(agent, resolved, resolved.MODEL, entries, explicit),
  };
  if (!rule.perModel) return next;
  const catalog = (resolved.SUBCONSCIOUS_MODELS || '')
    .split(/\r?\n/)
    .map((id) => id.trim())
    .filter(Boolean);
  const lines = [...new Set([resolved.MODEL, ...catalog])].map((id) => {
    const values = modelWindowValues(agent, resolved, id, entries, explicit);
    return [id, ...Object.entries(values).map(([k, v]) => `${k}=${v}`)].join(
      '\t',
    );
  });
  return { ...next, SUBC_MODEL_WINDOWS: lines.join('\n') };
}

/** One input's value for a model: its SUBC_MODEL_WINDOWS entry, else env. */
export function modelWindow(env, name, model) {
  for (const line of String(env.SUBC_MODEL_WINDOWS ?? '').split('\n')) {
    const [id, ...fields] = line.split('\t');
    if (id !== model) continue;
    const field = fields.find((entry) => entry.startsWith(`${name}=`));
    if (field) return field.slice(name.length + 1);
  }
  return env[name];
}
