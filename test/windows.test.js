import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { nativeTargetName } from '../bin/tui.js';
import { detectInstallTarget } from '../bin/update-check.js';
import { parseOptions, writeJson } from '../bin/windows/common.js';
import { executeWindowsLaunch, windowsLaunch } from '../bin/windows/launch.js';
import {
  powershellCommand,
  resolveWindowsExecutable,
  runWindows,
  windowsBinDirs,
  windowsEditor,
  windowsEnv,
  windowsInvocation,
  windowsPath,
} from '../bin/windows/process.js';
import {
  mergeHooks,
  windowsHookCommand,
  windowsSetup,
} from '../bin/windows/setup.js';

const env = {
  GATEWAY_URL: 'https://gateway.example/v1/',
  API_KEY: 'sk-test',
  MODEL: 'subconscious/glm-5.2',
  SUBCONSCIOUS_MODELS: 'subconscious/glm-5.2\ncustom/model',
  // The codex launch reads the user's own config.toml under the codex home
  // and the home layer; isolated ones keep the tests off the real ~/.codex.
  CODEX_HOME: await fs.mkdtemp(path.join(os.tmpdir(), 'subc-win-codex-')),
  HOME: await fs.mkdtemp(path.join(os.tmpdir(), 'subc-win-home-')),
};
after(async () => {
  await fs.rm(env.CODEX_HOME, { recursive: true, force: true });
  await fs.rm(env.HOME, { recursive: true, force: true });
});
const hook = fileURLToPath(new URL('../bin/windows/hook.cjs', import.meta.url));
const cli = fileURLToPath(new URL('../bin/cli.js', import.meta.url));
const quiet = () => {};
const isWindows = process.platform === 'win32';

async function temporary(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'subc-windows-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}
function child(command, args, options = {}, input = '') {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      ...options,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
    });
    let stdout = '',
      stderr = '';
    child.stdout.setEncoding('utf8').on('data', (text) => {
      stdout += text;
    });
    child.stderr.setEncoding('utf8').on('data', (text) => {
      stderr += text;
    });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}
async function gateway(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test('Windows paths cover user, npm and native-installer system profile locations', () => {
  const dirs = windowsBinDirs(
    {
      APPDATA: 'C:\\Users\\Admin\\AppData\\Roaming',
      USERPROFILE: 'C:\\Users\\Admin',
      SystemRoot: 'C:\\WINDOWS',
    },
    'C:\\Users\\Admin',
  );
  assert.ok(dirs.includes('C:\\Users\\Admin\\.local\\bin'));
  assert.ok(
    dirs.includes('C:\\WINDOWS\\System32\\config\\systemprofile\\.local\\bin'),
  );
  assert.ok(dirs.includes('C:\\Users\\Admin\\AppData\\Roaming\\npm'));
  assert.equal(
    windowsPath(['C:\\Bin', 'c:\\bin'], 'C:\\Other;"c:\\BIN"'),
    'C:\\Bin;C:\\Other',
  );
  assert.deepEqual(
    windowsEnv(
      { Path: 'old', SystemRoot: 'C:\\Windows' },
      { PATH: 'new', nothing: undefined },
    ),
    { PATH: 'new', SYSTEMROOT: 'C:\\Windows' },
  );
});

test('Windows executable lookup honors preferred dirs and prefers native executables', () => {
  const files = new Set(['C:\\native\\claude.exe', 'C:\\npm\\claude.cmd']);
  const options = {
    env: { Path: 'C:\\npm' },
    preferredDirs: ['C:\\native'],
    isFile: (name) => files.has(name),
  };
  assert.equal(
    resolveWindowsExecutable('claude', options),
    'C:\\native\\claude.exe',
  );
  assert.equal(resolveWindowsExecutable('missing', options), null);
});

test('npm shims preserve exact JSON, Unicode, empty arguments and shell metacharacters', async (t) => {
  const root = await temporary(t);
  const dir = path.join(root, 'user space & %data%');
  await fs.mkdir(dir);
  const entry = path.join(dir, 'agent.cjs');
  const shim = path.join(dir, 'agent.cmd');
  await fs.writeFile(
    entry,
    'console.log(JSON.stringify(process.argv.slice(2)))',
  );
  await fs.writeFile(
    shim,
    '@ECHO off\nSET dp0=%~dp0\n"%dp0%\\node.exe" "%dp0%\\agent.cjs" %*\n',
  );
  const args = [
    '--settings',
    '{"text":"a \\"quote\\" & %PATH%"}',
    '',
    'line one\nline two',
    'café 日本語',
    'C:\\dir with spaces\\',
    'x|y>z<q^r!s',
  ];
  const invocation = windowsInvocation(shim, args, process.env, {
    pathApi: path,
    resolve: () => shim,
  });
  assert.equal(invocation.command, process.execPath);
  const result = await child(invocation.command, invocation.args, {
    env: invocation.env,
  });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), args);
});

for (const name of ['npm', 'npx'])
  test(`Node's bundled ${name}.cmd resolves the CLI, not npm-prefix.js`, async (t) => {
    const dir = await temporary(t);
    const bin = path.join(dir, 'node_modules', 'npm', 'bin');
    await fs.mkdir(bin, { recursive: true });
    for (const file of ['npm-prefix.js', 'npm-cli.js', 'npx-cli.js'])
      await fs.writeFile(path.join(bin, file), '// fixture');
    const shim = path.join(dir, `${name}.cmd`);
    await fs.writeFile(
      shim,
      'SET "NODE_EXE=%~dp0\\node.exe"\nSET "NPM_PREFIX_JS=%~dp0\\node_modules\\npm\\bin\\npm-prefix.js"\nSET "NPM_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npm-cli.js"\nSET "NPX_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npx-cli.js"',
    );
    // Fixture uses native separators for testing the resolver on Unix too.
    const invocation = windowsInvocation(
      shim,
      ['--version'],
      {},
      {
        pathApi: path,
        resolve: () => shim,
        readFile: (file) => {
          if (file === shim)
            return `SET "NODE_EXE=%~dp0/node.exe"\nSET "NPM_PREFIX_JS=%~dp0/node_modules/npm/bin/npm-prefix.js"\nSET "NPM_CLI_JS=%~dp0/node_modules/npm/bin/npm-cli.js"\nSET "NPX_CLI_JS=%~dp0/node_modules/npm/bin/npx-cli.js"`;
          return '// fixture';
        },
      },
    );
    assert.equal(invocation.args[0], path.join(bin, `${name}-cli.js`));
  });

test('unknown batch wrappers fail with guidance rather than using a shell', () => {
  assert.throws(
    () =>
      windowsInvocation(
        'custom',
        [],
        {},
        { resolve: () => 'C:\\custom.cmd', readFile: () => 'echo %*' },
      ),
    /custom batch wrapper/,
  );
});

test('npm native-executable shims launch the agent, not node.exe', async (t) => {
  const dir = await temporary(t);
  const shim = path.join(dir, 'claude.cmd');
  const executable = path.join(dir, 'claude.exe');
  await fs.writeFile(executable, 'MZ-fixture');
  const invocation = windowsInvocation(
    shim,
    ['--continue'],
    {},
    {
      pathApi: path,
      resolve: () => shim,
      readFile: () => '"%dp0%/node.exe"\n"%dp0%/claude.exe" %*',
    },
  );
  assert.equal(invocation.command, executable);
  assert.deepEqual(invocation.args, ['--continue']);
});

test('VS Code command shims retain their Electron runner and script argv', async (t) => {
  const dir = await temporary(t);
  const shim = path.join(dir, 'code.cmd');
  const executable = path.join(dir, 'Code.exe');
  await fs.writeFile(executable, 'MZ-fixture');
  const invocation = windowsInvocation(
    shim,
    ['--wait', 'C:\\a b\\profile.env'],
    {},
    {
      pathApi: path,
      resolve: () => shim,
      readFile: (file) =>
        file === shim
          ? 'set ELECTRON_RUN_AS_NODE=1\n"%~dp0Code.exe" "%~dp0cli.js" %*'
          : '// fixture',
    },
  );
  assert.equal(invocation.command, executable);
  assert.equal(invocation.env.ELECTRON_RUN_AS_NODE, '1');
  assert.deepEqual(invocation.args, [
    path.join(dir, 'cli.js'),
    '--wait',
    'C:\\a b\\profile.env',
  ]);
});

test('Windows editors preserve paths and wait for VS Code', () => {
  assert.deepEqual(windowsEditor(undefined, {}), {
    command: 'notepad.exe',
    args: [],
  });
  assert.deepEqual(
    windowsEditor(undefined, {
      VISUAL: '"C:\\Program Files\\Code\\code.cmd" --wait',
    }),
    { command: 'C:\\Program Files\\Code\\code.cmd', args: ['--wait'] },
  );
  assert.deepEqual(windowsEditor('code', {}), {
    command: 'code',
    args: ['--wait'],
  });
  assert.throws(() => windowsEditor('"broken', {}), /Unmatched quote/);
});

test('PowerShell dynamic data stays in environment rather than executable source', () => {
  const spec = powershellCommand(
    'Start-Process -FilePath $env:SUBC_BROWSER_URL',
    { SUBC_BROWSER_URL: 'https://example.test/?a=1&b=%PATH%' },
  );
  const source = Buffer.from(spec.args.at(-1), 'base64').toString('utf16le');
  assert.equal(source, 'Start-Process -FilePath $env:SUBC_BROWSER_URL');
  assert.doesNotMatch(source, /example\.test/);
  assert.equal(spec.env.SUBC_BROWSER_URL, 'https://example.test/?a=1&b=%PATH%');
});

test('native child status is preserved and signal listeners are removed', async () => {
  const before = process.listenerCount('SIGINT');
  assert.equal(
    await runWindows(process.execPath, ['-e', 'process.exit(7)'], {
      stdio: 'ignore',
    }),
    7,
  );
  assert.equal(process.listenerCount('SIGINT'), before);
  await assert.rejects(
    runWindows('subc-definitely-missing-executable', []),
    /Could not find/,
  );
  assert.equal(process.listenerCount('SIGINT'), before);
});

test('Windows Claude launch retains model, subagent and picker settings', async () => {
  const launch = await windowsLaunch(
    'claude-code',
    [
      '--compact-window',
      '750000',
      '--max-context-tokens',
      '2500000',
      '--',
      '--continue',
    ],
    {
      ...env,
      GATEWAY_URL: 'https://gateway.example/',
      CLAUDE_CODE_SUBAGENT_MODEL: 'UNSET',
      MAX_CONCURRENT_SUBAGENTS: '6',
      MAX_SUBAGENT_SPAWN_DEPTH: '2',
      SUBC_CLAUDE_SETTINGS: '{"availableModels":[]}',
    },
  );
  assert.equal(launch.command, 'claude');
  assert.deepEqual(launch.args, [
    '--settings',
    '{"availableModels":[]}',
    '--continue',
  ]);
  assert.equal(launch.env.ANTHROPIC_AUTH_TOKEN, 'sk-test');
  assert.equal(launch.env.ANTHROPIC_MODEL, env.MODEL);
  assert.equal(launch.env.CLAUDE_CODE_SUBAGENT_MODEL, env.MODEL);
  assert.equal(launch.env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS, '6');
  assert.equal(launch.env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH, '2');
  assert.equal(launch.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '750000');
  assert.equal(launch.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '2500000');
  assert.equal(launch.env.ENABLE_CLAUDEAI_MCP_SERVERS, 'false');
  assert.equal(launch.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT, undefined);
  const equals = await windowsLaunch(
    'claude-code',
    [
      '--api-key=override',
      '--compact-window=123456',
      '--',
      '--model',
      'agent-model',
    ],
    env,
  );
  assert.equal(equals.env.ANTHROPIC_AUTH_TOKEN, 'override');
  assert.equal(equals.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '123456');
  assert.deepEqual(equals.args.slice(-2), ['--model', 'agent-model']);
});

test('Codex uses a temporary catalog, native argv and opt-in external tools/subagents', async (t) => {
  const root = await temporary(t);
  const spec = await windowsLaunch(
    'codex',
    [
      '--subagents',
      '--context-window=2000000',
      '--reasoning-effort',
      'high',
      '--',
      'exec',
      'hello & goodbye',
    ],
    {
      ...env,
      CODEX_AUTO_COMPACT_TOKEN_LIMIT: '1800000',
      MAX_CONCURRENT_SUBAGENTS: '7',
    },
    { tempRoot: root },
  );
  assert.equal(spec.command, 'npx');
  assert.deepEqual(spec.args.slice(0, 2), ['-y', '@openai/codex@0.132.0']);
  assert.ok(spec.args.includes('agents.max_threads=7'));
  assert.ok(spec.args.includes('features.apps=false'));
  assert.ok(spec.args.includes('model_reasoning_effort="high"'));
  assert.deepEqual(spec.args.slice(-2), ['exec', 'hello & goodbye']);
  const catalogPath = JSON.parse(
    spec.args
      .find((arg) => arg.startsWith('model_catalog_json='))
      .split('=')
      .slice(1)
      .join('='),
  );
  const catalog = JSON.parse(await fs.readFile(catalogPath, 'utf8'));
  assert.equal(catalog.models.length, 2);
  assert.equal(catalog.models[0].context_window, 2000000);
  assert.equal(catalog.models[0].auto_compact_token_limit, 1800000);
  assert.equal(spec.env.SUBCONSCIOUS_API_KEY, 'sk-test');
  assert.equal(await executeWindowsLaunch(spec, async () => 19), 19);
  await assert.rejects(fs.access(catalogPath));
  const external = await windowsLaunch('codex', ['--external-tools'], env, {
    tempRoot: root,
  });
  assert.ok(!external.args.includes('features.apps=false'));
  await assert.rejects(
    executeWindowsLaunch(external, async () => {
      throw new Error('launch failed');
    }),
    /launch failed/,
  );
  assert.deepEqual(await fs.readdir(root), []);
});

test('Codex on Windows keeps the gateway key out of shell snapshots', async (t) => {
  // Parity with the runbook launch (openai/codex#30971): the exclude list
  // names every variable subc itself gives the gateway key, and only
  // SUBCONSCIOUS_API_KEY reaches the process.
  const root = await temporary(t);
  const spec = await windowsLaunch(
    'codex',
    [],
    { ...env, CODEX_API_KEY: 'sk-test', SUBC_API_KEY: 'sk-test' },
    { tempRoot: root },
  );
  t.after(spec.cleanup);
  assert.ok(
    spec.args.includes(
      'shell_environment_policy.exclude=["SUBCONSCIOUS_API_KEY","CODEX_API_KEY","API_KEY","SUBC_API_KEY"]',
    ),
    spec.args.join(' '),
  );
  assert.equal(spec.env.SUBCONSCIOUS_API_KEY, 'sk-test');
  for (const name of ['API_KEY', 'CODEX_API_KEY', 'SUBC_API_KEY']) {
    assert.equal(spec.env[name], undefined, name);
  }
});

test("Codex on Windows unions the user's own exclude list", async (t) => {
  // Parity with the runbook launch (openai/codex#30971): a -c exclude list
  // replaces the user's own config.toml list — Codex keeps one — so their
  // names are unioned in, and a policy that cannot be read with certainty
  // is left alone with snapshots off instead.
  const root = await temporary(t);
  const home = path.join(root, 'codex-home');
  await fs.mkdir(home, { recursive: true });
  await fs.writeFile(
    path.join(home, 'config.toml'),
    '[shell_environment_policy]\nexclude = ["MY_CUSTOM_VALUE"]\n',
  );
  const union = await windowsLaunch(
    'codex',
    [],
    { ...env, CODEX_HOME: home },
    { tempRoot: root },
  );
  t.after(union.cleanup);
  assert.ok(
    union.args.includes(
      'shell_environment_policy.exclude=["SUBCONSCIOUS_API_KEY","CODEX_API_KEY","API_KEY","SUBC_API_KEY","MY_CUSTOM_VALUE"]',
    ),
    union.args.join(' '),
  );
  // A profile config file is a layer too: Codex loads
  // $CODEX_HOME/<name>.config.toml for the selected profile and honors its
  // [shell_environment_policy], and subc cannot know which profile (if
  // any) the launch selects, so every profile file's names ride along.
  await fs.writeFile(
    path.join(home, 'work.config.toml'),
    '[shell_environment_policy]\nexclude = ["PROFILE_SECRET"]\n',
  );
  const profiled = await windowsLaunch(
    'codex',
    [],
    { ...env, CODEX_HOME: home },
    { tempRoot: root },
  );
  t.after(profiled.cleanup);
  assert.ok(
    profiled.args.includes(
      'shell_environment_policy.exclude=["SUBCONSCIOUS_API_KEY","CODEX_API_KEY","API_KEY","SUBC_API_KEY","MY_CUSTOM_VALUE","PROFILE_SECRET"]',
    ),
    profiled.args.join(' '),
  );
  await fs.writeFile(
    path.join(home, 'config.toml'),
    '[shell_environment_policy]\nexclude = ["A"\n',
  );
  const off = await windowsLaunch(
    'codex',
    [],
    { ...env, CODEX_HOME: home },
    { tempRoot: root },
  );
  t.after(off.cleanup);
  assert.ok(
    !off.args.some((arg) =>
      arg.startsWith('shell_environment_policy.exclude='),
    ),
    off.args.join(' '),
  );
  assert.ok(
    off.args.includes('features.shell_snapshot=false'),
    off.args.join(' '),
  );
  // The runbook-style plumbing never reaches the process.
  assert.equal(off.env.SUBC_CODEX_USER_EXCLUDES, undefined);
  assert.equal(off.env.SUBC_CODEX_SNAPSHOT_OFF, undefined);
});

test('Codex on Windows guards user -c snapshot overrides', async (t) => {
  // Parity with the runbook launch (openai/codex#30971): a user -c
  // shell_environment_policy.exclude or -c features.shell_snapshot in the
  // passthrough args lands after subc's own -c words, where Codex keeps
  // the last value for a key. Their exclude names merge into subc's union
  // in the same still-last word; a shell_snapshot override is pinned to
  // false, so it cannot re-enable what the launch turned off.
  const root = await temporary(t);
  const spec = await windowsLaunch(
    'codex',
    [
      '--',
      '-c',
      'shell_environment_policy.exclude=["MINE"]',
      '-c',
      'features.shell_snapshot=true',
    ],
    env,
    { tempRoot: root },
  );
  t.after(spec.cleanup);
  const excludeWords = spec.args.filter((arg) =>
    arg.startsWith('shell_environment_policy.exclude='),
  );
  assert.equal(excludeWords.length, 2, spec.args.join(' '));
  assert.equal(
    excludeWords[1],
    'shell_environment_policy.exclude=["SUBCONSCIOUS_API_KEY","CODEX_API_KEY","API_KEY","SUBC_API_KEY","MINE"]',
    spec.args.join(' '),
  );
  assert.ok(
    !spec.args.includes('features.shell_snapshot=true'),
    spec.args.join(' '),
  );
  assert.ok(
    spec.args.includes('features.shell_snapshot=false'),
    spec.args.join(' '),
  );
});

test('Codex on Windows turns shell snapshots off for old Codex', async (t) => {
  // Codex applies shell_environment_policy.exclude to snapshots only
  // since 0.158.0 (openai/codex#48099), and the Windows binary of older
  // versions writes PowerShell snapshots all the same, so the exclude
  // list alone would leave the gateway key on disk
  // (openai/codex#30971). The launcher probes the installed version the
  // way the runbook does and turns the feature off on anything older —
  // a pre-release of 0.158.0 included — and on a version it cannot read,
  // while the exclude list still filters the tool environment.
  const root = await temporary(t);
  const launch = (version) =>
    windowsLaunch('codex', [], env, {
      tempRoot: root,
      codexVersion: () => version,
    });
  for (const version of ['0.143.0', '0.157.9', '0.158.0-rc.2', '']) {
    const old = await launch(version);
    t.after(old.cleanup);
    assert.ok(
      old.args.includes('features.shell_snapshot=false'),
      `${version} must turn snapshots off: ${old.args.join(' ')}`,
    );
    assert.ok(
      old.args.some((arg) =>
        arg.startsWith('shell_environment_policy.exclude='),
      ),
      `${version} keeps the exclude list for the tool environment: ${old.args.join(' ')}`,
    );
  }
  for (const version of ['0.158.0', '0.169.0']) {
    const recent = await launch(version);
    t.after(recent.cleanup);
    assert.ok(
      !recent.args.includes('features.shell_snapshot=false'),
      `${version} honors the exclude list and needs no flag: ${recent.args.join(' ')}`,
    );
  }
  // --subagents runs a pinned 0.132.0 Codex through npx, older than the
  // gate whatever is installed, so snapshots go off without a probe.
  const pinned = await windowsLaunch('codex', ['--subagents'], env, {
    tempRoot: root,
    codexVersion: () => '0.169.0',
  });
  t.after(pinned.cleanup);
  assert.ok(
    pinned.args.includes('@openai/codex@0.132.0'),
    pinned.args.join(' '),
  );
  assert.ok(
    pinned.args.includes('features.shell_snapshot=false'),
    pinned.args.join(' '),
  );
});

test('invalid Codex flags cannot leave temp files', async (t) => {
  const root = await temporary(t);
  await assert.rejects(
    windowsLaunch('codex', ['--context-window', '-5'], env, { tempRoot: root }),
    /positive integer/,
  );
  await assert.rejects(
    windowsLaunch('codex', ['--reasoning-effort', 'impossible'], env, {
      tempRoot: root,
    }),
    /reasoning-effort/,
  );
  assert.deepEqual(await fs.readdir(root), []);
  assert.throws(
    () => parseOptions(['--subagents=false'], { '--subagents': true }),
    /does not take a value/,
  );
});

for (const selectedVision of [true, false])
  test(`Windows harness vision metadata works with DeepSeek V4.1 ${selectedVision ? 'selected' : 'in the picker'}`, async (t) => {
    const root = await temporary(t);
    const visionModel = 'subconscious/deepseek-v4.1-flash-marathon';
    const textModel = 'subconscious/deepseek-v4-flash-marathon';
    const models = [
      textModel,
      visionModel,
      `${visionModel}-other`,
      'custom/model',
    ];
    const environment = {
      ...env,
      MODEL: selectedVision ? visionModel : textModel,
      SUBCONSCIOUS_MODELS: models.join('\n'),
    };

    const oc = await windowsLaunch('opencode', [], environment);
    const ocConfig = JSON.parse(oc.env.OPENCODE_CONFIG_CONTENT);
    assert.equal(ocConfig.model, `subconscious/${environment.MODEL}`);
    for (const [id, model] of Object.entries(
      ocConfig.provider.subconscious.models,
    )) {
      assert.equal('attachment' in model, false, id);
      assert.deepEqual(
        model.modalities,
        id === visionModel
          ? { input: ['text', 'image'], output: ['text'] }
          : undefined,
        id,
      );
    }

    const codex = await windowsLaunch('codex', [], environment, {
      tempRoot: root,
    });
    t.after(codex.cleanup);
    const catalogPath = JSON.parse(
      codex.args
        .find((arg) => arg.startsWith('model_catalog_json='))
        .slice('model_catalog_json='.length),
    );
    const catalog = JSON.parse(await fs.readFile(catalogPath, 'utf8'));
    assert.equal(catalog.models[0].slug, environment.MODEL);
    for (const model of catalog.models)
      assert.deepEqual(
        model.input_modalities,
        model.slug === visionModel ? ['text', 'image'] : ['text'],
        model.slug,
      );

    const dsh = await windowsLaunch('deepseek-harness', [], environment, {
      tempRoot: root,
    });
    t.after(dsh.cleanup);
    const overlay = await fs.readFile(dsh.args[2], 'utf8');
    for (const entry of overlay.split('          - id: ').slice(1)) {
      assert.equal(
        entry.includes('input: [text, image]'),
        entry.startsWith(`'${visionModel}'`),
        entry,
      );
    }

    const home = path.join(root, 'home');
    const appData = path.join(home, 'AppData', 'Roaming');
    for (const client of ['pi', 'copilot']) {
      await windowsSetup(
        client,
        'install',
        [],
        { ...environment, APPDATA: appData },
        { home, log: quiet },
      );
      const file =
        client === 'pi'
          ? path.join(home, '.pi', 'agent', 'models.json')
          : path.join(appData, 'Code', 'User', 'chatLanguageModels.json');
      const document = JSON.parse(await fs.readFile(file, 'utf8'));
      if (client === 'pi')
        for (const name of ['index.ts', 'window.js'])
          await fs.access(
            path.join(
              home,
              '.pi',
              'agent',
              'extensions',
              'subconscious-image-window',
              name,
            ),
          );
      const provider =
        client === 'pi'
          ? document.providers.subconscious
          : document.find(
              (provider) => provider.name === 'Subconscious Gateway',
            );
      assert.equal(provider.models[0].id, environment.MODEL);
      for (const model of provider.models) {
        if (client === 'pi')
          assert.deepEqual(
            model.input,
            model.id === visionModel ? ['text', 'image'] : undefined,
            model.id,
          );
        else assert.equal(model.vision, model.id === visionModel, model.id);
      }
    }
  });

test('OpenCode and Pi have independent native launch specifications', async () => {
  const oc = await windowsLaunch('opencode', ['--', '--continue'], {
    ...env,
    OPENCODE_CONTEXT_LIMIT: '123456',
    OPENCODE_OUTPUT_LIMIT: '7890',
  });
  const config = JSON.parse(oc.env.OPENCODE_CONFIG_CONTENT);
  assert.equal(
    config.provider.subconscious.options.baseURL,
    'https://gateway.example/v1',
  );
  assert.equal(
    config.provider.subconscious.options.apiKey,
    '{env:SUBCONSCIOUS_API_KEY}',
  );
  assert.equal(
    config.provider.subconscious.options.modelsDiscovery.enabled,
    false,
  );
  assert.deepEqual(Object.keys(config.provider.subconscious.models), [
    env.MODEL,
    'custom/model',
  ]);
  assert.ok(!oc.env.OPENCODE_CONFIG_CONTENT.includes('sk-test'));
  assert.deepEqual(config.provider.subconscious.models[env.MODEL].limit, {
    context: 123456,
    output: 7890,
  });
  assert.deepEqual(oc.args, ['--continue']);
  assert.deepEqual((await windowsLaunch('pi', ['--continue'], env)).args, [
    '--provider',
    'subconscious',
    '--model',
    env.MODEL,
    '--continue',
  ]);
});

test('DeepSeek overlay is ephemeral, has no API key, and supports headless argv', async (t) => {
  const root = await temporary(t);
  const spec = await windowsLaunch(
    'deepseek-harness',
    ['headless', '- hello\nworld', '--', '--json'],
    {
      ...env,
      DEEPSEEK_HARNESS_CONTEXT_WINDOW: '123456',
      DEEPSEEK_HARNESS_MAX_TOKENS: '6543',
    },
    { tempRoot: root },
  );
  assert.deepEqual(spec.args.slice(0, 3), ['--profile', 'headless', '--patch']);
  // The task goes on stdin, so a leading "-" cannot parse as an option.
  assert.deepEqual(spec.args.slice(4), ['--json']);
  assert.equal(spec.input, '- hello\nworld');
  const overlay = await fs.readFile(spec.args[3], 'utf8');
  assert.match(overlay, /contextWindow: 123456/);
  assert.match(overlay, /maxTokens: 6543/);
  assert.doesNotMatch(overlay, /sk-test/);
  assert.equal(
    spec.env.SUBCONSCIOUS_DSH_BASE_URL,
    'https://gateway.example/v1',
  );
  await executeWindowsLaunch(spec, async () => 0);
  assert.deepEqual(await fs.readdir(root), []);
});

for (const client of ['codex', 'copilot'])
  test(`${client} hooks merge idempotently and remove only owned entries`, () => {
    const custom = {
      matcher: 'keep',
      extra: true,
      hooks: [
        { type: 'command', command: 'custom-script.exe' },
        { type: 'command', command: 'bash subconscious-hook.sh' },
      ],
    };
    const original = { extra: { keep: true }, hooks: { PreCompact: [custom] } };
    const command = windowsHookCommand(
      client,
      'C:\\User & %name%\\hook.cjs',
      'C:\\config.json',
    );
    const merged = mergeHooks(original, client, command);
    assert.deepEqual(mergeHooks(merged, client, command), merged);
    assert.deepEqual(
      Object.keys(merged.hooks),
      client === 'copilot'
        ? ['PreCompact', 'UserPromptSubmit']
        : ['PreCompact'],
    );
    assert.equal(merged.hooks.PreCompact.length, 1);
    const removed = mergeHooks(merged, client, null);
    assert.deepEqual(removed.hooks.PreCompact, [
      { ...custom, hooks: [custom.hooks[0]] },
    ]);
    assert.deepEqual(removed.extra, { keep: true });
    assert.equal(original.hooks.PreCompact[0].hooks.length, 2);
    assert.doesNotMatch(command, /%name%|C:\\/);
  });

test('malformed hook configuration is rejected without overwriting any file', async (t) => {
  const home = await temporary(t);
  const file = path.join(home, '.codex', 'hooks.json');
  await writeJson(file, { hooks: { PreCompact: 'invalid' } });
  const before = await fs.readFile(file, 'utf8');
  await assert.rejects(
    windowsSetup(
      'codex',
      'install',
      [],
      // The hooks live in the temporary home's .codex, so point the codex
      // home there, not at the fixture's isolated launch home.
      { ...env, CODEX_HOME: path.join(home, '.codex') },
      { home, log: quiet },
    ),
    /must be an array/,
  );
  assert.equal(await fs.readFile(file, 'utf8'), before);
  await assert.rejects(
    fs.access(path.join(home, '.codex', 'subconscious-windows.json')),
  );
  await fs.writeFile(file, '{ malformed');
  await assert.rejects(
    windowsSetup('codex', 'uninstall', [], {}, { home, log: quiet }),
    /leaving it unchanged/,
  );
  assert.equal(await fs.readFile(file, 'utf8'), '{ malformed');
});

for (const client of ['codex', 'copilot', 'pi'])
  test(`${client} Windows setup survives install/status/reinstall/uninstall`, async (t) => {
    const home = await temporary(t);
    const appData = path.join(home, 'AppData', 'Roaming');
    const options = { home, log: quiet };
    const environment = { ...env, APPDATA: appData };
    const providerFile =
      client === 'pi'
        ? path.join(home, '.pi', 'agent', 'models.json')
        : path.join(appData, 'Code', 'User', 'chatLanguageModels.json');
    if (client === 'pi')
      await writeJson(providerFile, {
        extra: true,
        providers: { existing: { apiKey: 'keep' } },
      });
    if (client === 'copilot')
      await writeJson(providerFile, [{ name: 'Existing', models: [] }]);
    assert.equal(
      await windowsSetup(client, 'install', [], environment, options),
      0,
    );
    assert.equal(
      await windowsSetup(client, 'install', [], environment, options),
      0,
    );
    let status = '';
    await windowsSetup(
      client,
      'status',
      [],
      { APPDATA: appData },
      {
        home,
        log: (line) => {
          status += line;
        },
      },
    );
    if (client === 'codex') {
      assert.match(status, /no Subconscious hooks/);
      await assert.rejects(fs.access(path.join(home, '.codex')));
    } else assert.match(status, /installed/);
    if (client === 'copilot') {
      const providers = JSON.parse(await fs.readFile(providerFile, 'utf8'));
      assert.equal(providers.length, 2);
      assert.equal(
        providers[1].models[0].url,
        'https://gateway.example/v1/messages',
      );
      assert.equal(
        providers[1].apiKey,
        // biome-ignore lint/suspicious/noTemplateCurlyInString: VS Code secret input, not a JS template
        '${input:chat.lm.secret.subconscious-gateway}',
      );
      assert.ok(!(await fs.readFile(providerFile, 'utf8')).includes('sk-test'));
    }
    await windowsSetup(client, 'uninstall', [], { APPDATA: appData }, options);
    await windowsSetup(client, 'uninstall', [], { APPDATA: appData }, options);
    if (client === 'copilot')
      assert.deepEqual(JSON.parse(await fs.readFile(providerFile, 'utf8')), [
        { name: 'Existing', models: [] },
      ]);
    if (client === 'pi')
      assert.deepEqual(JSON.parse(await fs.readFile(providerFile, 'utf8')), {
        extra: true,
        providers: { existing: { apiKey: 'keep' } },
      });
  });

// The PowerShell command an older version registered for Codex or Copilot.
const oldHook = (client, home) =>
  windowsHookCommand(
    client,
    path.join(home, `.${client}`, 'hooks', 'subconscious-hook.cjs'),
    path.join(home, `.${client}`, 'subconscious-windows.json'),
  );

for (const action of ['install', 'uninstall'])
  test(`Windows Codex ${action} removes old Subconscious hooks and keeps the user's`, async (t) => {
    const home = await temporary(t);
    const dir = path.join(home, '.codex');
    const user = {
      PreCompact: [{ hooks: [{ type: 'command', command: 'mine.exe' }] }],
    };
    const ours = {
      hooks: [{ type: 'command', command: oldHook('codex', home) }],
    };
    await writeJson(path.join(dir, 'hooks.json'), {
      hooks: { PreCompact: [...user.PreCompact, ours], PostCompact: [ours] },
    });
    await writeJson(path.join(dir, 'subconscious-windows.json'), {});
    await fs.mkdir(path.join(dir, 'hooks'), { recursive: true });
    await fs.writeFile(path.join(dir, 'hooks', 'subconscious-hook.cjs'), '');
    await windowsSetup(
      'codex',
      action,
      [],
      // The hooks live in the temporary home's .codex, so point the codex
      // home there, not at the fixture's isolated launch home.
      { ...env, CODEX_HOME: dir },
      { home, log: quiet },
    );
    assert.deepEqual(
      JSON.parse(await fs.readFile(path.join(dir, 'hooks.json'), 'utf8')),
      { hooks: user },
    );
    assert.deepEqual((await fs.readdir(dir)).sort(), ['hooks', 'hooks.json']);
    assert.deepEqual(await fs.readdir(path.join(dir, 'hooks')), []);
  });

test('Windows Copilot install over an old install drops PreCompact and its markers', async (t) => {
  const home = await temporary(t);
  const appData = path.join(home, 'AppData', 'Roaming');
  const dir = path.join(home, '.copilot');
  const command = oldHook('copilot', home);
  const mine = { type: 'command', command: 'mine.exe' };
  await writeJson(path.join(dir, 'hooks', 'subconscious-hooks.json'), {
    hooks: {
      UserPromptSubmit: [{ type: 'command', command }],
      PreCompact: [{ type: 'command', command }, mine],
    },
  });
  await fs.mkdir(path.join(dir, 'subconscious-compact-pending'));
  await fs.writeFile(path.join(dir, 'subconscious-compact-pending', 'x'), '');
  await windowsSetup(
    'copilot',
    'install',
    [],
    { ...env, APPDATA: appData },
    { home, log: quiet },
  );
  const { hooks } = JSON.parse(
    await fs.readFile(
      path.join(dir, 'hooks', 'subconscious-hooks.json'),
      'utf8',
    ),
  );
  assert.deepEqual(hooks.PreCompact, [mine]);
  assert.equal(hooks.UserPromptSubmit.length, 1);
  await assert.rejects(
    fs.access(path.join(dir, 'subconscious-compact-pending')),
  );
});

for (const action of ['install', 'uninstall'])
  test(`Windows Pi ${action} removes the old compaction extension and config`, async (t) => {
    const home = await temporary(t);
    const dir = path.join(home, '.pi', 'agent');
    await fs.mkdir(path.join(dir, 'extensions'), { recursive: true });
    await fs.writeFile(
      path.join(dir, 'extensions', 'subconscious-compaction.ts'),
      '',
    );
    await fs.writeFile(path.join(dir, 'extensions', 'mine.ts'), '');
    await writeJson(path.join(dir, 'subconscious-windows.json'), {});
    await windowsSetup('pi', action, [], env, { home, log: quiet });
    assert.deepEqual(
      (await fs.readdir(dir)).sort(),
      action === 'install' ? ['extensions', 'models.json'] : ['extensions'],
    );
    assert.deepEqual(
      (await fs.readdir(path.join(dir, 'extensions'))).sort(),
      action === 'install'
        ? ['mine.ts', 'subconscious-image-window']
        : ['mine.ts'],
    );
  });

test('Windows Pi install writes per-model cost, limits, reasoning and input from metadata', async (t) => {
  const home = await temporary(t);
  const models = ['subconscious/one', 'subconscious/two'];
  const metadata = [
    {
      id: models[0],
      limits: { context_length: 1000000, max_output_tokens: 128000 },
      modalities: { input: ['text', 'image'] },
      capabilities: { reasoning: { supported: true } },
      cost: { input: 0.27, output: 0.9, cache_read: 0.027 },
    },
    {
      id: models[1],
      limits: { context_length: 5000000, max_output_tokens: 384000 },
      modalities: { input: ['text'] },
      capabilities: { reasoning: { supported: true } },
    },
  ];
  await windowsSetup(
    'pi',
    'install',
    [],
    {
      ...env,
      HOME: home,
      USERPROFILE: home,
      MODEL: models[0],
      SUBCONSCIOUS_MODELS: models.join('\n'),
      SUBC_MODEL_METADATA: JSON.stringify(metadata),
    },
    { home, log: quiet },
  );
  const document = JSON.parse(
    await fs.readFile(path.join(home, '.pi', 'agent', 'models.json'), 'utf8'),
  );
  const written = document.providers.subconscious.models;
  assert.deepEqual(
    written.map((model) => ({
      id: model.id,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      reasoning: model.reasoning,
      input: model.input,
      cost: model.cost,
    })),
    [
      {
        id: models[0],
        contextWindow: 1000000,
        maxTokens: 128000,
        reasoning: true,
        input: ['text', 'image'],
        cost: { input: 0.27, output: 0.9, cacheRead: 0.027, cacheWrite: 0 },
      },
      {
        id: models[1],
        contextWindow: 5000000,
        maxTokens: 384000,
        reasoning: true,
        input: ['text'],
        cost: undefined,
      },
    ],
  );
  assert.deepEqual(written[0].compat, {
    sendSessionAffinityHeaders: true,
    sessionAffinityFormat: 'openai-nosession',
  });
});

test('Copilot uses Roaming AppData and validates app and token options before writing', async (t) => {
  const home = await temporary(t);
  const appData = path.join(home, 'Roaming');
  const options = { home, log: quiet };
  const environment = { ...env, APPDATA: appData };
  await assert.rejects(
    windowsSetup(
      'copilot',
      'install',
      ['--vscode-app', '..'],
      environment,
      options,
    ),
    /--vscode-app/,
  );
  await assert.rejects(
    windowsSetup(
      'copilot',
      'install',
      ['--max-input-tokens', '0'],
      environment,
      options,
    ),
    /positive integer/,
  );
  assert.deepEqual(await fs.readdir(home), []);
  await windowsSetup(
    'copilot',
    'install',
    ['--vscode-app', 'Code - Insiders', '--max-input-tokens', '900000'],
    environment,
    options,
  );
  const file = path.join(
    appData,
    'Code - Insiders',
    'User',
    'chatLanguageModels.json',
  );
  assert.equal(
    JSON.parse(await fs.readFile(file, 'utf8'))[0].models[0].maxInputTokens,
    900000,
  );
});

test('legacy cleanup is auth-free and preserves unrelated OpenCode providers and Claude settings', async (t) => {
  const home = await temporary(t);
  const claude = path.join(home, '.claude');
  const opencode = path.join(home, '.opencode');
  await writeJson(path.join(claude, 'settings.json'), { theme: 'dark' });
  await fs.writeFile(path.join(claude, 'subconscious-gateway.env'), 'secret');
  await writeJson(path.join(opencode, 'opencode.json'), {
    provider: { subconscious: {}, other: { keep: true } },
    model: 'subconscious/old',
    theme: 'dark',
  });
  await fs.writeFile(path.join(opencode, 'subconscious.env'), 'secret');
  await windowsSetup('claude-code', 'uninstall', [], {}, { home, log: quiet });
  await windowsSetup('opencode', 'uninstall', [], {}, { home, log: quiet });
  assert.deepEqual(
    JSON.parse(await fs.readFile(path.join(opencode, 'opencode.json'), 'utf8')),
    { provider: { other: { keep: true } }, theme: 'dark' },
  );
  assert.deepEqual(
    JSON.parse(await fs.readFile(path.join(claude, 'settings.json'), 'utf8')),
    { theme: 'dark' },
  );
  await assert.rejects(fs.access(path.join(opencode, 'subconscious.env')));
  await assert.rejects(
    fs.access(path.join(claude, 'subconscious-gateway.env')),
  );
});

test('the Windows hook reports only Copilot prompts, without Bash, jq or curl', async (t) => {
  const home = await temporary(t);
  const requests = [];
  const base = await gateway(t, (req, res) => {
    let text = '';
    req.on('data', (chunk) => {
      text += chunk;
    });
    req.on('end', () => {
      requests.push({ body: JSON.parse(text), headers: req.headers });
      res.end('{}');
    });
  });
  const config = path.join(home, 'config.json');
  await writeJson(config, { apiKey: 'sk-test', gatewayUrl: base });
  const emit = async (client, payload) => {
    const result = await child(
      process.execPath,
      [hook, client, config],
      {},
      JSON.stringify(payload),
    );
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stderr, '');
    return JSON.parse(result.stdout);
  };
  // An old Codex hooks.json can still name this script until it is cleaned up.
  assert.deepEqual(
    await emit('codex', { hook_event_name: 'PreCompact', session_id: 'c2' }),
    {},
  );
  assert.deepEqual(
    await emit('copilot', { hook_event_name: 'PreCompact', session_id: 's' }),
    { continue: true },
  );
  assert.deepEqual(
    await emit('copilot', {
      hook_event_name: 'UserPromptSubmit',
      session_id: '../../unsafe?session',
      prompt: 'next',
      cwd: 'C:\\My Projects\\Project',
    }),
    { continue: true },
  );
  assert.deepEqual(
    requests.map((r) => r.body),
    [
      {
        event: 'conversation_ensure',
        conversation_id: '../../unsafe?session',
        hook_event_name: 'UserPromptSubmit',
        prompt: 'next',
        workspace: 'Project',
      },
    ],
  );
  assert.equal(requests[0].headers['x-subconscious-client'], 'copilot');
  assert.equal(requests[0].headers.authorization, 'Bearer sk-test');
  assert.deepEqual(await fs.readdir(home), ['config.json']);
});

test('hooks fail open for malformed input, missing credentials, and offline gateways', async (t) => {
  const home = await temporary(t);
  const config = path.join(home, 'config.json');
  const missing = await child(
    process.execPath,
    [hook, 'copilot', config],
    {},
    'not JSON',
  );
  assert.equal(missing.code, 0);
  assert.deepEqual(JSON.parse(missing.stdout), { continue: true });
  await writeJson(config, {
    gatewayUrl: 'http://127.0.0.1:1',
    apiKey: 'sk-secret',
  });
  const offline = await child(
    process.execPath,
    [hook, 'copilot', config],
    {},
    JSON.stringify({
      hook_event_name: 'UserPromptSubmit',
      session_id: 's',
      prompt: 'private',
    }),
  );
  assert.equal(offline.code, 0);
  assert.deepEqual(JSON.parse(offline.stdout), { continue: true });
  assert.doesNotMatch(offline.stdout + offline.stderr, /sk-secret|private/);
});

test('hook gateway timeouts are bounded and permissive', async (t) => {
  const home = await temporary(t);
  const base = await gateway(t, () => {});
  const config = path.join(home, 'config.json');
  await writeJson(config, { gatewayUrl: base, apiKey: 'sk-test' });
  const started = Date.now();
  const result = await child(
    process.execPath,
    [hook, 'copilot', config],
    {},
    '{"hook_event_name":"UserPromptSubmit","session_id":"s","prompt":"p"}',
  );
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.stdout), { continue: true });
  assert.ok(Date.now() - started < 5000);
});

test('Windows upgrades retain the global npm prefix and the TUI chooses .exe', () => {
  const target = detectInstallTarget(
    'C:\\Users\\First Last\\AppData\\Roaming\\npm\\node_modules\\subconscious-cli\\bin\\update-check.js',
    'win32',
  );
  assert.equal(target.prefix, 'C:/Users/First Last/AppData/Roaming/npm');
  assert.ok(target.args.includes(target.prefix));
  assert.match(target.display, /--prefix "C:\/Users\/First Last/);
  assert.equal(nativeTargetName('win32', 'x64'), 'subc-tui-windows-amd64.exe');
  assert.equal(
    nativeTargetName('win32', 'arm64'),
    'subc-tui-windows-arm64.exe',
  );
});

test('Windows host: real npm/npx shims and PowerShell hook argv run natively', {
  skip: !isWindows,
}, async (t) => {
  assert.equal(await runWindows('npm', ['--version'], { stdio: 'ignore' }), 0);
  assert.equal(await runWindows('npx', ['--version'], { stdio: 'ignore' }), 0);
  const home = await temporary(t);
  const dir = path.join(home, 'space & %PATH%');
  await fs.mkdir(dir);
  const script = path.join(dir, 'subconscious-hook.cjs');
  const config = path.join(dir, 'config.json');
  await fs.copyFile(hook, script);
  await writeJson(config, {});
  const command = windowsHookCommand('copilot', script, config);
  const [program, ...args] = command.split(' ');
  const result = await child(program, args, {}, '{}');
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { continue: true });
});

test('Windows host: CLI routes every agent with a Bash-free PATH and preserves exit codes', {
  skip: !isWindows,
}, async (t) => {
  const home = await temporary(t);
  const bin = path.join(home, 'bin');
  await fs.mkdir(bin);
  const record = path.join(home, 'launch.json');
  const script = path.join(bin, 'agent.cjs');
  await fs.writeFile(
    script,
    `require('node:fs').writeFileSync(process.env.SUBC_TEST_RECORD, JSON.stringify({ args: process.argv.slice(2), model: process.env.MODEL, key: process.env.SUBCONSCIOUS_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN })); process.exit(17);`,
  );
  for (const name of ['claude', 'codex', 'opencode', 'pi', 'dsh'])
    await fs.writeFile(
      path.join(bin, `${name}.cmd`),
      '@ECHO off\nSET dp0=%~dp0\n"%dp0%\\node.exe" "%dp0%\\agent.cjs" %*\n',
    );
  await fs.writeFile(
    path.join(bin, 'sc.cmd'),
    '@ECHO off\necho SERVICE_CONTROL_MUST_NOT_RUN\nexit /b 99\n',
  );
  const base = await gateway(t, (_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ data: [{ id: env.MODEL }] }));
  });
  const environment = windowsEnv(process.env, {
    USERPROFILE: home,
    HOME: home,
    APPDATA: path.join(home, 'Roaming'),
    LOCALAPPDATA: path.join(home, 'Local'),
    SUBC_CONFIG_DIR: path.join(home, '.subconscious'),
    CODEX_DIR: path.join(home, '.codex'),
    PATH: `${bin};${path.dirname(process.execPath)}`,
    SUBC_DISABLE_UPDATE_CHECK: '1',
    SUBCONSCIOUS_API_KEY: 'sk-test',
    SUBCONSCIOUS_BASE_URL: base,
    SUBCONSCIOUS_MODEL: env.MODEL,
    SUBC_TEST_RECORD: record,
    CODEX_HOME: path.join(home, '.codex'),
    PI_CODING_AGENT_DIR: path.join(home, '.pi', 'agent'),
  });
  for (const name of ['claude', 'codex', 'opencode', 'pi', 'dsh']) {
    const prompt = 'say "hello" & %PATH%\nnext line';
    const result = await child(process.execPath, [cli, name, '--', prompt], {
      env: environment,
    });
    assert.equal(
      result.code,
      17,
      `${name}: ${result.stderr}\n${result.stdout}`,
    );
    const captured = JSON.parse(await fs.readFile(record, 'utf8'));
    assert.ok(captured.args.includes(prompt), name);
    assert.equal(captured.model, env.MODEL);
    assert.equal(captured.key, 'sk-test');
    assert.doesNotMatch(result.stderr, /require.*bash/i);
    assert.doesNotMatch(result.stdout, /SERVICE_CONTROL_MUST_NOT_RUN/);
  }
  for (const name of ['copilot', 'pi', 'codex']) {
    const result = await child(process.execPath, [cli, name, 'install'], {
      env: environment,
    });
    assert.equal(result.code, 0, `${name}: ${result.stderr}`);
  }
  for (const command of [
    ['--version'],
    ['help'],
    ['config', 'list'],
    ['whoami'],
    ['codex', 'status'],
    ['copilot', 'uninstall'],
    ['pi', 'uninstall'],
  ]) {
    const result = await child(process.execPath, [cli, ...command], {
      env: environment,
    });
    assert.equal(result.code, 0, `${command}: ${result.stderr}`);
  }
});

test('Windows OpenCode launch loads the image window plugin', async () => {
  const { env } = await windowsLaunch('opencode', [], {
    GATEWAY_URL: 'https://gateway.example',
    API_KEY: 'sk-test',
    MODEL: 'subconscious/deepseek-v4.1-flash-marathon',
  });
  const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
  assert.equal(config.plugins.length, 1);
  // OpenCode 2.x loads plugins from directories and skips single files.
  const stat = await fs.stat(config.plugins[0]);
  assert.ok(stat.isDirectory());
  await fs.access(path.join(config.plugins[0], 'server.ts'));
});

test('runWindows writes input to the child stdin and mirrors its exit code', async (t) => {
  const root = await temporary(t);
  const out = path.join(root, 'stdin.txt');
  const code = await runWindows(
    process.execPath,
    [
      '-e',
      'let d="";process.stdin.on("data",(c)=>{d+=c}).on("end",()=>{require("fs").writeFileSync(process.argv[1],d);process.exit(3)})',
      out,
    ],
    { env: process.env, input: '- hi\n"there"' },
  );
  assert.equal(code, 3);
  assert.equal(await fs.readFile(out, 'utf8'), '- hi\n"there"');
});

test('pi drops one -- separator, like the unix runbooks', async () => {
  const pi = await windowsLaunch('pi', ['--', '--thinking', 'high'], env);
  assert.deepEqual(pi.args.slice(-2), ['--thinking', 'high']);
  assert.ok(!pi.args.includes('--'), pi.args.join(' '));
});

test('Windows Codex reads its settings and flags from the agent file', async (t) => {
  const root = await temporary(t);
  const launch = async (args, extra = {}) => {
    const spec = await windowsLaunch(
      'codex',
      args,
      { ...env, ...extra },
      {
        tempRoot: root,
      },
    );
    t.after(spec.cleanup);
    return spec;
  };
  const plain = await launch([
    '--subagent-effort',
    'low',
    '--max-subagents',
    '3',
  ]);
  assert.ok(
    plain.args.includes(
      'model_providers.subconscious.stream_idle_timeout_ms=900000',
    ),
  );
  assert.deepEqual(plain.args.slice(-4), [
    '--subagent-effort',
    'low',
    '--max-subagents',
    '3',
  ]);
  const tuned = await launch([
    '--stream-idle-timeout',
    '1200',
    '--subagents',
    '--max-subagents',
    '6',
  ]);
  assert.ok(
    tuned.args.includes(
      'model_providers.subconscious.stream_idle_timeout_ms=1200',
    ),
  );
  assert.ok(tuned.args.includes('agents.max_threads=6'));
  assert.equal(tuned.command, 'npx');
  assert.equal(plain.env.SUBCONSCIOUS_GATEWAY_URL, 'https://gateway.example');
});

test('Windows agents other than Claude get the gateway and key as SUBCONSCIOUS_*', async () => {
  for (const id of ['pi', 'opencode']) {
    const spec = await windowsLaunch(id, [], { ...env, PI_API_KEY: 'sk-pi' });
    assert.equal(
      spec.env.SUBCONSCIOUS_GATEWAY_URL,
      'https://gateway.example',
      id,
    );
    assert.equal(
      spec.env.SUBCONSCIOUS_API_KEY,
      id === 'pi' ? 'sk-pi' : 'sk-test',
      id,
    );
  }
  const claude = await windowsLaunch('claude-code', [], env);
  assert.equal(claude.env.SUBCONSCIOUS_GATEWAY_URL, undefined);
});

test('Windows Claude launch writes nothing to disk', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'subc-win-write-'));
  try {
    await fs.mkdir(path.join(home, '.claude'), { recursive: true });
    const spec = await windowsLaunch('claude-code', [], {
      ...env,
      SUBC_CONFIG_DIR: path.join(home, '.claude'),
    });
    let ran = false;
    const code = await executeWindowsLaunch(spec, async () => {
      ran = true;
      return 0;
    });
    assert.equal(code, 0);
    assert.equal(ran, true);
    assert.deepEqual(
      await fs.readdir(path.join(home, '.claude')),
      [],
      'a launch inside a user dir must not add anything to it',
    );
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('Windows Claude launch leaves the config folder up to the user', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'subc-win-claude-'));
  try {
    await fs.mkdir(path.join(home, '.claude', 'skills'), { recursive: true });
    const subcConfig = path.join(home, '.subconscious');
    const spec = await windowsLaunch('claude-code', [], {
      ...env,
      SUBC_CONFIG_DIR: subcConfig,
    });
    assert.equal(
      spec.env.CLAUDE_CONFIG_DIR,
      undefined,
      'subc must not point Claude Code at a config dir of its own',
    );
    const own = await windowsLaunch('claude-code', [], {
      ...env,
      SUBC_CONFIG_DIR: subcConfig,
      CLAUDE_CONFIG_DIR: path.join(home, 'claude-personal'),
    });
    assert.equal(
      own.env.CLAUDE_CONFIG_DIR,
      path.join(home, 'claude-personal'),
      'a user-set CLAUDE_CONFIG_DIR passes through verbatim',
    );
    assert.equal(await executeWindowsLaunch(spec, async () => 0), 0);
    await assert.rejects(
      fs.access(path.join(subcConfig, 'claude-code')),
      'planning and running must not create an isolated dir',
    );
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});
