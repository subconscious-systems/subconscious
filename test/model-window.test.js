import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { agentById, PACKAGED_MODELS } from '../bin/agent-data.js';
import { launchPlan, resolveInputs, setupFlags } from '../bin/agent-launch.js';
import { scriptCommand } from '../bin/agent-spawn.js';
import {
  claudeSettingsMaxOutputTokens,
  profileValuesForModel,
  warnUnlistedWindow,
  warnWindowFit,
} from '../bin/agents.js';
import {
  compactionPoint,
  FALLBACK_CONTEXT_LENGTH,
  harnessFit,
  MEASURED_GROWTH,
  modelWindow,
  packagedContextLength,
} from '../bin/model-window.js';
import { resolveModelCatalog } from '../bin/models.js';
import { windowsLaunch } from '../bin/windows/launch.js';
import { windowsSetup } from '../bin/windows/setup.js';
import { launchCommand, run, runSync } from './helpers/agent-command.js';

const MARATHON = 'subconscious/deepseek-v4.1-flash-1214-marathon';
const ONE_M = 'subconscious/deepseek-v4.1-flash-1214';
const UNLISTED = 'subconscious/unlisted';
const ENTRIES = [
  { id: MARATHON, limits: { context_length: 5_000_000 } },
  { id: ONE_M, limits: { context_length: 1_000_000 } },
];

function launchEnv(model, overrides = {}) {
  return {
    GATEWAY_URL: 'https://gateway.example',
    API_KEY: 'sk-test',
    MODEL: model,
    SUBCONSCIOUS_MODELS: [MARATHON, ONE_M, UNLISTED].join('\n'),
    SUBC_MODEL_METADATA: JSON.stringify(ENTRIES),
    SUBC_CLAUDE_SETTINGS: '{"availableModels":[]}',
    ...overrides,
  };
}

const testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'subc-window-test-'));
after(() => fs.rm(testDir, { recursive: true, force: true }));

test('the compaction point leaves room for the reply and growth', () => {
  assert.equal(compactionPoint(5_000_000, 65_536), 4_500_000);
  assert.equal(compactionPoint(1_000_000, 65_536), 868_928);
  assert.equal(compactionPoint(1_000_000, 32_000), 900_000);
  // A small window settles for the largest growth bench measured, and the
  // reply still fits: 200,000 - 128,000 - 23,655.
  assert.equal(MEASURED_GROWTH, 23_655);
  assert.equal(compactionPoint(200_000, 128_000), 48_345);
  assert.equal(compactionPoint(100_000, 32_000), 44_345);
});

const WINDOWS = [
  300_000, 400_000, 500_000, 750_000, 1_000_000, 1_048_576, 1_500_000,
  2_000_000, 2_999_999, 4_000_000, 4_999_999,
];
const REPLIES = [4_096, 16_384, 32_000, 65_536, 128_000, 262_144];
const REPLY_INPUT = {
  'claude-code': 'CLAUDE_CODE_MAX_OUTPUT_TOKENS',
  codex: null,
  pi: 'PI_MAX_TOKENS',
  'deepseek-harness': 'DEEPSEEK_HARNESS_MAX_TOKENS',
};

for (const [id, replyName] of Object.entries(REPLY_INPUT)) {
  test(`${id}: compaction point + reply + measured growth fits every window`, () => {
    const agent = agentById(id);
    for (const window of WINDOWS) {
      for (const reply of replyName ? REPLIES : [undefined]) {
        const model = 'subconscious/sized';
        const env = launchEnv(model, {
          SUBC_MODEL_METADATA: JSON.stringify([
            { id: model, limits: { context_length: window } },
          ]),
          ...(replyName ? { [replyName]: String(reply) } : {}),
        });
        const resolved = launchPlan(agent, { env, prompt: undefined }).env;
        const fit = harnessFit(agent, resolved, window);
        const where = `${id} window=${window} reply=${fit.reply}`;
        if (window >= 500_000) assert.equal(fit.fits, true, where);
        // A window that cannot hold the reply is reported, so it is warned.
        if (!fit.fits) continue;
        assert.ok(fit.compactAt > 0, where);
        assert.ok(
          fit.compactAt + fit.reply + MEASURED_GROWTH <= window,
          `${where}: ${fit.compactAt} + ${fit.reply} + ${MEASURED_GROWTH}`,
        );
      }
    }
  });
}

test('a window too small for the reply is reported and warned about', () => {
  const claude = agentById('claude-code');
  const model = 'subconscious/tiny';
  const env = launchEnv(model, {
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: '128000',
    SUBC_MODEL_METADATA: JSON.stringify([
      { id: model, limits: { context_length: 150_000 } },
    ]),
  });
  const resolved = launchPlan(claude, { env }).env;
  assert.equal(harnessFit(claude, resolved, 150_000).fits, false);
  const lines = [];
  warnWindowFit(claude, resolved, (line) => lines.push(line));
  assert.match(lines.join(''), /150,000-token window of subconscious\/tiny/);
  const fine = [];
  warnWindowFit(
    claude,
    launchPlan(claude, { env: launchEnv(ONE_M) }).env,
    (line) => fine.push(line),
  );
  assert.deepEqual(fine, []);
});

test('Claude Code reads max output tokens from its settings files', async () => {
  const home = path.join(testDir, 'claude-home');
  const project = path.join(testDir, 'claude-project');
  await fs.mkdir(path.join(home, '.claude'), { recursive: true });
  await fs.mkdir(path.join(project, '.claude'), { recursive: true });
  const options = { env: {}, home, cwd: project };
  assert.equal(claudeSettingsMaxOutputTokens(options), undefined);
  await fs.writeFile(
    path.join(home, '.claude', 'settings.json'),
    JSON.stringify({ env: { CLAUDE_CODE_MAX_OUTPUT_TOKENS: '64000' } }),
  );
  await fs.writeFile(
    path.join(project, '.claude', 'settings.local.json'),
    JSON.stringify({ env: { CLAUDE_CODE_MAX_OUTPUT_TOKENS: '96000' } }),
  );
  // The largest value wins: subc cannot tell which file Claude Code reads last.
  assert.equal(claudeSettingsMaxOutputTokens(options), 96_000);
  await fs.writeFile(path.join(project, '.claude', 'settings.json'), '{oops');
  // An unreadable file could hold any value, so assume Claude Code's maximum.
  assert.equal(claudeSettingsMaxOutputTokens(options), 128_000);

  const claude = agentById('claude-code');
  const fromSettings = launchPlan(claude, {
    env: launchEnv(ONE_M, { SUBC_CLAUDE_SETTINGS_MAX_OUTPUT_TOKENS: '64000' }),
  }).env;
  // compactionPoint(1M, 64000) = 870,464, plus 20,000 and 13,000.
  assert.equal(fromSettings.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '903464');
  const capped = launchPlan(claude, {
    env: launchEnv(ONE_M, { SUBC_CLAUDE_SETTINGS_MAX_OUTPUT_TOKENS: '500000' }),
  }).env;
  // A settings value is capped where Claude Code 2.1.311 caps it, 128,000.
  assert.equal(capped.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '839464');
});

test('a launch env reply budget above 128k is honored, not capped', () => {
  // bench sets 262144, and its proxy sends that as max_tokens on the wire.
  const claude = agentById('claude-code');
  const env = launchPlan(claude, {
    env: launchEnv(ONE_M, { CLAUDE_CODE_MAX_OUTPUT_TOKENS: '262144' }),
  }).env;
  // compactionPoint(1M, 262144) = 672,320, plus 20,000 and 13,000.
  assert.equal(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '705320');
  const fit = harnessFit(claude, env, 1_000_000);
  assert.equal(fit.reply, 262_144);
  assert.equal(fit.compactAt, 672_320);
  assert.ok(fit.compactAt + fit.reply <= 1_048_576 - MEASURED_GROWTH);
});

test('Pi --max-tokens sets the reply budget the window leaves room for', async () => {
  const pi = agentById('pi');
  const flags = setupFlags(pi, ['install', '--max-tokens', '131072']);
  assert.deepEqual(flags, { PI_MAX_TOKENS: '131072' });
  assert.deepEqual(setupFlags(pi, ['--context-window=700000']), {
    PI_CONTEXT_WINDOW: '700000',
  });
  const resolved = resolveInputs(pi, launchEnv(MARATHON), flags);
  // compactionPoint(1M, 131072) = 803,392, plus Pi's 16,384 reserve.
  assert.equal(modelWindow(resolved, 'PI_CONTEXT_WINDOW', ONE_M), '819776');

  const piDir = path.join(testDir, 'pi-max-tokens');
  const args = ['install', '--max-tokens', '131072'];
  const command = scriptCommand(
    pi,
    pi.runbook.setup_script,
    args,
    resolveInputs(
      pi,
      { ...process.env, ...launchEnv(MARATHON), PI_CODING_AGENT_DIR: piDir },
      setupFlags(pi, args),
    ),
  );
  const result = runSync(command);
  assert.equal(result.status, 0, result.stderr);
  const config = JSON.parse(
    await fs.readFile(path.join(piDir, 'models.json'), 'utf8'),
  );
  const byId = Object.fromEntries(
    config.providers.subconscious.models.map((m) => [m.id, m]),
  );
  assert.equal(byId[ONE_M].contextWindow, 819_776);
  assert.equal(byId[ONE_M].maxTokens, 131_072);

  const winDir = path.join(testDir, 'pi-max-tokens-win');
  await windowsSetup(
    'pi',
    'install',
    ['--max-tokens', '131072'],
    { ...launchEnv(MARATHON), HOME: testDir, PI_CODING_AGENT_DIR: winDir },
    { log: () => {} },
  );
  const win = JSON.parse(
    await fs.readFile(path.join(winDir, 'models.json'), 'utf8'),
  );
  const winOneM = win.providers.subconscious.models.find((m) => m.id === ONE_M);
  assert.equal(winOneM.contextWindow, 819_776);
  assert.equal(winOneM.maxTokens, 131_072);
});

test('Claude Code keeps its packaged windows on a 5M model', () => {
  const claude = agentById('claude-code');
  const { env } = launchPlan(claude, { env: launchEnv(MARATHON) });
  assert.equal(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '1000000');
  assert.equal(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '3000000');
});

test('Claude Code compacts a 1M model before input plus max_tokens passes 1M', () => {
  const claude = agentById('claude-code');
  const { env } = launchPlan(claude, { env: launchEnv(ONE_M) });
  // Claude Code compacts at window - min(32000, 20000) - 13000 = 900,000,
  // then sends max_tokens 32000: 932,000, with 68,000 left for growth.
  assert.equal(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '933000');
  assert.equal(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '1000000');
  const bigReply = launchPlan(claude, {
    env: launchEnv(ONE_M, { CLAUDE_CODE_MAX_OUTPUT_TOKENS: '64000' }),
  }).env;
  assert.equal(bigReply.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '903464');
});

test('Claude Code keeps the auto-compact window inside its accepted range', () => {
  const claude = agentById('claude-code');
  const small = launchEnv('subconscious/small', {
    SUBC_MODEL_METADATA: JSON.stringify([
      { id: 'subconscious/small', limits: { context_length: 100_000 } },
    ]),
  });
  const { env } = launchPlan(claude, { env: small });
  assert.equal(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '100000');
  assert.equal(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '100000');
});

test('an unlisted model takes the smaller fallback window', () => {
  const claude = agentById('claude-code');
  assert.equal(FALLBACK_CONTEXT_LENGTH, 1_000_000);
  const env = launchPlan(claude, { env: launchEnv(UNLISTED) }).env;
  assert.equal(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '933000');
  assert.equal(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '1000000');
});

test('a failed catalog fetch keeps the packaged windows of known models', () => {
  // packagedCatalog returns no entries when /v1/models fails.
  const failed = { SUBC_MODEL_METADATA: '[]' };
  const codex = resolveInputs(agentById('codex'), launchEnv(MARATHON, failed));
  assert.equal(codex.CODEX_CONTEXT_WINDOW, '5000000');
  assert.equal(codex.CODEX_AUTO_COMPACT_TOKEN_LIMIT, '4500000');
  assert.equal(
    modelWindow(codex, 'CODEX_AUTO_COMPACT_TOKEN_LIMIT', ONE_M),
    '868928',
  );
  const pi = resolveInputs(agentById('pi'), launchEnv(MARATHON, failed));
  assert.equal(pi.PI_CONTEXT_WINDOW, '5000000');
  const dsh = resolveInputs(
    agentById('deepseek-harness'),
    launchEnv(MARATHON, failed),
  );
  assert.equal(dsh.DEEPSEEK_HARNESS_CONTEXT_WINDOW, '5000000');
  const claude = launchPlan(agentById('claude-code'), {
    env: launchEnv(MARATHON, failed),
  }).env;
  assert.equal(claude.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '1000000');
  assert.equal(claude.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '3000000');
  assert.equal(packagedContextLength(MARATHON), 5_000_000);
  assert.equal(packagedContextLength(ONE_M), 1_000_000);
  assert.equal(packagedContextLength(UNLISTED), undefined);
});

test('a value the user sets wins over the model, from env, alias or flag', () => {
  const claude = agentById('claude-code');
  const codex = agentById('codex');
  const fromEnv = resolveInputs(
    claude,
    launchEnv(ONE_M, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '500000' }),
  );
  assert.equal(fromEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '500000');
  assert.equal(fromEnv.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '1000000');
  // Set explicitly to the packaged default, it is still the user's choice.
  const sameAsDefault = resolveInputs(
    claude,
    launchEnv(ONE_M, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1000000' }),
  );
  assert.equal(sameAsDefault.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '1000000');
  const alias = resolveInputs(
    claude,
    launchEnv(ONE_M, { COMPACT_WINDOW: '400000' }),
  );
  assert.equal(alias.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '400000');
  const flagged = resolveInputs(codex, launchEnv(ONE_M), {
    CODEX_CONTEXT_WINDOW: '700000',
  });
  assert.equal(flagged.CODEX_CONTEXT_WINDOW, '700000');
  assert.equal(flagged.CODEX_MAX_CONTEXT_WINDOW, '700000');
  // The compaction point follows the smaller window the user chose.
  assert.equal(flagged.CODEX_AUTO_COMPACT_TOKEN_LIMIT, '568928');
});

test('without a subc launch env the packaged defaults apply', () => {
  const codex = agentById('codex');
  const env = launchEnv(ONE_M);
  delete env.SUBC_MODEL_METADATA;
  const resolved = resolveInputs(codex, env);
  assert.equal(resolved.CODEX_CONTEXT_WINDOW, '5000000');
  assert.equal(resolved.SUBC_MODEL_WINDOWS, undefined);
});

test('profile values that still hold the template default follow the model', () => {
  const claude = agentById('claude-code');
  const values = profileValuesForModel(claude, {
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1000000',
    CLAUDE_CODE_MAX_CONTEXT_TOKENS: '2000000',
    MAX_SUBAGENT_SPAWN_DEPTH: '1',
  });
  assert.deepEqual(values, {
    CLAUDE_CODE_MAX_CONTEXT_TOKENS: '2000000',
    MAX_SUBAGENT_SPAWN_DEPTH: '1',
  });
});

test('the launch warns only for a model it knows no window for', () => {
  const claude = agentById('claude-code');
  const lines = [];
  const log = (line) => lines.push(line);
  warnUnlistedWindow(claude, ONE_M, ENTRIES, log);
  warnUnlistedWindow(claude, MARATHON, [], log);
  assert.deepEqual(lines, [], 'a packaged window needs no warning');
  warnUnlistedWindow(claude, UNLISTED, ENTRIES, log);
  assert.match(
    lines.join(''),
    /No context window is known for subconscious\/unlisted; compaction assumes 1,000,000 tokens/,
  );
  warnUnlistedWindow(agentById('opencode'), UNLISTED, [], log);
  assert.equal(lines.length, 1, 'OpenCode sets its own limits per model');
});

test('each catalog model gets its own window for Codex, Pi and DSH', () => {
  const codex = resolveInputs(agentById('codex'), launchEnv(MARATHON));
  assert.equal(codex.CODEX_AUTO_COMPACT_TOKEN_LIMIT, '4500000');
  assert.equal(
    modelWindow(codex, 'CODEX_AUTO_COMPACT_TOKEN_LIMIT', ONE_M),
    '868928',
  );
  assert.equal(modelWindow(codex, 'CODEX_CONTEXT_WINDOW', ONE_M), '1000000');
  assert.equal(
    modelWindow(codex, 'CODEX_MAX_CONTEXT_WINDOW', MARATHON),
    '5000000',
  );
  const pi = resolveInputs(agentById('pi'), launchEnv(MARATHON));
  assert.equal(pi.PI_CONTEXT_WINDOW, '5000000');
  // Pi compacts at window - 16384: 868,928 for a 1M model.
  assert.equal(modelWindow(pi, 'PI_CONTEXT_WINDOW', ONE_M), '885312');
  const dsh = resolveInputs(agentById('deepseek-harness'), launchEnv(ONE_M));
  assert.equal(dsh.DEEPSEEK_HARNESS_CONTEXT_WINDOW, '1000000');
  assert.equal(
    modelWindow(dsh, 'DEEPSEEK_HARNESS_CONTEXT_WINDOW', MARATHON),
    '5000000',
  );
  const explicit = resolveInputs(
    agentById('pi'),
    launchEnv(MARATHON, { PI_CONTEXT_WINDOW: '300000' }),
  );
  assert.equal(modelWindow(explicit, 'PI_CONTEXT_WINDOW', ONE_M), '300000');
});

async function fakeBinary(name, script) {
  const dir = path.join(testDir, `${name}-bin`);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, name), script, { mode: 0o755 });
  return dir;
}

test('the Codex runbook writes each model its own window and threshold', async () => {
  const captured = path.join(testDir, 'codex-catalog.json');
  const bin = await fakeBinary(
    'codex',
    `#!/bin/sh
[ "$1" = "--version" ] && { echo 'codex-cli 0.175.0'; exit 0; }
for arg in "$@"; do
  case "$arg" in model_catalog_json=*) cp "\${arg#model_catalog_json=}" "${captured}" ;; esac
done
`,
  );
  const result = runSync(
    launchCommand('codex', {
      env: {
        ...process.env,
        ...launchEnv(MARATHON),
        HOME: testDir,
        PATH: `${bin}:${process.env.PATH}`,
      },
    }),
  );
  assert.equal(result.status, 0, result.stderr);
  const catalog = JSON.parse(await fs.readFile(captured, 'utf8'));
  const bySlug = Object.fromEntries(catalog.models.map((m) => [m.slug, m]));
  assert.equal(bySlug[MARATHON].context_window, 5_000_000);
  assert.equal(bySlug[MARATHON].auto_compact_token_limit, 4_500_000);
  assert.equal(bySlug[ONE_M].context_window, 1_000_000);
  assert.equal(bySlug[ONE_M].max_context_window, 1_000_000);
  assert.equal(bySlug[ONE_M].auto_compact_token_limit, 868_928);
  assert.equal(bySlug[UNLISTED].auto_compact_token_limit, 868_928);
});

test('the Pi runbook writes each model its own window', async () => {
  const piDir = path.join(testDir, 'pi-agent');
  const bin = await fakeBinary('pi', '#!/bin/sh\nexit 0\n');
  const result = runSync(
    launchCommand('pi', {
      env: {
        ...process.env,
        ...launchEnv(MARATHON),
        PI_CODING_AGENT_DIR: piDir,
        PATH: `${bin}:${process.env.PATH}`,
      },
    }),
  );
  assert.equal(result.status, 0, result.stderr);
  const config = JSON.parse(
    await fs.readFile(path.join(piDir, 'models.json'), 'utf8'),
  );
  const byId = Object.fromEntries(
    config.providers.subconscious.models.map((m) => [m.id, m.contextWindow]),
  );
  assert.deepEqual(byId, {
    [MARATHON]: 5_000_000,
    [ONE_M]: 885_312,
    [UNLISTED]: 885_312,
  });
});

test('the DSH runbook writes each model its own window', async () => {
  const copy = path.join(testDir, 'dsh-overlay.yml');
  const bin = await fakeBinary(
    'dsh',
    `#!/usr/bin/env bash
previous=''
for argument in "$@"; do
  if [[ "$previous" == '--patch' ]]; then cp "$argument" "${copy}"; fi
  previous="$argument"
done
`,
  );
  const result = await run(
    launchCommand('deepseek-harness', {
      env: {
        ...process.env,
        ...launchEnv(ONE_M),
        TMPDIR: testDir,
        PATH: `${bin}:${process.env.PATH}`,
      },
    }),
  );
  assert.equal(result.code, 0, result.stderr);
  const overlay = await fs.readFile(copy, 'utf8');
  assert.match(overlay, /defaultContextWindow: 1000000\n/);
  const windows = [
    ...overlay.matchAll(/- id: '([^']+)'[\s\S]*?contextWindow: (\d+)/g),
  ].map(([, id, window]) => [id, Number(window)]);
  assert.deepEqual(Object.fromEntries(windows), {
    [ONE_M]: 1_000_000,
    [MARATHON]: 5_000_000,
    [UNLISTED]: 1_000_000,
  });
});

test('Windows writes each model its own Codex and Pi window', async (t) => {
  const env = {
    ...launchEnv(MARATHON),
    HOME: testDir,
    USERPROFILE: testDir,
    APPDATA: testDir,
  };
  const spec = await windowsLaunch('codex', [], env, {
    tempRoot: testDir,
    codexVersion: () => '0.175.0',
  });
  t.after(spec.cleanup);
  const file = spec.args
    .find((arg) => arg.startsWith('model_catalog_json='))
    .slice('model_catalog_json='.length);
  const catalog = JSON.parse(await fs.readFile(JSON.parse(file), 'utf8'));
  const bySlug = Object.fromEntries(catalog.models.map((m) => [m.slug, m]));
  assert.equal(bySlug[MARATHON].auto_compact_token_limit, 4_500_000);
  assert.equal(bySlug[ONE_M].auto_compact_token_limit, 868_928);
  assert.equal(bySlug[ONE_M].context_window, 1_000_000);

  const piDir = path.join(testDir, 'win-pi');
  await windowsSetup(
    'pi',
    'install',
    [],
    {
      ...env,
      PI_CODING_AGENT_DIR: piDir,
    },
    { log: () => {} },
  );
  const config = JSON.parse(
    await fs.readFile(path.join(piDir, 'models.json'), 'utf8'),
  );
  const byId = Object.fromEntries(
    config.providers.subconscious.models.map((m) => [m.id, m.contextWindow]),
  );
  assert.equal(byId[MARATHON], 5_000_000);
  assert.equal(byId[ONE_M], 885_312);
});

test('a pinned catalog without metadata reads limits but keeps its ids', async () => {
  const previous = process.env.SUBC_MODEL_METADATA;
  delete process.env.SUBC_MODEL_METADATA;
  try {
    const catalog = await resolveModelCatalog({
      baseUrl: 'https://gateway.example',
      apiKey: 'key',
      selectedModel: ONE_M,
      pinnedModels: `${ONE_M}\n${UNLISTED}\n`,
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          data: ENTRIES.map((entry) => ({ ...entry, schema_version: '1' })),
        }),
      }),
    });
    assert.equal(catalog.source, 'pinned');
    assert.deepEqual(catalog.models, [ONE_M, UNLISTED]);
    assert.equal(
      catalog.entries.find((e) => e.id === ONE_M).limits.context_length,
      1_000_000,
    );
    const failed = await resolveModelCatalog({
      baseUrl: 'https://gateway.example',
      apiKey: 'key',
      selectedModel: ONE_M,
      pinnedModels: ONE_M,
      fetchImpl: async () => {
        throw new Error('offline');
      },
    });
    assert.deepEqual(failed.entries, []);
    assert.equal(failed.error, null);
  } finally {
    if (previous !== undefined) process.env.SUBC_MODEL_METADATA = previous;
  }
});

// In subc's packaged model list, but no catalog we can read lists them
// (profile key and bench key, 2026-12-21), so their windows are unknown.
const UNKNOWN_WINDOW_MODELS = [
  'subconscious/glm-5.2',
  'subconscious/tim-qwen3.6-27b',
  'subconscious/deepseek-v4-flash-marathon',
];

test('every packaged model has a known window or is listed as unknown', () => {
  for (const model of PACKAGED_MODELS) {
    const known = packagedContextLength(model) !== undefined;
    const unknown = UNKNOWN_WINDOW_MODELS.includes(model);
    assert.ok(
      known !== unknown,
      `${model}: add it to model_limits in shared.json, or to UNKNOWN_WINDOW_MODELS`,
    );
  }
  for (const model of UNKNOWN_WINDOW_MODELS) {
    assert.ok(
      PACKAGED_MODELS.includes(model),
      `${model} is no longer packaged`,
    );
    const codex = resolveInputs(
      agentById('codex'),
      launchEnv(model, { SUBC_MODEL_METADATA: '[]' }),
    );
    assert.equal(codex.CODEX_CONTEXT_WINDOW, String(FALLBACK_CONTEXT_LENGTH));
  }
});
