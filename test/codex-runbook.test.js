import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { AGENTS } from '../bin/agent-data.js';
import {
  launchCommand,
  runSync,
  setupCommand,
} from './helpers/agent-command.js';

const testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'subc-codex-test-'));
const fakeCodex = path.join(testDir, 'codex');
const capturedCatalog = path.join(testDir, 'catalog.json');

const capturedArgs = path.join(testDir, 'args.txt');
const capturedEnv = path.join(testDir, 'env.txt');
const setupEnv = {
  ...process.env,
  HOME: testDir,
  GATEWAY_URL: 'https://gateway.example',
  API_KEY: 'sk-test',
  MODEL: 'subconscious/glm-5.3-marathon',
};

await fs.writeFile(
  fakeCodex,
  `#!/bin/sh
# The runbook probes the installed Codex version before it execs codex; a
# probe prints only the version and touches no capture file. It also counts
# itself when CODEX_PROBE_LOG is set, so a test can tell how many probes a
# whole launch made.
if [ "$1" = "--version" ]; then
  [ -n "$CODEX_PROBE_LOG" ] && printf 'probe\\n' >> "$CODEX_PROBE_LOG"
  printf 'codex-cli %s\\n' "\${FAKE_CODEX_VERSION:-0.175.0}"
  exit 0
fi
# Recording the argv is optional: tests that only care about the catalog do not
# set CAPTURED_ARGS, and the stub must not fail them.
[ -n "$CAPTURED_ENV" ] && env >"$CAPTURED_ENV"
[ -n "$CAPTURED_ARGS" ] && : > "$CAPTURED_ARGS"
for arg in "$@"; do
  [ -n "$CAPTURED_ARGS" ] && printf '%s\\n' "$arg" >> "$CAPTURED_ARGS"
  case "$arg" in
    model_catalog_json=*) cp "\${arg#model_catalog_json=}" "$CAPTURED_CATALOG" ;;
  esac
done
`,
  { mode: 0o755 },
);

after(async () => {
  await fs.rm(testDir, { recursive: true, force: true });
});

test('Codex advertises image input for DeepSeek V4.1 only, selected or in the picker', async () => {
  const visionModel = 'subconscious/deepseek-v4.1-flash-marathon';
  const otherModel = 'subconscious/deepseek-v4-flash-marathon';
  for (const selected of [visionModel, otherModel]) {
    const result = runSync(
      launchCommand('codex', {
        env: {
          ...process.env,
          PATH: `${testDir}:${process.env.PATH}`,
          GATEWAY_URL: 'https://gateway.example',
          API_KEY: 'sk-test',
          MODEL: selected,
          SUBCONSCIOUS_MODELS: [
            otherModel,
            visionModel,
            `${visionModel}-other`,
          ].join('\n'),
          CODEX_DIR: path.join(testDir, '.codex'),
          CAPTURED_CATALOG: capturedCatalog,
        },
      }),
    );
    assert.equal(result.status, 0, result.stderr);
    const catalog = JSON.parse(await fs.readFile(capturedCatalog, 'utf8'));
    assert.equal(catalog.models[0].slug, selected);
    for (const model of catalog.models) {
      assert.deepEqual(
        model.input_modalities,
        model.slug === visionModel ? ['text', 'image'] : ['text'],
        model.slug,
      );
    }
  }
});

// Runs the runbook against the stub `codex` above and returns the model catalog
// it generated. `env` overrides are layered on top of the shared defaults.
// CODEX_API_KEY mirrors what runbookEnv always sets for the agent's own key
// name, so the stub sees the same launch a real subc codex builds.
async function captureCatalog(env = {}) {
  const result = runSync(
    launchCommand('codex', {
      env: {
        ...process.env,
        PATH: `${testDir}:${process.env.PATH}`,
        GATEWAY_URL: 'https://gateway.example',
        API_KEY: 'sk-test',
        CODEX_API_KEY: 'sk-test',
        MODEL: 'subconscious/glm-5.3-marathon',
        CODEX_DIR: path.join(testDir, '.codex'),
        CAPTURED_CATALOG: capturedCatalog,
        CAPTURED_ARGS: capturedArgs,
        CAPTURED_ENV: capturedEnv,
        ...env,
      },
    }),
  );

  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(await fs.readFile(capturedCatalog, 'utf8'));
}

// The `-c key=value` overrides the runbook handed to Codex on the last launch.
async function captureArgs(env = {}) {
  await captureCatalog(env);
  const args = (await fs.readFile(capturedArgs, 'utf8'))
    .split('\n')
    .filter(Boolean);
  assertConfigFlagsPaired(args);
  return args;
}

/**
 * Every -c flag must keep a config-assignment value word shaped `key=`: a
 * template rewrite that drops or reorders pairs makes real Codex read the
 * next word as the value and reject the whole launch. The stub records
 * argv words without parsing them, so every captured argv is checked here.
 */
function assertConfigFlagsPaired(args) {
  assert.ok(
    !args.some(
      (arg, i) =>
        arg === '-c' &&
        !(args[i + 1] && /^[A-Za-z0-9_.]+[=]/.test(args[i + 1])),
    ),
    `a -c flag lost its value: ${args.join(' ')}`,
  );
}

test('Codex catalog advertises the configured priority service tier', async () => {
  const catalog = await captureCatalog();
  assert.deepEqual(catalog.models[0].service_tiers, [
    {
      id: 'priority',
      name: 'Priority',
      description:
        'Route requests through the configured priority service tier',
    },
  ]);
});

test('Codex catalog enables multi-agent v2 so subagent tools are registered', async () => {
  const catalog = await captureCatalog();
  // This field selects which implementation Codex offers, not whether it
  // offers one: "v2" gives the `collaboration` namespace, while an empty or
  // missing value falls back to the older `multi_agent_v1` namespace, whose
  // tool set this gateway has never been exercised against.
  for (const model of catalog.models) {
    assert.equal(model.multi_agent_version, 'v2', model.slug);
  }
});

test('Codex catalog declares the reasoning levels it accepts', async () => {
  // An empty list means "supports nothing", and Codex validates a subagent's
  // reasoning effort against it, so spawn_agent fails with "Reasoning effort
  // `medium` is not supported ... Supported reasoning efforts:" and no values.
  const catalog = await captureCatalog();
  for (const model of catalog.models) {
    const efforts = (model.supported_reasoning_levels || []).map(
      (l) => l.effort,
    );
    assert.deepEqual(
      efforts,
      ['none', 'low', 'medium', 'high', 'max'],
      `${model.slug} advertised ${JSON.stringify(efforts)}`,
    );
  }
});

test('Codex catalog opts out of responses-lite', async () => {
  const catalog = await captureCatalog();
  // responses-lite makes Codex send an OpenAI-internal header that
  // non-OpenAI backends reject outright.
  for (const model of catalog.models) {
    assert.equal(model.use_responses_lite, false, model.slug);
  }
});

test('CODEX_MULTI_AGENT_VERSION overrides the catalog value', async () => {
  const catalog = await captureCatalog({ CODEX_MULTI_AGENT_VERSION: 'v1' });
  assert.equal(catalog.models[0].multi_agent_version, 'v1');
});

test('an empty CODEX_MULTI_AGENT_VERSION leaves multi-agent unset', async () => {
  const catalog = await captureCatalog({ CODEX_MULTI_AGENT_VERSION: '' });
  for (const model of catalog.models) {
    assert.equal(model.multi_agent_version, null, model.slug);
  }
});

test('Codex launch caps subagent concurrency with the documented key', async () => {
  // `agents.max_threads` is only a legacy alias, and Codex documents no
  // nesting-depth limit at all, so concurrency is the only real lever.
  const args = await captureArgs({ MAX_CONCURRENT_SUBAGENTS: '3' });
  assert.ok(
    args.includes('agents.max_concurrent_threads_per_session=3'),
    args.join(' '),
  );
  assert.ok(args.includes('agents.interrupt_message=true'), args.join(' '));
  assert.ok(
    !args.some((arg) => arg.startsWith('agents.max_depth=')),
    'agents.max_depth is not a real Codex key and must not be passed',
  );
});

test('Codex launch keeps subagents off the parent max reasoning effort', async () => {
  // A subagent turn is one uninterrupted think; inheriting max makes every
  // delegated subtask look like a hang.
  //
  // Low rather than medium: the gateway rounds medium up to high for GLM, and
  // at high a subagent given an open-ended task never writes the closing
  // `</think>`, so the turn returns as prose with no tool call and the agent
  // reports success having written nothing.
  const args = await captureArgs();
  assert.ok(
    args.includes('agents.default_subagent_reasoning_effort=low'),
    args.join(' '),
  );
});

test('CODEX_SUBAGENT_REASONING_EFFORT can be overridden or cleared', async () => {
  const high = await captureArgs({ CODEX_SUBAGENT_REASONING_EFFORT: 'high' });
  assert.ok(
    high.includes('agents.default_subagent_reasoning_effort=high'),
    high.join(' '),
  );

  const cleared = await captureArgs({ CODEX_SUBAGENT_REASONING_EFFORT: '' });
  assert.ok(
    !cleared.some((arg) =>
      arg.startsWith('agents.default_subagent_reasoning_effort='),
    ),
    cleared.join(' '),
  );
});

test('an empty CODEX_MULTI_AGENT_VERSION disables subagents outright', async () => {
  // Clearing the catalog field alone only downgrades Codex to multi-agent v1
  // (the `multi_agent_v1` namespace), which this gateway has never been
  // exercised against. `agents.enabled=false` is the real off switch.
  const args = await captureArgs({ CODEX_MULTI_AGENT_VERSION: '' });
  assert.ok(args.includes('agents.enabled=false'), args.join(' '));
  assert.ok(
    !args.some((arg) => arg.startsWith('agents.max_concurrent')),
    'concurrency bounds are meaningless with subagents off',
  );
});

test('Codex launch allows a silent think longer than five minutes', async () => {
  // The marathon models at max reasoning effort go quiet for longer than the
  // old 300s ceiling, and a subagent turn is one uninterrupted think, so the
  // stream was cut while work was still running.
  const args = await captureArgs();
  const timeout = args.find((arg) =>
    arg.startsWith('model_providers.subconscious.stream_idle_timeout_ms='),
  );
  assert.ok(timeout, args.join(' '));
  const ms = Number(timeout.split('=')[1]);
  assert.ok(ms > 300000, `expected more than 300000ms, got ${ms}`);
});

test('CODEX_STREAM_IDLE_TIMEOUT_MS overrides the stream idle timeout', async () => {
  const args = await captureArgs({ CODEX_STREAM_IDLE_TIMEOUT_MS: '1800000' });
  assert.ok(
    args.includes(
      'model_providers.subconscious.stream_idle_timeout_ms=1800000',
    ),
    args.join(' '),
  );
});

test('Codex keeps the gateway key out of its shell snapshots', async () => {
  // Codex writes every exported variable of its environment into
  // ~/.codex/shell_snapshots/*.sh, mode 644, and a killed session leaves the
  // file behind (openai/codex#30971). The exclude list names every variable
  // subc itself gives the gateway key, so none of them lands in the snapshot.
  // SUBC_API_KEY is included because the caller's environment often carries
  // the key under that name too (the launch inherits it), and it reaches
  // Codex even though subc never sets it.
  const args = await captureArgs();
  assert.ok(
    args.includes(
      'shell_environment_policy.exclude=["SUBCONSCIOUS_API_KEY","CODEX_API_KEY","API_KEY","SUBC_API_KEY"]',
    ),
    args.join(' '),
  );
});

test('Codex receives the gateway key only as SUBCONSCIOUS_API_KEY', async () => {
  // Only SUBCONSCIOUS_API_KEY is read, through
  // model_providers.subconscious.env_key. API_KEY, CODEX_API_KEY and
  // SUBC_API_KEY would do nothing but sit in the shell snapshot, so they
  // never reach the process: runbookEnv sets the first two, the caller's
  // environment can carry all three, and the runbook's env entries drop
  // them again.
  await captureCatalog({ SUBC_API_KEY: 'sk-test' });
  const lines = (await fs.readFile(capturedEnv, 'utf8')).split('\n');
  assert.ok(
    lines.includes('SUBCONSCIOUS_API_KEY=sk-test'),
    'the gateway credential must still reach Codex',
  );
  for (const name of ['API_KEY', 'CODEX_API_KEY', 'SUBC_API_KEY']) {
    assert.ok(
      !lines.some((line) => line.startsWith(`${name}=`)),
      `${name} must not reach the Codex process`,
    );
  }
});

test('the launch still authenticates and compacts after the snapshot guard', async () => {
  const args = await captureArgs();
  assert.ok(
    args.includes('model_providers.subconscious.env_key=SUBCONSCIOUS_API_KEY'),
    args.join(' '),
  );
  const catalog = JSON.parse(await fs.readFile(capturedCatalog, 'utf8'));
  assert.equal(
    catalog.models[0].auto_compact_token_limit,
    4500000,
    'the compaction threshold must still be written into the catalog',
  );
});

test('a codex launch probes the installed version exactly once', async () => {
  // Reading the version gates the shell-snapshot decision, and starting the
  // codex binary twice per launch (once in the launcher, once again in the
  // runbook) is pure startup cost. The launcher probes and hands the runbook
  // what it read, so a whole launch runs `codex --version` once.
  const probeLog = path.join(testDir, 'codex-probes');
  const { args } = await captureCliResult({ CODEX_PROBE_LOG: probeLog });
  const probes = (await fs.readFile(probeLog, 'utf8')).trim().split('\n');
  assert.equal(probes.length, 1, `expected one probe, saw: ${probes.join()}`);
  // What the one probe read is what gated the launch: the stub's default
  // version honors the exclude list, so snapshots stay on.
  assert.ok(!args.includes('features.shell_snapshot=false'), args.join(' '));
});

test('a caller-set SUBC_CODEX_VERSION is discarded before the launch', async () => {
  // The runbook trusts SUBC_CODEX_VERSION to skip its own probe, so an
  // inherited value must never reach it: a stale or hand-set value claiming a
  // fixed codex would silently turn the snapshot guard off. runbookEnv
  // recomputes it from this launch's own probe, and the runbook drops it
  // before codex runs, so it never reaches the Codex environment either.
  const { args } = await captureCliResult({
    SUBC_CODEX_VERSION: '9.9.9',
    FAKE_CODEX_VERSION: '0.143.0',
  });
  assert.ok(
    args.includes('features.shell_snapshot=false'),
    `the probed 0.143.0 must win the gate over the caller's value: ${args.join(' ')}`,
  );
  const lines = (await fs.readFile(capturedEnv, 'utf8')).split('\n');
  assert.ok(
    !lines.some((line) => line.startsWith('SUBC_CODEX_')),
    'internal policy plumbing must not reach Codex',
  );
});

test('an old Codex turns shell snapshots off entirely', async () => {
  // Codex applies shell_environment_policy.exclude to snapshots only since
  // 0.158.0 (openai/codex#48099). On older versions the exclude list would
  // not keep the key out of ~/.codex/shell_snapshots, so subc writes no
  // snapshot at all there instead (openai/codex#30971). A version that
  // cannot be read fails closed the same way: a wrapper can hide or
  // reformat `codex --version`, and trusting the read would let an old
  // Codex behind such a wrapper write the key into its snapshots.
  // A pre-release such as 0.158.0-rc.2 sorts before 0.158.0 by semver and is
  // cut from before the fix, so it is guarded like an old version instead of
  // passing as the release it builds toward.
  const guarded = [];
  for (const version of ['0.143.0', '0.158.0-beta.1', '0.158.0-rc.2']) {
    const args = await captureArgs({ FAKE_CODEX_VERSION: version });
    assert.ok(
      args.includes('features.shell_snapshot=false'),
      `${version} must turn snapshots off: ${args.join(' ')}`,
    );
    guarded.push(args);
  }
  const unreadable = await captureArgs({ FAKE_CODEX_VERSION: 'unknown' });
  assert.ok(
    unreadable.includes('features.shell_snapshot=false'),
    unreadable.join(' '),
  );
  for (const args of [...guarded, unreadable]) {
    // The inserted words are template words, so the {tempFile} substitution
    // still has to reach the catalog flag past them.
    const flag = args.find((arg) => arg.startsWith('model_catalog_json='));
    assert.ok(flag, args.join(' '));
    await fs.access(flag.slice('model_catalog_json='.length));
    // The argv rewrite stays well formed: every -c word is immediately
    // followed by its value, so no flag is left dangling in front of the
    // next pair's value.
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '-c') {
        assert.ok(
          i + 1 < args.length && args[i + 1] !== '-c',
          `dangling -c in ${args.join(' ')}`,
        );
      }
    }
  }
  for (const version of ['0.158.0', '0.175.0']) {
    const recent = await captureArgs({ FAKE_CODEX_VERSION: version });
    assert.ok(
      !recent.includes('features.shell_snapshot=false'),
      `${version} honors the exclude list and keeps snapshots: ${recent.join(' ')}`,
    );
  }
});

test('a passed version gates shell snapshots exactly like a probed one', async () => {
  // The launcher hands the runbook the version it probed itself as
  // SUBC_CODEX_VERSION, so the runbook can skip its own probe. The same gate
  // has to hold for a passed value: an old codex or a pre-release of 0.158.0
  // turns snapshots off, a release from the fix onward does not, and a value
  // that is not a version is ignored in favor of the probe.
  for (const version of ['0.143.0', '0.158.0-beta.1', '0.158.0-rc.2']) {
    const args = await captureArgs({
      SUBC_CODEX_VERSION: version,
      FAKE_CODEX_VERSION: '0.175.0',
    });
    assert.ok(
      args.includes('features.shell_snapshot=false'),
      `a passed ${version} must turn snapshots off: ${args.join(' ')}`,
    );
  }
  for (const version of ['0.158.0', '0.175.0']) {
    const args = await captureArgs({
      SUBC_CODEX_VERSION: version,
      FAKE_CODEX_VERSION: '0.143.0',
    });
    assert.ok(
      !args.includes('features.shell_snapshot=false'),
      `a passed ${version} honors the exclude list and keeps snapshots: ${args.join(' ')}`,
    );
  }
  const unreadablePassed = await captureArgs({
    SUBC_CODEX_VERSION: 'garbage',
    FAKE_CODEX_VERSION: '0.143.0',
  });
  assert.ok(
    unreadablePassed.includes('features.shell_snapshot=false'),
    `an unparseable passed value must fall back to the probe: ${unreadablePassed.join(' ')}`,
  );
});

test('the Codex help tells users to delete old snapshot files', () => {
  // Earlier launches could write the gateway key into
  // ~/.codex/shell_snapshots; users have to remove those files themselves.
  const cli = new URL('../bin/cli.js', import.meta.url).pathname;
  const result = spawnSync(process.execPath, [cli, 'codex', 'help'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: testDir,
      SUBC_CONFIG_DIR: path.join(testDir, 'subc'),
      SUBC_DISABLE_UPDATE_CHECK: '1',
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /shell_snapshots/);
});

// The real `subc codex headless` launch against the stub codex, captured
// through the full pipeline: cli.js builds the launch env — including the
// user's own exclude list from CODEX_DIR/config.toml — the runbook rewrites
// the argv, and the stub records what Codex finally receives. The
// launchPlan-level tests above cannot see any of that, because subc's
// runbookEnv step is what computes the policy plumbing.
const cliPath = new URL('../bin/cli.js', import.meta.url).pathname;

async function captureCliResult(
  env = {},
  { cwd, argv: passthrough = [] } = {},
) {
  const result = spawnSync(
    process.execPath,
    [cliPath, 'codex', 'headless', 'run a shell command', ...passthrough],
    {
      encoding: 'utf8',
      cwd,
      env: {
        ...process.env,
        PATH: `${testDir}:${process.env.PATH}`,
        HOME: testDir,
        SUBC_CONFIG_DIR: path.join(testDir, 'subc'),
        SUBC_DISABLE_UPDATE_CHECK: '1',
        GATEWAY_URL: 'https://gateway.example',
        API_KEY: 'sk-test',
        CODEX_API_KEY: 'sk-test',
        SUBC_API_KEY: 'sk-test',
        MODEL: 'subconscious/glm-5.3-marathon',
        SUBCONSCIOUS_MODELS: 'subconscious/glm-5.3-marathon',
        CODEX_DIR: path.join(testDir, '.codex'),
        CAPTURED_ARGS: capturedArgs,
        CAPTURED_ENV: capturedEnv,
        ...env,
      },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  const args = (await fs.readFile(capturedArgs, 'utf8'))
    .split('\n')
    .filter(Boolean);
  assertConfigFlagsPaired(args);
  return { args, stderr: result.stderr };
}

async function captureCliArgs(env = {}, options = {}) {
  return (await captureCliResult(env, options)).args;
}

test("the launch unions the user's own Codex exclude list", async () => {
  // A -c shell_environment_policy.exclude replaces the user's own
  // config.toml list (Codex keeps one), so without the union the launch
  // would put the very values they hid into ~/.codex/shell_snapshots
  // (openai/codex#30971). Their names ride along after subc's own.
  const codexDir = path.join(testDir, 'user-config');
  await fs.mkdir(codexDir, { recursive: true });
  await fs.writeFile(
    path.join(codexDir, 'config.toml'),
    '[shell_environment_policy]\nexclude = ["MY_CUSTOM_VALUE"]\n',
  );
  const args = await captureCliArgs({ CODEX_DIR: codexDir });
  assert.ok(
    args.includes(
      'shell_environment_policy.exclude=["SUBCONSCIOUS_API_KEY","CODEX_API_KEY","API_KEY","SUBC_API_KEY","MY_CUSTOM_VALUE"]',
    ),
    args.join(' '),
  );
  // A list across lines, with comments and a name subc already has: every
  // new name arrives, and none is duplicated.
  const multiline = path.join(testDir, 'user-config-multiline');
  await fs.mkdir(multiline, { recursive: true });
  await fs.writeFile(
    path.join(multiline, 'config.toml'),
    [
      '# their own hides',
      '[shell_environment_policy]',
      'exclude = [',
      '  "THEIR_FIRST",',
      '  "THEIR_SECOND",  # trailing comment',
      '  "SUBCONSCIOUS_API_KEY",',
      ']',
      '',
    ].join('\n'),
  );
  const wide = await captureCliArgs({ CODEX_DIR: multiline });
  assert.ok(
    wide.includes(
      'shell_environment_policy.exclude=["SUBCONSCIOUS_API_KEY","CODEX_API_KEY","API_KEY","SUBC_API_KEY","THEIR_FIRST","THEIR_SECOND"]',
    ),
    wide.join(' '),
  );
  // A profile config file is a layer too: Codex loads
  // $CODEX_HOME/<name>.config.toml for the selected profile and honors its
  // [shell_environment_policy], and subc cannot know which profile (if any)
  // the passthrough args select, so every profile file's names ride along.
  const profileHome = path.join(testDir, 'user-config-profile');
  await fs.mkdir(profileHome, { recursive: true });
  await fs.writeFile(
    path.join(profileHome, 'work.config.toml'),
    '[shell_environment_policy]\nexclude = ["PROFILE_SECRET"]\n',
  );
  const withProfile = await captureCliArgs({ CODEX_DIR: profileHome });
  assert.ok(
    withProfile.includes(
      'shell_environment_policy.exclude=["SUBCONSCIOUS_API_KEY","CODEX_API_KEY","API_KEY","SUBC_API_KEY","PROFILE_SECRET"]',
    ),
    withProfile.join(' '),
  );
  // The plumbing never reaches the Codex process, and neither does the key
  // under any other name.
  const lines = (await fs.readFile(capturedEnv, 'utf8')).split('\n');
  assert.ok(
    !lines.some((line) => /^SUBC_CODEX_/.test(line)),
    'internal policy plumbing must not reach Codex',
  );
  assert.ok(
    !lines.some((line) => /^(API_KEY|CODEX_API_KEY|SUBC_API_KEY)=/.test(line)),
    'the key must not reach Codex under any other name',
  );
});

test('the launch unions a trusted project config into the exclude list', async () => {
  // Codex also layers a trusted project's .codex/config.toml over the
  // user-level config (developers.openai.com/codex/config-file/
  // config-advanced), and the -c override replaces that list too, so the
  // project's hidden names have to ride along the same way.
  const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'subc-project-'));
  await fs.mkdir(path.join(projectRoot, '.codex'), { recursive: true });
  await fs.writeFile(path.join(projectRoot, '.git'), '');
  await fs.writeFile(
    path.join(projectRoot, '.codex', 'config.toml'),
    '[shell_environment_policy]\nexclude = ["PROJECT_SECRET"]\n',
  );
  const { args } = await captureCliResult({}, { cwd: projectRoot });
  assert.ok(
    args.includes(
      'shell_environment_policy.exclude=["SUBCONSCIOUS_API_KEY","CODEX_API_KEY","API_KEY","SUBC_API_KEY","PROJECT_SECRET"]',
    ),
    args.join(' '),
  );
  // A project policy that cannot be read with certainty fails closed too:
  // their list is kept and snapshots are off for that launch.
  await fs.writeFile(
    path.join(projectRoot, '.codex', 'config.toml'),
    '[shell_environment_policy]\nexclude = ["PROJECT_SECRET"\n',
  );
  const closed = await captureCliArgs({}, { cwd: projectRoot });
  assert.ok(
    !closed.some((arg) => arg.startsWith('shell_environment_policy.exclude=')),
    closed.join(' '),
  );
  assert.ok(closed.includes('features.shell_snapshot=false'), closed.join(' '));
});

test('an unreadable user policy keeps their list and turns snapshots off', async () => {
  // When the user's shell_environment_policy exists but cannot be read
  // with certainty, the launch passes no exclude override at all — a -c
  // list would replace theirs — and writes no snapshot instead, so neither
  // a value they hid nor the gateway key can land in
  // ~/.codex/shell_snapshots.
  const codexDir = path.join(testDir, 'user-config-unreadable');
  await fs.mkdir(codexDir, { recursive: true });
  await fs.writeFile(
    path.join(codexDir, 'config.toml'),
    '[shell_environment_policy]\nexclude = ["A"\n',
  );
  const args = await captureCliArgs({ CODEX_DIR: codexDir });
  assert.ok(
    !args.some((arg) => arg.startsWith('shell_environment_policy.exclude=')),
    args.join(' '),
  );
  assert.ok(args.includes('features.shell_snapshot=false'), args.join(' '));
  // Every -c flag keeps its key=value word (assertConfigFlagsPaired, applied
  // to every captured argv): a dangling flag would make real Codex read the
  // next word as its value and reject the whole launch.
  // The dropped pair shrank the template window and the inserted pair grew
  // it; the {tempFile} substitution still has to reach the catalog flag.
  const flag = args.find((arg) => arg.startsWith('model_catalog_json='));
  assert.ok(flag, args.join(' '));
  await fs.access(flag.slice('model_catalog_json='.length));
});

test('a user -c exclude override is merged, not replaced', async () => {
  // subc's own -c words come before the passthrough args and Codex keeps
  // the last value for a key, so the user's own exclude list would
  // silently replace subc's, and the gateway key would land back in the
  // mode-644 snapshot (openai/codex#30971). Their names are kept; subc's
  // union rides along in the same, still-last word.
  const args = await captureCliArgs(
    {},
    {
      argv: [
        '--',
        '-c',
        'shell_environment_policy.exclude=["MY_CUSTOM_VALUE"]',
      ],
    },
  );
  const excludeWords = args.filter((arg) =>
    arg.startsWith('shell_environment_policy.exclude='),
  );
  // subc's template word first, the user's merged word last: last-wins
  // keeps the merged list.
  assert.equal(excludeWords.length, 2, args.join(' '));
  assert.equal(
    excludeWords[1],
    'shell_environment_policy.exclude=["SUBCONSCIOUS_API_KEY","CODEX_API_KEY","API_KEY","SUBC_API_KEY","MY_CUSTOM_VALUE"]',
    args.join(' '),
  );
});

test('a user -c snapshot override cannot re-enable snapshots', async () => {
  // features.shell_snapshot=true in the passthrough args would land after
  // every word subc writes and re-enable the snapshots the launch turned
  // off — fatal on a Codex older than 0.158.0, where the exclude list is
  // not applied to snapshots at all. The guard pins the switch to false;
  // subc's own exclude override stays in force.
  const args = await captureCliArgs(
    {},
    { argv: ['--', '-c', 'features.shell_snapshot=true'] },
  );
  assert.ok(!args.includes('features.shell_snapshot=true'), args.join(' '));
  assert.ok(args.includes('features.shell_snapshot=false'), args.join(' '));
  assert.ok(
    args.includes(
      'shell_environment_policy.exclude=["SUBCONSCIOUS_API_KEY","CODEX_API_KEY","API_KEY","SUBC_API_KEY"]',
    ),
    args.join(' '),
  );
});

test('a user -c override cannot defeat the snapshot-off launch', async () => {
  // When the user's own policy cannot be read with certainty the launch
  // passes no exclude override of its own and writes no snapshot, so their
  // explicit -c list has nothing left to leak and stays exactly as they
  // wrote it — but a shell_snapshot=true still cannot re-enable snapshots
  // with their list as the only policy.
  const codexDir = path.join(testDir, 'user-config-unreadable-args');
  await fs.mkdir(codexDir, { recursive: true });
  await fs.writeFile(
    path.join(codexDir, 'config.toml'),
    '[shell_environment_policy]\nexclude = ["A"\n',
  );
  const args = await captureCliArgs(
    { CODEX_DIR: codexDir },
    {
      argv: [
        '--',
        '-c',
        'shell_environment_policy.exclude=["MINE"]',
        '-c',
        'features.shell_snapshot=true',
      ],
    },
  );
  assert.deepEqual(
    args.filter((arg) => arg.startsWith('shell_environment_policy.exclude=')),
    ['shell_environment_policy.exclude=["MINE"]'],
    args.join(' '),
  );
  assert.ok(!args.includes('features.shell_snapshot=true'), args.join(' '));
  assert.ok(args.includes('features.shell_snapshot=false'), args.join(' '));
});

test('a user -c list the reader cannot merge keeps their names and turns snapshots off', async () => {
  // Codex parses -c values as TOML, so forms JSON cannot read are still
  // valid user config. A list the reader can parse as TOML unions like any
  // other; one it cannot — the policy in inline-table form — stays
  // exactly as the user wrote it, so the values they hid stay hidden in
  // the tool environment, and a force-off word right after it keeps
  // every value it names, and the gateway key, out of any snapshot
  // (openai/codex#30971).
  const singleQuoted = await captureCliArgs(
    {},
    {
      argv: ['--', '-c', "shell_environment_policy.exclude=['MINE']"],
    },
  );
  assert.ok(
    singleQuoted.includes(
      'shell_environment_policy.exclude=["SUBCONSCIOUS_API_KEY","CODEX_API_KEY","API_KEY","SUBC_API_KEY","MINE"]',
    ),
    singleQuoted.join(' '),
  );
  const table = await captureCliArgs(
    {},
    {
      argv: ['--', '-c', 'shell_environment_policy={exclude=["MINE"]}'],
    },
  );
  assert.ok(
    table.includes('shell_environment_policy={exclude=["MINE"]}'),
    table.join(' '),
  );
  const off = table.indexOf('features.shell_snapshot=false');
  assert.ok(off > -1, table.join(' '));
  assert.ok(
    off > table.indexOf('shell_environment_policy={exclude=["MINE"]}'),
    `the force-off word must follow their word: ${table.join(' ')}`,
  );
});

test('a user -c features table cannot re-enable snapshots', async () => {
  // -c features={shell_snapshot=true} is valid Codex config and lands
  // after every word subc writes, so without the guard it re-enables the
  // snapshots the launch keeps the gateway key out of
  // (openai/codex#30971). Their table stays as they wrote it — it may
  // carry settings that have nothing to do with snapshots — and a
  // force-off word right after it overrides that one key.
  const args = await captureCliArgs(
    {},
    {
      argv: ['--', '-c', 'features={shell_snapshot=true}'],
    },
  );
  assert.ok(args.includes('features={shell_snapshot=true}'), args.join(' '));
  const off = args.indexOf('features.shell_snapshot=false');
  assert.ok(off > -1, args.join(' '));
  assert.ok(
    off > args.indexOf('features={shell_snapshot=true}'),
    `the force-off word must follow their table: ${args.join(' ')}`,
  );
});

test('Codex launch no longer pins a legacy Codex for subagents', async () => {
  // Subagents used to require npx codex@0.132.0; current Codex handles them.
  const args = await captureArgs();
  assert.ok(!args.some((arg) => arg.includes('0.132.0')), args.join(' '));
  assert.ok(
    !args.some((arg) => arg === 'features.multi_agent=true'),
    args.join(' '),
  );
});

test('status and uninstall still run when a saved setting is invalid', () => {
  const home = path.join(testDir, 'bad-settings-home');
  const cli = new URL('../bin/cli.js', import.meta.url).pathname;
  const agents = AGENTS.filter((agent) =>
    agent.runbook.setup_actions?.some((action) => action !== 'install'),
  );
  assert.ok(agents.length >= 5);
  for (const agent of agents)
    for (const action of agent.runbook.setup_actions) {
      if (action === 'install') continue;
      const result = spawnSync(process.execPath, [cli, agent.command, action], {
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: home,
          SUBC_CONFIG_DIR: path.join(home, 'subc'),
          CODEX_REASONING_EFFORT: 'bogus',
          MODEL: 'not a model!',
        },
      });
      // Copilot's status needs a VS Code install to inspect.
      if (agent.id === 'copilot')
        assert.doesNotMatch(result.stderr, /model|must be one of/);
      else
        assert.equal(
          result.status,
          0,
          `${agent.id} ${action}: ${result.stderr}`,
        );
    }
});

// What older subc versions left in ~/.codex: two hook groups merged into the
// user's hooks.json, the hook script, its env file, and its log directory.
async function writeOldInstall(codexDir, userHooks) {
  const script = path.join(codexDir, 'subconscious-hook.sh');
  const ours = (statusMessage) => ({
    hooks: [{ type: 'command', command: script, timeout: 3, statusMessage }],
  });
  await fs.mkdir(path.join(codexDir, 'subconscious-hook-logs'), {
    recursive: true,
  });
  await fs.writeFile(
    path.join(codexDir, 'hooks.json'),
    JSON.stringify({
      hooks: {
        ...userHooks,
        PreCompact: [
          ...(userHooks.PreCompact ?? []),
          ours('Reporting compaction start'),
        ],
        PostCompact: [ours('Reporting compaction end')],
      },
    }),
  );
  await fs.writeFile(script, '#!/bin/sh\n', { mode: 0o755 });
  await fs.writeFile(path.join(codexDir, 'subconscious-hooks.env'), 'x=1\n');
  await fs.writeFile(
    path.join(codexDir, 'subconscious-hook-logs', 's.log'),
    'x\n',
  );
}

const userGroup = (command) => ({ hooks: [{ type: 'command', command }] });

test('a fresh Codex launch and install write nothing to the Codex directory', async () => {
  const codexDir = path.join(testDir, 'codex-fresh');
  await captureCatalog({ CODEX_DIR: codexDir });
  const result = runSync(
    setupCommand('codex', ['install'], { ...setupEnv, CODEX_DIR: codexDir }),
  );
  assert.equal(result.status, 0, result.stderr);
  await assert.rejects(fs.access(codexDir));
});

for (const how of ['launch', 'install', 'uninstall'])
  test(`Codex ${how} removes old Subconscious hooks and keeps the user's`, async () => {
    const codexDir = path.join(testDir, `codex-old-${how}`);
    const user = {
      PreToolUse: [userGroup('/usr/local/bin/guard.sh')],
      PreCompact: [userGroup('/usr/local/bin/my-compact.sh')],
    };
    await writeOldInstall(codexDir, user);

    if (how === 'launch') await captureCatalog({ CODEX_DIR: codexDir });
    else {
      const result = runSync(
        setupCommand('codex', [how], { ...setupEnv, CODEX_DIR: codexDir }),
      );
      assert.equal(result.status, 0, result.stderr);
    }

    const document = JSON.parse(
      await fs.readFile(path.join(codexDir, 'hooks.json'), 'utf8'),
    );
    assert.deepEqual(document, { hooks: user });
    assert.deepEqual(await fs.readdir(codexDir), ['hooks.json']);
  });

// Older hooks honored CODEX_HOME, so a session with its own Codex home left its
// hook files there.
test('Codex uninstall removes old hooks under CODEX_HOME', async () => {
  const codexDir = path.join(testDir, 'codex-old-home');
  const user = { PreToolUse: [userGroup('/usr/local/bin/guard.sh')] };
  await writeOldInstall(codexDir, user);
  const env = { ...setupEnv, CODEX_HOME: codexDir };
  delete env.CODEX_DIR;
  const result = runSync(setupCommand('codex', ['uninstall'], env));
  assert.equal(result.status, 0, result.stderr);
  const document = JSON.parse(
    await fs.readFile(path.join(codexDir, 'hooks.json'), 'utf8'),
  );
  assert.deepEqual(document, { hooks: user });
  assert.deepEqual(await fs.readdir(codexDir), ['hooks.json']);
});

test('Codex launch does not rewrite a hooks.json without Subconscious hooks', async () => {
  const codexDir = path.join(testDir, 'codex-untouched');
  const hooksJson = path.join(codexDir, 'hooks.json');
  const original = '{ "hooks": {"Stop": [] } }\n';
  await fs.mkdir(codexDir, { recursive: true });
  await fs.writeFile(hooksJson, original);

  await captureCatalog({ CODEX_DIR: codexDir });

  assert.equal(await fs.readFile(hooksJson, 'utf8'), original);
});

test('Codex status reports old Subconscious hooks until they are removed', async () => {
  const codexDir = path.join(testDir, 'codex-status');
  await writeOldInstall(codexDir, {});
  const status = () =>
    runSync(
      setupCommand('codex', ['status'], { ...setupEnv, CODEX_DIR: codexDir }),
    ).stdout;
  assert.match(status(), /old Subconscious hooks: present/);
  runSync(
    setupCommand('codex', ['uninstall'], { ...setupEnv, CODEX_DIR: codexDir }),
  );
  assert.match(status(), /old Subconscious hooks: none/);
});

test('Codex launch leaves a hooks.json it cannot parse unchanged', async () => {
  // Our marker is in the file, but it is not JSON. The launch cleans up
  // best-effort, so it must keep the user's file rather than replace it.
  const codexDir = path.join(testDir, 'codex-unparseable');
  const hooksJson = path.join(codexDir, 'hooks.json');
  const original = '{"hooks":{"Stop":"subconscious-hook.sh"\n';
  await fs.mkdir(codexDir, { recursive: true });
  await fs.writeFile(hooksJson, original);

  await captureCatalog({ CODEX_DIR: codexDir });

  assert.equal(await fs.readFile(hooksJson, 'utf8'), original);
});
