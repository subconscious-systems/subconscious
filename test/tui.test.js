import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Tests that drive the CLI with POSIX shell fakes (#!/bin/sh binaries, a
// ':'-separated PATH, HOME as the home directory), which Windows cannot run.
const POSIX_ONLY =
  process.platform === 'win32' && 'POSIX shell fakes do not run on Windows';

const CLI = fileURLToPath(new URL('../bin/cli.js', import.meta.url));

const testConfigDir = await fs.mkdtemp(
  path.join(os.tmpdir(), 'subc-tui-test-'),
);
process.env.SUBC_CONFIG_DIR = testConfigDir;
process.env.NO_COLOR = '1';
process.env.SUBC_DISABLE_UPDATE_CHECK = '1';

// profiles.js reads SUBC_CONFIG_DIR and colors.js reads NO_COLOR when they
// load, and tui.js pulls in both, so import them after setting the env.
const profiles = await import('../bin/profiles.js');
const {
  createLocalTuiState,
  createTuiState,
  isTuiResult,
  loadRemoteTuiUpdates,
  nativeTargetName,
  resolveTuiExecutable,
  runTui,
  tuiSourceIsNewerThan,
  writeAtomicJson,
} = await import('../bin/tui.js');

// Fail the whole file before any test can write outside the temp dir.
assert.equal(profiles.PROFILES_DIR, path.join(testConfigDir, 'profiles'));

after(async () => {
  await fs.rm(testConfigDir, { recursive: true, force: true });
});

async function writeFakeTui(script) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'subc-fake-tui-'));
  const file = path.join(dir, 'fake-tui.mjs');
  await fs.writeFile(file, script);
  return file;
}

test('nativeTargetName maps npm platforms and architectures to Go binaries', () => {
  assert.equal(nativeTargetName('darwin', 'arm64'), 'subc-tui-darwin-arm64');
  assert.equal(nativeTargetName('linux', 'x64'), 'subc-tui-linux-amd64');
  assert.equal(nativeTargetName('win32', 'x64'), 'subc-tui-windows-amd64.exe');
  assert.equal(nativeTargetName('freebsd', 'x64'), null);
});

test('SUBC_TUI_BIN overrides packaged and source-checkout binaries', async () => {
  const executable = await resolveTuiExecutable({
    binary: '/tmp/custom-subc-tui',
  });
  assert.deepEqual(executable, {
    command: '/tmp/custom-subc-tui',
    args: [],
    cwd: undefined,
  });
});

test('source checkouts skip a native TUI binary older than the Go source', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'subc-stale-tui-'));
  const binary = path.join(dir, 'subc-tui');
  const source = path.join(dir, 'main.go');
  const now = Date.now();
  await fs.writeFile(binary, 'old');
  await fs.utimes(binary, new Date(now - 10_000), new Date(now - 10_000));
  await fs.writeFile(source, 'package main\n');
  await fs.utimes(source, new Date(now), new Date(now));
  assert.equal(await tuiSourceIsNewerThan(binary, source), true);
  await fs.utimes(binary, new Date(now + 10_000), new Date(now + 10_000));
  assert.equal(await tuiSourceIsNewerThan(binary, source), false);
});

test('an agent selected in the TUI launches instead of failing as unknown', {
  skip: POSIX_ONLY,
}, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'subc-tui-agent-'));
  const home = path.join(root, 'home');
  const config = path.join(root, 'config');
  const bin = path.join(root, 'bin');
  const marker = path.join(root, 'launched');
  await fs.mkdir(home);
  await fs.mkdir(bin);
  await fs.writeFile(
    path.join(bin, 'opencode'),
    '#!/bin/sh\n' +
      'if [ "$1" = "--help" ]; then\n' +
      "  printf '%s\\n' '  --standalone  Use a private server'\n" +
      '  exit 0\n' +
      'fi\n' +
      ': > "$LAUNCH_MARKER"\n' +
      'exit 0\n',
    { mode: 0o755 },
  );
  const fakeTui = path.join(root, 'fake-tui.mjs');
  await fs.writeFile(
    fakeTui,
    `#!${process.execPath}\n` +
      "import fs from 'node:fs';\n" +
      'const argv = process.argv.slice(2);\n' +
      "const result = argv[argv.indexOf('--result') + 1];\n" +
      "fs.writeFileSync(result, JSON.stringify({ args: ['-p', 'default', 'opencode'] }) + '\\n');\n",
    { mode: 0o755 },
  );
  const preload = path.join(root, 'tty.mjs');
  await fs.writeFile(
    preload,
    'process.stdin.isTTY = true;\nprocess.stdout.isTTY = true;\n',
  );
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      /^(OPENCODE|XDG_|SUBC_|SUBCONSCIOUS_)/i.test(key) ||
      /^(https?_proxy|no_proxy|all_proxy)$/i.test(key)
    ) {
      delete env[key];
    }
  }
  env.HOME = home;
  env.SUBC_CONFIG_DIR = config;
  env.PATH = `${bin}:/usr/bin:/bin`;
  env.TERM = 'xterm-256color';
  env.SUBC_TUI_BIN = fakeTui;
  env.SUBC_DISABLE_UPDATE_CHECK = '1';
  env.SUBCONSCIOUS_API_KEY = 'sk-check';
  env.SUBCONSCIOUS_MODELS = 'subconscious/check-model';
  env.SUBCONSCIOUS_BASE_URL = 'http://127.0.0.1:9';
  env.LAUNCH_MARKER = marker;
  let stdout = '';
  let stderr = '';
  const child = spawn(process.execPath, ['--import', preload, CLI], {
    env,
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  try {
    const deadline = Date.now() + 5000;
    let launched = false;
    while (Date.now() < deadline) {
      try {
        await fs.access(marker);
        launched = true;
        break;
      } catch {
        // keep waiting
      }
      if (child.exitCode !== null) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(
      launched,
      true,
      `TUI-selected opencode did not launch; stdout=${stdout} stderr=${stderr}`,
    );
    assert.doesNotMatch(stdout, /Unknown command: opencode/);
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('TUI results can carry an inline base URL into the selected launch', () => {
  assert.equal(
    isTuiResult({
      args: ['-p', 'default', 'claude'],
      baseUrl: 'https://gateway.example',
    }),
    true,
  );
  assert.equal(isTuiResult({ args: ['claude'], baseUrl: 42 }), false);
});

test('createTuiState includes resolved platform URL fields', async () => {
  await profiles.ensureProfile('platform-test', 'secret-key');
  await profiles.updateProfile('platform-test', {
    PLATFORM_URL: 'https://platform-dev.example',
  });
  const state = await createTuiState('platform-test', {
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ data: [{ id: 'subconscious/test' }] }),
    }),
    discoverSessions: async () => [],
    disableUpdateCheck: true,
  });
  assert.equal(state.platformUrl, 'https://platform-dev.example');
  assert.equal(state.savedPlatformUrl, 'https://platform-dev.example');
  assert.equal(state.platformOverridden, false);
  assert.equal(state.modelsLoading, false);
  assert.equal(state.sessionsLoading, false);
});

test('writeAtomicJson replaces a file that is being read', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'subc-atomic-json-'));
  const file = path.join(dir, 'updates.json');
  let stop = false;
  const reader = (async () => {
    while (!stop) {
      try {
        JSON.parse(await fs.readFile(file, 'utf8'));
      } catch {
        // A replace can leave a missing file for one poll.
      }
    }
  })();

  try {
    for (let i = 0; i < 20; i++) {
      await writeAtomicJson(file, {
        n: i,
        modelsLoading: false,
        sessionsLoading: false,
      });
    }
    const last = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.equal(last.n, 19);
    assert.equal(last.modelsLoading, false);
    assert.equal(last.sessionsLoading, false);
  } finally {
    stop = true;
    await reader;
  }
});

test('createLocalTuiState stays on disk and marks remote data as loading', async () => {
  const fetches = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (...args) => {
    fetches.push(args);
    throw new Error('network should not run for local TUI state');
  };
  try {
    await profiles.ensureProfile('local-tui', 'secret-key');
    const state = await createLocalTuiState('local-tui');
    assert.equal(state.modelsLoading, true);
    assert.equal(state.sessionsLoading, true);
    assert.equal(state.modelSource, 'packaged');
    assert.deepEqual(state.sessions, []);
    assert.equal(fetches.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('remote TUI patches do not overlap', async () => {
  await profiles.ensureProfile('patch-order', 'secret-key');
  const state = await createLocalTuiState('patch-order');
  let entered = 0;
  let releaseFirst;
  const holdFirst = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let firstStarted;
  const firstEntered = new Promise((resolve) => {
    firstStarted = resolve;
  });
  const merged = {};
  const done = loadRemoteTuiUpdates(state, {
    disableUpdateCheck: true,
    resolveCatalog: async () => ({
      models: ['subconscious/live'],
      defaultModels: ['subconscious/live'],
      source: 'available',
      error: null,
    }),
    discoverSessions: async () => [
      {
        key: 'claude:session-1',
        harness: 'claude',
        harnessName: 'Claude Code',
        title: 'Repair auth',
        cwd: '/work',
        updatedAt: '2026-09-03T10:00:00Z',
        model: 'subconscious/live',
        portable: true,
      },
    ],
    writePatch: async (partial) => {
      entered += 1;
      if (entered === 1) {
        firstStarted();
        await holdFirst;
      }
      Object.assign(merged, partial);
    },
  });

  await firstEntered;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(entered, 1);
  releaseFirst();
  await done;
  assert.equal(merged.modelsLoading, false);
  assert.equal(merged.sessionsLoading, false);
  assert.deepEqual(merged.models, ['subconscious/live']);
  assert.equal(merged.sessions[0].key, 'claude:session-1');
});

test('runTui streams catalog and session patches after the TUI starts', async () => {
  await profiles.ensureProfile('stream-tui', 'secret-key');
  const fake = await writeFakeTui(`
    import fs from 'node:fs/promises';
    const updates = process.argv[process.argv.indexOf('--updates') + 1];
    const result = process.argv[process.argv.indexOf('--result') + 1];
    const deadline = Date.now() + 3000;
    let captured;
    while (Date.now() < deadline) {
      try {
        const data = JSON.parse(await fs.readFile(updates, 'utf8'));
        if (data.modelsLoading === false && data.sessionsLoading === false) {
          captured = data;
          break;
        }
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    if (!captured) process.exit(2);
    await fs.writeFile(result, JSON.stringify({ args: ['models'], captured }) + '\\n');
  `);

  const result = await runTui({
    profileName: 'stream-tui',
    binary: process.execPath,
    binaryArgs: [fake],
    stdio: 'ignore',
    disableUpdateCheck: true,
    resolveCatalog: async () => ({
      models: ['subconscious/live'],
      defaultModels: ['subconscious/live'],
      source: 'available',
      error: null,
    }),
    discoverSessions: async () => [
      {
        key: 'claude:session-1',
        harness: 'claude',
        harnessName: 'Claude Code',
        title: 'Repair auth',
        cwd: '/work',
        updatedAt: '2026-09-03T10:00:00Z',
        model: 'subconscious/live',
        portable: true,
      },
    ],
  });

  assert.equal(result.args[0], 'models');
  assert.equal(result.captured.modelSource, 'available');
  assert.deepEqual(result.captured.models, ['subconscious/live']);
  assert.equal(result.captured.sessions[0].key, 'claude:session-1');
});

test('runTui aborts leftover remote work when the TUI exits first', async () => {
  await profiles.ensureProfile('abort-tui', 'secret-key');
  const fake = await writeFakeTui(`
    import fs from 'node:fs';
    const result = process.argv[process.argv.indexOf('--result') + 1];
    fs.writeFileSync(result, JSON.stringify({ args: ['whoami'] }) + '\\n');
  `);

  let catalogCalls = 0;
  const started = Date.now();
  const result = await runTui({
    profileName: 'abort-tui',
    binary: process.execPath,
    binaryArgs: [fake],
    stdio: 'ignore',
    disableUpdateCheck: true,
    resolveCatalog: ({ signal }) =>
      new Promise((resolve, reject) => {
        catalogCalls += 1;
        const timer = setTimeout(
          () =>
            resolve({
              models: ['too-late'],
              defaultModels: ['too-late'],
              source: 'available',
              error: null,
            }),
          10_000,
        );
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            const error = new Error('cancelled');
            error.name = 'AbortError';
            reject(error);
          },
          { once: true },
        );
      }),
    discoverSessions: ({ signal }) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve([]), 10_000);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            const error = new Error('cancelled');
            error.name = 'AbortError';
            reject(error);
          },
          { once: true },
        );
      }),
  });

  assert.equal(result.args[0], 'whoami');
  assert.equal(catalogCalls, 1);
  assert.ok(Date.now() - started < 2000);
});

test('runTui starts the TUI before any remote work', async () => {
  await profiles.ensureProfile('order-tui', 'secret-key');
  const fake = await writeFakeTui(`
    import fs from 'node:fs';
    const result = process.argv[process.argv.indexOf('--result') + 1];
    fs.writeFileSync(result, JSON.stringify({ args: ['whoami'] }) + '\\n');
  `);
  const { spawn } = await import('node:child_process');
  const events = [];
  const result = await runTui({
    profileName: 'order-tui',
    binary: process.execPath,
    binaryArgs: [fake],
    stdio: 'ignore',
    disableUpdateCheck: true,
    spawn: (...args) => {
      events.push('tui');
      return spawn(...args);
    },
    resolveCatalog: async () => {
      events.push('catalog');
      return {
        models: ['subconscious/live'],
        defaultModels: ['subconscious/live'],
        source: 'available',
        error: null,
      };
    },
    discoverSessions: async () => {
      events.push('sessions');
      return [];
    },
  });

  assert.equal(result.args[0], 'whoami');
  assert.equal(events[0], 'tui');
});
