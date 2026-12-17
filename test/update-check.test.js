import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  compareVersions,
  detectInstallTarget,
  fetchLatestVersion,
  installLatest,
  moveUpdateSelection,
  renderUpdateNotice,
  renderUpdateOptions,
  showUpdateNotice,
  withBackgroundUpdateCheck,
} from '../bin/update-check.js';

// Tests that drive the CLI with POSIX shell fakes (#!/bin/sh binaries, a
// ':'-separated PATH, HOME as the home directory), which Windows cannot run.
const POSIX_ONLY =
  process.platform === 'win32' && 'POSIX shell fakes do not run on Windows';

process.env.NO_COLOR = '1';

const CLI = fileURLToPath(new URL('../bin/cli.js', import.meta.url));

test('compareVersions follows semantic version precedence', () => {
  assert.equal(compareVersions('4.0.1', '4.0.0'), 1);
  assert.equal(compareVersions('4.1.0', '4.0.9'), 1);
  assert.equal(compareVersions('5.0.0', '4.99.99'), 1);
  assert.equal(compareVersions('4.0.0', '4.0.0'), 0);
  assert.equal(compareVersions('4.0.0-beta.2', '4.0.0-beta.1'), 1);
  assert.equal(compareVersions('4.0.0', '4.0.0-beta.2'), 1);
  assert.equal(compareVersions('4.1.0-windows.0', '4.1.0'), -1);
  assert.equal(compareVersions('4.1.0-windows.0', '4.0.18'), 1);
  assert.equal(compareVersions('v6.0.1', '6.0.0'), 1);
});

test('compareVersions orders prerelease identifiers by ASCII', () => {
  assert.equal(compareVersions('1.0.0-Beta', '1.0.0-alpha'), -1);
  assert.equal(compareVersions('1.0.0-alpha', '1.0.0-Beta'), 1);
  assert.equal(compareVersions('1.0.0-RC.1', '1.0.0-rc.1'), -1);
  assert.equal(compareVersions('1.0.0-beta', '1.0.0-beta'), 0);
});

test('fetchLatestVersion checks the npm latest endpoint without caching', async () => {
  let request;
  const version = await fetchLatestVersion({
    timeoutMs: 50,
    fetchImpl: async (url, options) => {
      request = { url, options };
      return { ok: true, json: async () => ({ version: '4.1.0' }) };
    },
  });

  assert.equal(version, '4.1.0');
  assert.equal(
    request.url,
    'https://registry.npmjs.org/subconscious-cli/latest',
  );
  assert.equal(request.options.cache, 'no-store');
  assert.ok(request.options.signal instanceof AbortSignal);
});

test('renderUpdateNotice keeps the selectable options outside the box', () => {
  const notice = renderUpdateNotice('4.0.0', '4.1.0');
  assert.match(notice, /Subconscious CLI/);
  assert.match(notice, /Update available/);
  assert.match(notice, /▄██▄▄ ▄██▄ ▄▄██▄/);
  assert.match(notice, /4\.0\.0 {2}→ {2}4\.1\.0/);
  assert.doesNotMatch(notice, /Update\s+\|\n.*Skip/);

  const options = renderUpdateOptions(0, { installedVersion: '4.0.0' });
  assert.match(options, /›\s+Update now/);
  assert.match(options, /Runs `npm install -g subconscious-cli@latest`/);
  assert.match(options, /\s+Skip for now/);
  assert.match(options, /Continue this command with version 4\.0\.0/);
});

test('detectInstallTarget updates the npm prefix that contains the running CLI', () => {
  assert.deepEqual(
    detectInstallTarget(
      '/Users/me/.nvm/versions/node/v22/lib/node_modules/subconscious-cli/bin/update-check.js',
      'darwin',
    ),
    {
      command: 'npm',
      args: [
        'install',
        '-g',
        '--prefix',
        '/Users/me/.nvm/versions/node/v22',
        'subconscious-cli@latest',
      ],
      display:
        'npm install -g --prefix /Users/me/.nvm/versions/node/v22 subconscious-cli@latest',
      prefix: '/Users/me/.nvm/versions/node/v22',
    },
  );
});

test('arrow keys move and wrap the highlighted update option', () => {
  assert.equal(moveUpdateSelection(0, 'down'), 1);
  assert.equal(moveUpdateSelection(1, 'down'), 0);
  assert.equal(moveUpdateSelection(0, 'up'), 1);
  assert.equal(moveUpdateSelection(1, 'up'), 0);
  assert.equal(moveUpdateSelection(1, 'space'), 1);
});

test('showUpdateNotice prints on every newer-version check', async () => {
  const output = [];
  const options = {
    currentVersion: '4.0.0',
    latestVersion: '4.1.0',
    interactive: false,
    write: (text) => output.push(text),
  };

  await showUpdateNotice(options);
  await showUpdateNotice(options);

  assert.equal(output.length, 2);
  assert.match(output[0], /4\.0\.0 {2}→ {2}4\.1\.0/);
  assert.match(output[1], /4\.0\.0 {2}→ {2}4\.1\.0/);
});

test('showUpdateNotice installs after Update is selected', async () => {
  const output = [];
  let installs = 0;
  const result = await showUpdateNotice({
    currentVersion: '4.0.0',
    latestVersion: '4.1.0',
    interactive: true,
    select: async () => 'update',
    install: async () => {
      installs += 1;
      return true;
    },
    write: (text) => output.push(text),
  });

  assert.equal(installs, 1);
  assert.equal(result.action, 'updated');
  assert.match(output.join(''), /Update complete/);
  assert.match(output.join(''), /Re-run your subc command/);
});

test('showUpdateNotice continues without installing after Skip is selected', async () => {
  let installed = false;
  const result = await showUpdateNotice({
    currentVersion: '4.0.0',
    latestVersion: '4.1.0',
    interactive: true,
    select: async () => 'skip',
    install: async () => {
      installed = true;
      return true;
    },
    write: () => {},
  });

  assert.equal(installed, false);
  assert.equal(result.action, 'skip');
});

test('installLatest invokes npm without a shell', async () => {
  let invocation;
  const installed = await installLatest({
    spawnImpl: (command, args, options) => {
      invocation = { command, args, options };
      return {
        on(event, callback) {
          if (event === 'exit') callback(0);
        },
      };
    },
  });

  assert.equal(installed, true);
  assert.deepEqual(invocation, {
    command: 'npm',
    args: ['install', '-g', 'subconscious-cli@latest'],
    options: { stdio: 'inherit' },
  });
});

test('installLatest rejects npm success when the running package version did not change', async () => {
  const installed = await installLatest({
    expectedVersion: '4.1.0',
    readVersion: async () => '4.0.10',
    spawnImpl: () => ({
      on(event, callback) {
        if (event === 'exit') callback(0);
      },
    }),
  });
  assert.equal(installed, false);
});

test('showUpdateNotice stays silent when current, disabled, or offline', async () => {
  const output = [];
  const write = (text) => output.push(text);

  assert.equal(
    await showUpdateNotice({
      currentVersion: '4.1.0',
      latestVersion: '4.1.0',
      interactive: false,
      write,
    }),
    null,
  );
  assert.equal(
    await showUpdateNotice({
      currentVersion: '4.1.0',
      interactive: false,
      fetchImpl: async () => {
        throw new Error('offline');
      },
      write,
    }),
    null,
  );
  assert.equal(
    await showUpdateNotice({ disabled: true, interactive: false, write }),
    null,
  );
  assert.deepEqual(output, []);
});

const registryReply = (version) => async () => ({
  ok: true,
  json: async () => ({ version }),
});

test('withBackgroundUpdateCheck announces a newer version after the launch returns', async () => {
  const events = [];
  const result = await withBackgroundUpdateCheck(
    async () => {
      events.push('launch start');
      await new Promise((resolve) => setTimeout(resolve, 20));
      events.push('launch end');
      return 'agent result';
    },
    {
      disabled: false,
      currentVersion: '9.4.2',
      fetchImpl: registryReply('99.0.0'),
      write: (text) => events.push(text),
    },
  );

  assert.equal(result, 'agent result');
  assert.deepEqual(events.slice(0, 2), ['launch start', 'launch end']);
  assert.equal(events.length, 3);
  assert.match(events[2], /Update available/);
  assert.match(events[2], /99\.0\.0/);
});

test('withBackgroundUpdateCheck starts the launch without waiting on npm and abandons a pending request', async () => {
  let requestSignal;
  let launchStarted = false;
  const written = [];
  await withBackgroundUpdateCheck(
    async () => {
      launchStarted = true;
    },
    {
      disabled: false,
      currentVersion: '9.4.2',
      fetchImpl: (_url, options) => {
        requestSignal = options.signal;
        return new Promise(() => {});
      },
      write: (text) => written.push(text),
    },
  );

  assert.equal(launchStarted, true);
  assert.equal(requestSignal.aborted, true);
  assert.deepEqual(written, []);
});

test('withBackgroundUpdateCheck stays quiet when current, and makes no request when disabled', async () => {
  const written = [];
  await withBackgroundUpdateCheck(async () => {}, {
    disabled: false,
    currentVersion: '9.4.2',
    fetchImpl: registryReply('9.4.2'),
    write: (text) => written.push(text),
  });
  assert.deepEqual(written, []);

  let requests = 0;
  await withBackgroundUpdateCheck(async () => {}, {
    disabled: true,
    fetchImpl: async () => {
      requests += 1;
      return registryReply('99.0.0')();
    },
  });
  assert.equal(requests, 0);
});

test('an agent launch makes no update request when the update check is disabled', {
  skip: POSIX_ONLY,
}, async () => {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), 'subc-update-disabled-'),
  );
  const home = path.join(root, 'home');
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
  const sockets = [];
  const proxy = net.createServer((socket) => {
    sockets.push(socket);
    socket.on('error', () => {});
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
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
  env.PATH = `${bin}:/usr/bin:/bin`;
  env.TERM = 'xterm-256color';
  env.SUBC_DISABLE_UPDATE_CHECK = '1';
  env.SUBCONSCIOUS_API_KEY = 'sk-check';
  env.SUBCONSCIOUS_MODELS = 'subconscious/check-model';
  env.SUBCONSCIOUS_BASE_URL = 'http://127.0.0.1:9';
  env.LAUNCH_MARKER = marker;
  env.HTTPS_PROXY = `http://127.0.0.1:${proxy.address().port}`;
  env.NO_PROXY = '';
  const child = spawn(process.execPath, [CLI, 'opencode'], {
    env,
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  try {
    const deadline = Date.now() + 1300;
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
    assert.equal(launched, true, `opencode did not launch; stderr=${stderr}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(
      sockets.length,
      0,
      'agent launch connected to the update-check proxy while updates were disabled',
    );
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => proxy.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('an agent launch does not wait on the npm update check', {
  skip: POSIX_ONLY,
}, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'subc-update-launch-'));
  const home = path.join(root, 'home');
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
  const sockets = [];
  const proxy = net.createServer((socket) => {
    socket.on('error', () => {});
    sockets.push(socket);
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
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
  env.PATH = `${bin}:/usr/bin:/bin`;
  env.TERM = 'xterm-256color';
  env.SUBCONSCIOUS_API_KEY = 'sk-check';
  env.SUBCONSCIOUS_MODELS = 'subconscious/check-model';
  env.SUBCONSCIOUS_BASE_URL = 'http://127.0.0.1:9';
  env.LAUNCH_MARKER = marker;
  env.HTTPS_PROXY = `http://127.0.0.1:${proxy.address().port}`;
  env.NO_PROXY = '';
  const child = spawn(process.execPath, [CLI, 'opencode'], {
    env,
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  try {
    const deadline = Date.now() + 1300;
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
      `opencode did not launch while the update request was pending; stderr=${stderr}`,
    );
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => proxy.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});
