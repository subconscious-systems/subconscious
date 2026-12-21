import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { agentById } from '../bin/agent-data.js';
import { launchPlan, resolveInputs } from '../bin/agent-launch.js';
import { profileValuesForModel, warnUnlistedWindow } from '../bin/agents.js';
import {
  compactionPoint,
  FALLBACK_CONTEXT_LENGTH,
  modelWindow,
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
  // A tiny window never compacts below half of it.
  assert.equal(compactionPoint(100_000, 32_000), 50_000);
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
  const codex = agentById('codex');
  assert.equal(FALLBACK_CONTEXT_LENGTH, 1_000_000);
  const env = launchPlan(claude, { env: launchEnv(UNLISTED) }).env;
  assert.equal(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '933000');
  const noMetadata = resolveInputs(
    codex,
    launchEnv(MARATHON, { SUBC_MODEL_METADATA: '[]' }),
  );
  assert.equal(noMetadata.CODEX_AUTO_COMPACT_TOKEN_LIMIT, '868928');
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

test('the launch warns when the catalog lists no window for the model', () => {
  const claude = agentById('claude-code');
  const lines = [];
  warnUnlistedWindow(claude, ONE_M, ENTRIES, (line) => lines.push(line));
  assert.deepEqual(lines, []);
  warnUnlistedWindow(claude, UNLISTED, ENTRIES, (line) => lines.push(line));
  assert.match(
    lines.join(''),
    /lists no context window for subconscious\/unlisted; compaction assumes 1,000,000 tokens/,
  );
  warnUnlistedWindow(agentById('opencode'), UNLISTED, [], (line) =>
    lines.push(line),
  );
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
