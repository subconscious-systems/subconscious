import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  compareVersions,
  detectInstallTarget,
  fetchLatestVersion,
  installLatest,
  moveUpdateSelection,
  renderUpdateNotice,
  renderUpdateOptions,
  showUpdateNotice,
} from '../bin/update-check.js';

process.env.NO_COLOR = '1';

async function cacheFile() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'subc-update-cache-'));
  return path.join(dir, 'update-check.json');
}

async function writeCache(file, version, checkedAt) {
  await fs.writeFile(
    file,
    `${JSON.stringify({ version, checkedAt })}\n`,
    'utf-8',
  );
}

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
      updateCacheFile: await cacheFile(),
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

test('the update check cache', async () => {
  // The check runs before every launch and waits on the registry, so its
  // answer is cached for a day: a fresh cache answers without a request, a
  // stale one refetches and rewrites itself, and a failed fetch leaves the
  // previous answer alone so the next launch retries.
  //
  // The TTL arrived with the cache itself, so it is read through the module
  // namespace instead of a named import: on the revision before the cache
  // existed this file must still load, so the check below fails there on the
  // missing cache behavior rather than on a module-link error.
  const { UPDATE_CHECK_CACHE_TTL_MS } = await import('../bin/update-check.js');
  const file = await cacheFile();
  await writeCache(file, '99.0.0', Date.now());
  const output = [];
  const result = await showUpdateNotice({
    currentVersion: '4.0.0',
    interactive: false,
    fetchImpl: async () => {
      throw new Error('the cache must have answered without a request');
    },
    updateCacheFile: file,
    write: (text) => output.push(text),
  });
  assert.equal(result.latestVersion, '99.0.0');
  assert.match(output.join(''), /4\.0\.0 {2}→ {2}99\.0\.0/);

  // Stale: the request runs again and the cache is rewritten.
  await writeCache(
    file,
    '99.0.0',
    Date.now() - UPDATE_CHECK_CACHE_TTL_MS - 1000,
  );
  let fetches = 0;
  const refreshed = await showUpdateNotice({
    currentVersion: '4.2.0',
    interactive: false,
    fetchImpl: async () => {
      fetches += 1;
      return { ok: true, json: async () => ({ version: '4.3.0' }) };
    },
    updateCacheFile: file,
    write: () => {},
  });
  assert.equal(refreshed.latestVersion, '4.3.0');
  assert.equal(fetches, 1);
  const stored = JSON.parse(await fs.readFile(file, 'utf-8'));
  assert.equal(stored.version, '4.3.0');
  assert.ok(stored.checkedAt > Date.now() - 60_000);

  // The rewritten cache is fresh again: no second request.
  await showUpdateNotice({
    currentVersion: '4.2.0',
    interactive: false,
    fetchImpl: async () => {
      fetches += 1;
      return { ok: true, json: async () => ({ version: '4.4.0' }) };
    },
    updateCacheFile: file,
    write: () => {},
  });
  assert.equal(fetches, 1);

  // A failed fetch caches nothing: the next launch still tries the registry.
  const failing = await cacheFile();
  await fs.writeFile(failing, 'not json at all', 'utf-8');
  let failureFetches = 0;
  assert.equal(
    await showUpdateNotice({
      currentVersion: '4.1.0',
      interactive: false,
      fetchImpl: async () => {
        failureFetches += 1;
        throw new Error('offline');
      },
      updateCacheFile: failing,
      write: () => {},
    }),
    null,
  );
  assert.equal(await fs.readFile(failing, 'utf-8'), 'not json at all');
  await showUpdateNotice({
    currentVersion: '4.1.0',
    interactive: false,
    fetchImpl: async () => {
      failureFetches += 1;
      return { ok: true, json: async () => ({ version: '4.5.0' }) };
    },
    updateCacheFile: failing,
    write: () => {},
  });
  assert.equal(
    failureFetches,
    2,
    'a failed fetch must not be served as a cache hit',
  );
  const recovered = JSON.parse(await fs.readFile(failing, 'utf-8'));
  assert.equal(recovered.version, '4.5.0');
});

test('SUBC_DISABLE_UPDATE_CHECK bypasses the update cache entirely', async () => {
  // The opt-out must stay a full opt-out: no request, no notice, and no cache
  // read or write that could surface a newer version on a later launch.
  const file = await cacheFile();
  await writeCache(file, '99.0.0', Date.now());
  const before = await fs.readFile(file, 'utf-8');
  const output = [];

  const previous = process.env.SUBC_DISABLE_UPDATE_CHECK;
  process.env.SUBC_DISABLE_UPDATE_CHECK = '1';
  try {
    assert.equal(
      await showUpdateNotice({
        currentVersion: '4.0.0',
        interactive: false,
        fetchImpl: async () => {
          throw new Error('the disabled check must make no request');
        },
        updateCacheFile: file,
        write: (text) => output.push(text),
      }),
      null,
    );
  } finally {
    if (previous === undefined) delete process.env.SUBC_DISABLE_UPDATE_CHECK;
    else process.env.SUBC_DISABLE_UPDATE_CHECK = previous;
  }
  assert.deepEqual(output, []);
  assert.equal(await fs.readFile(file, 'utf-8'), before);
});
