import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { agentById } from '../bin/agent-data.js';
import { getAgentApiKey, runbookEnv } from '../bin/agents.js';
import {
  OPENCODE_PROVIDER_ID,
  OPENCODE_PROVIDER_NAME,
  opencodeModelDisplayName,
} from '../bin/opencode-provider.js';
import {
  launchCommand,
  runSync,
  setupCommand,
} from './helpers/agent-command.js';

const testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'subc-opencode-test-'));
const fakeOpenCode = path.join(testDir, 'opencode');
const capturedArgs = path.join(testDir, 'argv.txt');
await fs.writeFile(
  fakeOpenCode,
  '#!/bin/sh\n' +
    // run.sh asks --help before any launch it might flag; answer like
    // OpenCode 2.x (its help lists --standalone) and leave no argv record,
    // so only the launch itself is captured below.
    'if [ "$1" = "--help" ]; then\n' +
    "  printf '%s\\n' '  --standalone  Do not use the shared service'\n" +
    '  exit 0\n' +
    'fi\n' +
    // Recording the argv is optional: tests that only care about the config
    // do not set CAPTURED_ARGS, and the stub must not fail them.
    '[ -n "$CAPTURED_ARGS" ] && : > "$CAPTURED_ARGS"\n' +
    'for arg in "$@"; do\n' +
    '  [ -n "$CAPTURED_ARGS" ] && printf \'%s\\n\' "$arg" >> "$CAPTURED_ARGS"\n' +
    'done\n' +
    'printf \'%s\' "$OPENCODE_CONFIG_CONTENT"\n',
  {
    mode: 0o755,
  },
);

after(async () => {
  await fs.rm(testDir, { recursive: true, force: true });
});

test('OpenCode launch replaces the Subconscious catalog on every startup', () => {
  const models = [
    'subconscious/glm-5.2',
    'subconscious/deepseek-v4.1-flash-marathon',
    'subconscious/deepseek-v4.1-flash-marathon-other',
    'subconscious/deepseek-v4-flash-marathon',
    'subconscious/glm-5.3-marathon',
    'subconscious/tim-qwen3.6-27b',
  ];
  const result = runSync(
    launchCommand('opencode', {
      env: {
        ...process.env,
        PATH: `${testDir}:${process.env.PATH}`,
        GATEWAY_URL: 'https://gateway.example',
        API_KEY: 'sk-test',
        MODEL: models[0],
        SUBCONSCIOUS_MODELS: models.join('\n'),
      },
    }),
  );

  assert.equal(result.status, 0, result.stderr);
  const config = JSON.parse(result.stdout);
  assert.deepEqual(config.enabled_providers, [OPENCODE_PROVIDER_ID]);
  assert.deepEqual(config.disabled_providers, ['subconscious-cli']);
  assert.deepEqual(Object.keys(config.provider), [OPENCODE_PROVIDER_ID]);
  assert.equal(
    config.provider[OPENCODE_PROVIDER_ID].name,
    OPENCODE_PROVIDER_NAME,
  );
  assert.equal(
    config.provider[OPENCODE_PROVIDER_ID].options.modelsDiscovery.enabled,
    false,
  );
  assert.deepEqual(
    Object.keys(config.provider[OPENCODE_PROVIDER_ID].models),
    models,
  );
  assert.equal(config.model, `${OPENCODE_PROVIDER_ID}/${models[0]}`);
  assert.equal(
    config.provider[OPENCODE_PROVIDER_ID].models['gw-glm-5.2'],
    undefined,
  );
  assert.equal(
    config.provider[OPENCODE_PROVIDER_ID].models['subconscious/glm-5.2'].name,
    'Glm 5.2',
  );
  assert.equal(
    config.provider[OPENCODE_PROVIDER_ID].models['subconscious/tim-qwen3.6-27b']
      .name,
    'Tim Qwen3.6 27B',
  );
  assert.equal(
    config.provider[OPENCODE_PROVIDER_ID].models[
      'subconscious/deepseek-v4-flash-marathon'
    ].name,
    'Deepseek V4 Flash Marathon',
  );
  for (const [id, model] of Object.entries(
    config.provider[OPENCODE_PROVIDER_ID].models,
  )) {
    const vision = id === 'subconscious/deepseek-v4.1-flash-marathon';
    assert.equal('attachment' in model, false, id);
    assert.deepEqual(
      model.modalities,
      vision ? { input: ['text', 'image'], output: ['text'] } : undefined,
      id,
    );
  }
});

test('OpenCode enables vision for an explicitly selected model missing from the catalog', () => {
  const model = 'subconscious/deepseek-v4.1-flash-marathon';
  const result = runSync(
    launchCommand('opencode', {
      env: {
        ...process.env,
        PATH: `${testDir}:${process.env.PATH}`,
        GATEWAY_URL: 'https://gateway.example',
        API_KEY: 'sk-test',
        MODEL: model,
        SUBCONSCIOUS_MODELS: 'custom/model',
      },
    }),
  );
  assert.equal(result.status, 0, result.stderr);
  const config = JSON.parse(result.stdout);
  assert.equal(config.model, `${OPENCODE_PROVIDER_ID}/${model}`);
  assert.deepEqual(
    config.provider[OPENCODE_PROVIDER_ID].models[model].modalities,
    { input: ['text', 'image'], output: ['text'] },
  );
});

test('OpenCode uninstall removes only the Subconscious provider left by older setups', async () => {
  const home = await fs.mkdtemp(path.join(testDir, 'uninstall-'));
  const file = path.join(home, '.opencode', 'opencode.json');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(
    file,
    JSON.stringify({
      provider: { other: { models: { keep: {} } }, subconscious: {} },
      model: 'subconscious/subconscious/glm-5.2',
    }),
  );
  const result = runSync(
    setupCommand('opencode', ['uninstall'], {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, '.config'),
    }),
  );
  assert.equal(result.status, 0, result.stderr);
  const config = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.deepEqual(config, { provider: { other: { models: { keep: {} } } } });
});

test('OpenCode uninstall removes the old compaction plugin and env file, and keeps the user', async () => {
  const home = await fs.mkdtemp(path.join(testDir, 'uninstall-plugin-'));
  const plugins = path.join(home, '.config', 'opencode', 'plugins');
  await fs.mkdir(plugins, { recursive: true });
  await fs.mkdir(path.join(home, '.opencode'));
  await fs.writeFile(path.join(plugins, 'subconscious-compaction.ts'), '');
  await fs.writeFile(path.join(plugins, 'mine.ts'), '');
  await fs.writeFile(path.join(home, '.opencode', 'subconscious.env'), '');
  const result = runSync(
    setupCommand('opencode', ['uninstall'], {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, '.config'),
    }),
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(await fs.readdir(plugins), ['mine.ts']);
  assert.deepEqual(await fs.readdir(path.join(home, '.opencode')), []);
});

// The gateway labels a conversation's coding agent from this header; without
// it, OpenCode conversations show no agent.
test('OpenCode launch names the client with x-subconscious-client', () => {
  const result = runSync(
    launchCommand('opencode', {
      env: {
        ...process.env,
        PATH: `${testDir}:${process.env.PATH}`,
        GATEWAY_URL: 'https://gateway.example',
        API_KEY: 'sk-test',
        MODEL: 'subconscious/glm-5.3-marathon',
      },
    }),
  );
  assert.equal(result.status, 0, result.stderr);
  const { options } = JSON.parse(result.stdout).provider.subconscious;
  assert.deepEqual(options.headers, { 'x-subconscious-client': 'opencode' });
  assert.equal(options.baseURL, 'https://gateway.example/v1');
  assert.equal(options.apiKey, '{env:SUBCONSCIOUS_API_KEY}');
});

test('OpenCode model display names are capitalized from the id', () => {
  assert.equal(
    opencodeModelDisplayName('subconscious/glm-5.3-marathon'),
    'Glm 5.3 Marathon',
  );
  assert.equal(
    opencodeModelDisplayName('subconscious/tim-qwen3.6-27b'),
    'Tim Qwen3.6 27B',
  );
  assert.equal(
    opencodeModelDisplayName('subconscious/deepseek-v4.1-flash-marathon'),
    'Deepseek V4.1 Flash Marathon',
  );
  assert.equal(
    opencodeModelDisplayName('subconscious/custom-model'),
    'Custom Model',
  );
  assert.equal(
    opencodeModelDisplayName('subconscious/gpt-oss-20b'),
    'GPT OSS 20B',
  );
});

// OpenCode resends every screenshot each turn; the plugin trims the upload to
// the newest images. Loaded from a directory by path, nothing written.
test('OpenCode launch loads the Subconscious plugin directory', async () => {
  const result = runSync(
    launchCommand('opencode', {
      env: {
        ...process.env,
        PATH: `${testDir}:${process.env.PATH}`,
        GATEWAY_URL: 'https://gateway.example',
        API_KEY: 'sk-test',
        MODEL: 'subconscious/deepseek-v4.1-flash-marathon',
      },
    }),
  );
  assert.equal(result.status, 0, result.stderr);
  const config = JSON.parse(result.stdout);
  assert.equal(config.plugins.length, 1);
  assert.match(config.plugins[0], /opencode\/plugin$/);
  // OpenCode 2.x loads plugins from directories and skips single files.
  const stat = await fs.stat(config.plugins[0]);
  assert.ok(stat.isDirectory());
  await fs.access(path.join(config.plugins[0], 'server.ts'));
});

// OpenCode's long-lived background service keeps the model registry it started
// with, so the per-launch provider config only ever reaches a private server.
// run.sh puts --standalone in the one place each command form accepts it.
test('OpenCode always launches on a private server', async () => {
  const baseEnv = {
    ...process.env,
    PATH: `${testDir}:${process.env.PATH}`,
    GATEWAY_URL: 'https://gateway.example',
    API_KEY: 'sk-test',
    MODEL: 'subconscious/glm-5.3-marathon',
    CAPTURED_ARGS: capturedArgs,
  };
  const launch = (args, prompt) =>
    runSync(launchCommand('opencode', { env: baseEnv, args, prompt }));
  const launched = async (args, prompt) => {
    const result = launch(args, prompt);
    assert.equal(result.status, 0, result.stderr);
    return (await fs.readFile(capturedArgs, 'utf8')).split('\n').slice(0, -1);
  };

  // The stub records "$@", so the binary name is not part of each list.
  // The TUI takes the flag on the root command.
  assert.deepEqual(await launched([]), ['--standalone']);
  assert.deepEqual(await launched(['--auto']), ['--standalone', '--auto']);
  // The run subcommand takes it after the subcommand word, wherever the word
  // came from: subc's own headless template or a pass-through argument.
  assert.deepEqual(await launched([], 'summarize'), ['run', '--standalone']);
  assert.deepEqual(await launched(['run', 'fix it']), [
    'run',
    '--standalone',
    'fix it',
  ]);
  // An explicit private or shared server is the caller's choice.
  assert.deepEqual(await launched(['--standalone']), ['--standalone']);
  assert.deepEqual(await launched(['--server', 'http://x']), [
    '--server',
    'http://x',
  ]);
  assert.deepEqual(await launched(['run', '--standalone', 'x']), [
    'run',
    '--standalone',
    'x',
  ]);
  // Subcommands that take no --standalone at the root position pass through.
  assert.deepEqual(await launched(['models']), ['models']);
});

// OpenCode 1.x has no --standalone anywhere: no shared service to stay off
// of, and a flag its argv parse does not define makes it print its own help
// and exit 1 before any TUI draws. run.sh asks the binary first, so a launch
// through a binary like that stays bare.
test('OpenCode whose help lists no --standalone launches bare', async () => {
  const dir = await fs.mkdtemp(path.join(testDir, 'opencode-no-flag-'));
  try {
    const captured = path.join(dir, 'argv.txt');
    await fs.writeFile(
      path.join(dir, 'opencode'),
      '#!/bin/sh\n' +
        'if [ "$1" = "--help" ]; then\n' +
        "  printf '%s\\n' 'Usage: opencode [OPTIONS] [COMMAND]'\n" +
        '  exit 0\n' +
        'fi\n' +
        '[ -n "$CAPTURED_ARGS" ] && : > "$CAPTURED_ARGS"\n' +
        'for arg in "$@"; do\n' +
        '  [ -n "$CAPTURED_ARGS" ] && printf \'%s\\n\' "$arg" >> "$CAPTURED_ARGS"\n' +
        'done\n' +
        'printf \'%s\' "$OPENCODE_CONFIG_CONTENT"\n',
      { mode: 0o755 },
    );
    const baseEnv = {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      GATEWAY_URL: 'https://gateway.example',
      API_KEY: 'sk-test',
      MODEL: 'subconscious/glm-5.3-marathon',
      CAPTURED_ARGS: captured,
    };
    const launched = async (args, prompt) => {
      const result = runSync(
        launchCommand('opencode', { env: baseEnv, args, prompt }),
      );
      assert.equal(result.status, 0, result.stderr);
      return (await fs.readFile(captured, 'utf8')).split('\n').slice(0, -1);
    };

    // The TUI and subc's own headless template add no flag the binary
    // rejects; the headless template carries only the run subcommand.
    assert.deepEqual(await launched([]), []);
    assert.deepEqual(await launched(['--auto']), ['--auto']);
    assert.deepEqual(await launched([], 'summarize'), ['run']);
    // A pass-through run keeps the caller's words as they are.
    assert.deepEqual(await launched(['run', 'fix it']), ['run', 'fix it']);
    // Subcommands still pass through, and an explicit --standalone or --server
    // stays the caller's own choice, help or no help.
    assert.deepEqual(await launched(['models']), ['models']);
    assert.deepEqual(await launched(['--standalone']), ['--standalone']);
    assert.deepEqual(await launched(['--server', 'http://x']), [
      '--server',
      'http://x',
    ]);
    assert.deepEqual(await launched(['run', '--standalone', 'x']), [
      'run',
      '--standalone',
      'x',
    ]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// A probe that cannot ask the binary at all must not silently read as
// "no flag": the launch still stays bare - a flag the binary's parse may
// not define is the reported OpenCode 1.x failure - but the degraded launch
// is visible, because a bare launch on a usable 2.x binary would land on
// its shared service, the exact launch run.sh exists to prevent.
test('OpenCode whose --help fails launches bare with a warning', async () => {
  const dir = await fs.mkdtemp(path.join(testDir, 'opencode-probe-fail-'));
  try {
    const captured = path.join(dir, 'argv.txt');
    await fs.writeFile(
      path.join(dir, 'opencode'),
      '#!/bin/sh\n' +
        'if [ "$1" = "--help" ]; then\n' +
        '  exit 1\n' +
        'fi\n' +
        '[ -n "$CAPTURED_ARGS" ] && : > "$CAPTURED_ARGS"\n' +
        'for arg in "$@"; do\n' +
        '  [ -n "$CAPTURED_ARGS" ] && printf \'%s\\n\' "$arg" >> "$CAPTURED_ARGS"\n' +
        'done\n' +
        'printf \'%s\' "$OPENCODE_CONFIG_CONTENT"\n',
      { mode: 0o755 },
    );
    const baseEnv = {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      GATEWAY_URL: 'https://gateway.example',
      API_KEY: 'sk-test',
      MODEL: 'subconscious/glm-5.3-marathon',
      CAPTURED_ARGS: captured,
    };
    const launched = async (args, prompt) => {
      const result = runSync(
        launchCommand('opencode', { env: baseEnv, args, prompt }),
      );
      assert.equal(result.status, 0, result.stderr);
      // The degraded launch says so: the warning names what could not be
      // asked and what subc did about it.
      assert.match(
        result.stderr,
        /subc: could not ask opencode about --standalone/,
      );
      return (await fs.readFile(captured, 'utf8')).split('\n').slice(0, -1);
    };

    // Every form that would carry the subc-added flag stays bare and
    // warns: the TUI, subc's own headless template, a run pass-through.
    assert.deepEqual(await launched([]), []);
    assert.deepEqual(await launched([], 'summarize'), ['run']);
    assert.deepEqual(await launched(['run', 'fix it']), ['run', 'fix it']);
    // Where the gate never runs, the caller's own words pass through with
    // no warning: an explicit --standalone is the caller's own choice, and
    // a subcommand takes no --standalone at the root position.
    for (const args of [['--standalone'], ['models']]) {
      const result = runSync(launchCommand('opencode', { env: baseEnv, args }));
      assert.equal(result.status, 0, result.stderr);
      assert.doesNotMatch(result.stderr, /could not ask opencode/);
      assert.deepEqual(
        (await fs.readFile(captured, 'utf8')).split('\n').slice(0, -1),
        args,
      );
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// OpenCode 2.x sends OPENCODE_API_KEY to opencode.ai as the key for its own
// models, so the Subconscious key must reach OpenCode under no other name
// than SUBCONSCIOUS_API_KEY, which only the Subconscious provider reads.
test('OpenCode gets the key only as SUBCONSCIOUS_API_KEY', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'subc-opencode-env-'));
  try {
    await fs.writeFile(
      path.join(dir, 'opencode'),
      '#!/bin/sh\n' +
        'show() {\n' +
        '  if [ "$2" = unset ]; then echo "$1=unset";\n' +
        '  elif [ "$2" = "$EXPECTED_KEY" ]; then echo "$1=key";\n' +
        '  else echo "$1=other"; fi\n' +
        '}\n' +
        `show OPENCODE_API_KEY "\${OPENCODE_API_KEY-unset}"\n` +
        `show SUBC_OPENCODE_API_KEY "\${SUBC_OPENCODE_API_KEY-unset}"\n` +
        `show SUBCONSCIOUS_API_KEY "\${SUBCONSCIOUS_API_KEY-unset}"\n`,
      { mode: 0o755 },
    );
    const key = 'sk-subc-test-key';
    const env = {
      ...runbookEnv(
        key,
        'subconscious/glm-5.3-marathon',
        dir,
        { values: {} },
        agentById('opencode'),
        ['subconscious/glm-5.3-marathon'],
      ),
      PATH: `${dir}:${process.env.PATH}`,
      EXPECTED_KEY: key,
    };
    // A real launch env carries the agent's own key name, and the user's
    // own opencode.ai key when the shell exports one.
    assert.equal(env.SUBC_OPENCODE_API_KEY, key);
    env.OPENCODE_API_KEY = 'opencode-ai-key';

    for (const prompt of [undefined, 'summarize']) {
      const result = runSync(launchCommand('opencode', { env, prompt }));
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(result.stdout.trim().split('\n'), [
        'OPENCODE_API_KEY=unset',
        'SUBC_OPENCODE_API_KEY=unset',
        'SUBCONSCIOUS_API_KEY=key',
      ]);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('the OpenCode key setting is not OPENCODE_API_KEY, from the env or the profile', async () => {
  const opencode = agentById('opencode');
  const previous = process.env.OPENCODE_API_KEY;
  // A user's own opencode.ai key in the shell is not a Subconscious key.
  process.env.OPENCODE_API_KEY = 'opencode-ai-key';
  const keyFor = async (values) =>
    (
      await getAgentApiKey(
        { name: 'k', path: '/k.env', values: { API_KEY: 'shared', ...values } },
        opencode,
      )
    ).key;
  try {
    assert.equal(await keyFor({ OPENCODE_API_KEY: 'old-key' }), 'shared');
    assert.equal(await keyFor({ SUBC_OPENCODE_API_KEY: 'new-key' }), 'new-key');
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_API_KEY;
    else process.env.OPENCODE_API_KEY = previous;
  }
});

// The --standalone capability is a property of the installed binary, not of
// each launch: cache it per binary identity so a warm launch starts opencode
// once, and re-probe as soon as the binary changes.
test('OpenCode caches the standalone probe per binary and re-probes after an update', async () => {
  const root = await fs.mkdtemp(path.join(testDir, 'opencode-cache-'));
  try {
    // GNU stat has sub-second timestamps; macOS/BSD stat only has whole
    // seconds. Emulate macOS/BSD stat for the second pass so the same-second
    // rewrite check exercises that identity path too.
    const bsdStatDir = path.join(root, 'bsd-stat');
    await fs.mkdir(bsdStatDir);
    await fs.writeFile(
      path.join(bsdStatDir, 'stat'),
      '#!/bin/sh\n' +
        'for arg in "$@"; do\n' +
        '  if [ "$arg" = "-c" ]; then exit 1; fi\n' +
        'done\n' +
        'prev=""\n' +
        'target=""\n' +
        'format=""\n' +
        'for arg in "$@"; do\n' +
        '  if [ "$prev" = "-f" ]; then format="$arg"; fi\n' +
        '  prev="$arg"\n' +
        '  target="$arg"\n' +
        'done\n' +
        'if [ -n "$format" ]; then\n' +
        '  exec node -e \'const fs=require("node:fs");const s=fs.statSync(process.argv[1],{bigint:true});process.stdout.write(s.ino+":"+(s.mtimeNs/1000000000n)+":"+(s.ctimeNs/1000000000n)+":"+s.size+"\\n")\' "$target"\n' +
        'fi\n' +
        'exit 1\n',
      { mode: 0o755 },
    );

    const check = async (label, statPath) => {
      const dir = path.join(root, label);
      const binDir = path.join(dir, 'bin');
      const home = path.join(dir, 'home');
      const cache = path.join(dir, 'cache');
      const calls = path.join(dir, 'calls.log');
      await fs.mkdir(binDir, { recursive: true });
      await fs.mkdir(home, { recursive: true });
      const fake = path.join(binDir, 'opencode');
      // Both binaries are the same size so an in-place rewrite within one
      // second collides with a second-resolution stat identity.
      const helpLine = (major) =>
        major === 2
          ? '  --standalone  Use a private server'
          : '  --help  Show help'.padEnd(36);
      const writeBinary = async (major) => {
        const line = helpLine(major);
        await fs.writeFile(
          fake,
          '#!/bin/sh\n' +
            'if [ -n "$CALL_LOG" ]; then printf \'call:%s\\n\' "$*" >> "$CALL_LOG"; fi\n' +
            'if [ "$1" = "--help" ]; then\n' +
            `  printf '%s\\n' '${line}'\n` +
            '  exit 0\n' +
            'fi\n' +
            'exit 0\n',
          { mode: 0o755 },
        );
      };
      const env = {
        ...process.env,
        HOME: home,
        XDG_CACHE_HOME: cache,
        PATH: `${statPath}${binDir}:${process.env.PATH}`,
        GATEWAY_URL: 'https://gateway.example',
        API_KEY: 'sk-test',
        MODEL: 'subconscious/glm-5.3-marathon',
        CALL_LOG: calls,
      };
      const run = async () => {
        const result = runSync(launchCommand('opencode', { env }));
        assert.equal(result.status, 0, result.stderr);
        return (await fs.readFile(calls, 'utf8')).split('\n').filter(Boolean);
      };

      await writeBinary(2);
      assert.deepEqual(await run(), ['call:--help', 'call:--standalone']);
      await fs.writeFile(calls, '');
      assert.deepEqual(await run(), ['call:--standalone']);

      // Rewriting the same path with a same-size 1.x binary inside the same
      // second must still get a fresh probe rather than the cached 2.x answer.
      let checked = false;
      for (let attempt = 0; attempt < 5 && !checked; attempt++) {
        const wait =
          Date.now() % 1000 < 100 ? 0 : 1000 - (Date.now() % 1000) + 20;
        if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
        await writeBinary(2);
        const before = await fs.stat(fake);
        await fs.writeFile(calls, '');
        assert.deepEqual(await run(), ['call:--help', 'call:--standalone']);
        await writeBinary(1);
        const after = await fs.stat(fake);
        if (
          Math.floor(before.ctimeMs / 1000) !==
            Math.floor(after.ctimeMs / 1000) ||
          Math.floor(before.mtimeMs / 1000) !== Math.floor(after.mtimeMs / 1000)
        ) {
          continue;
        }
        await fs.writeFile(calls, '');
        assert.deepEqual(await run(), ['call:--help', 'call:']);
        checked = true;
      }
      assert.equal(
        checked,
        true,
        `${label}: could not rewrite within the same second`,
      );
    };

    await check('gnu', '');
    await check('bsd', `${bsdStatDir}:`);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
