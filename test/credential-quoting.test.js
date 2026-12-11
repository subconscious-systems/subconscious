import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { runSync, setupCommand } from './helpers/agent-command.js';

// Credentials reach the runbooks from --api-key, a profile, or the
// environment, and the copilot runbook wrote them into a file that hook.sh
// sources. Interpolating the raw value between single quotes meant a key
// containing a quote produced a malformed file: the hook then sourced it, got
// nothing (or ran part of the value as a command), and silently stopped
// reporting. These tests install with a key containing quotes and assert it
// survives the round trip byte for byte.

const testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'subc-quote-test-'));

after(async () => {
  await fs.rm(testDir, { recursive: true, force: true });
});

/** A key containing a quote, which is what breaks single-quoted interpolation. */
function awkwardKey(marker) {
  return `sk-test'; touch ${marker}; echo '`;
}

function baseEnv(extra = {}) {
  return {
    ...process.env,
    NO_COLOR: '1',
    GATEWAY_URL: 'https://gateway.example',
    API_KEY: 'sk-unused',
    MODEL: 'subconscious/glm-5.3-marathon',
    SUBCONSCIOUS_MODELS: 'subconscious/glm-5.3-marathon',
    ...extra,
  };
}

const exists = (file) =>
  fs.access(file).then(
    () => true,
    () => false,
  );

/** What the file yields when a shell sources it, plus whether it ran anything. */
async function sourceAndRead(file, marker, extraEnv = {}) {
  const result = spawnSync(
    'bash',
    ['-c', 'source "$1"; printf %s "$SUBCONSCIOUS_API_KEY"', 'bash', file],
    { encoding: 'utf8', env: { ...process.env, ...extraEnv } },
  );
  return { value: result.stdout, ran: await exists(marker) };
}

async function createVsCodeUserDirectory(home) {
  const suffix =
    process.platform === 'darwin'
      ? ['Library', 'Application Support', 'Code', 'User']
      : ['.config', 'Code', 'User'];
  const directory = path.join(home, ...suffix);
  await fs.mkdir(directory, { recursive: true });
  return directory;
}

test('Copilot hook env file round-trips a key containing a quote', async () => {
  const home = path.join(testDir, 'copilot-home');
  await createVsCodeUserDirectory(home);
  const marker = path.join(testDir, 'copilot-executed');
  const key = awkwardKey(marker);
  const result = runSync(
    setupCommand(
      'copilot',
      ['install', '--api-key', key],
      baseEnv({ HOME: home }),
    ),
  );
  assert.equal(result.status, 0, result.stderr);

  const envFile = path.join(home, '.copilot', 'subconscious-hooks.env');
  assert.ok(await exists(envFile), 'copilot install wrote no env file');

  const { value, ran } = await sourceAndRead(envFile, marker);
  assert.equal(ran, false, 'the sourced env file executed part of the key');
  assert.equal(value, key, 'the env file did not round-trip the key');
  assert.equal(
    (await fs.stat(envFile)).mode & 0o777,
    0o600,
    'the env file is not mode 600',
  );
});

test('Copilot hook env file round-trips a quote key under pre-4.3 bash quoting', async () => {
  // macOS still ships bash 3.2, where a backslash in a pattern-substitution
  // replacement is literal. subc_shell_quote first relied on that backslash
  // handling, so on bash older than 4.3 every quote in the key became \'\'\'
  // and the hook env file failed to source — the same credential loss the
  // raw interpolation caused. BASH_COMPAT makes bash 4.4 and later apply the
  // pre-4.3 replacement rules; real 3.2 ignores the variable and has them
  // natively, so this install is covered on both platforms.
  const home = path.join(testDir, 'copilot-home-compat32');
  await createVsCodeUserDirectory(home);
  const marker = path.join(testDir, 'copilot-executed-compat32');
  const key = awkwardKey(marker);
  const result = runSync(
    setupCommand(
      'copilot',
      ['install', '--api-key', key],
      baseEnv({ HOME: home, BASH_COMPAT: '32' }),
    ),
  );
  assert.equal(result.status, 0, result.stderr);

  const envFile = path.join(home, '.copilot', 'subconscious-hooks.env');
  assert.ok(await exists(envFile), 'copilot install wrote no env file');

  const { value, ran } = await sourceAndRead(envFile, marker, {
    BASH_COMPAT: '32',
  });
  assert.equal(ran, false, 'the sourced env file executed part of the key');
  assert.equal(
    value,
    key,
    'the env file did not round-trip the key under pre-4.3 quoting',
  );
});

test('Pi models.json round-trips a key containing quotes and keeps other providers', async () => {
  const dir = path.join(testDir, 'pi-agent');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, 'models.json'),
    JSON.stringify({ providers: { mine: { apiKey: 'keep' } } }),
  );
  // A double quote breaks the old heredoc's JSON string; a backslash escapes
  // wrongly. Both must survive verbatim.
  const key = 'sk-te"st\\`; injected": "yes';
  const result = runSync(
    setupCommand(
      'pi',
      ['install', '--api-key', key],
      baseEnv({ PI_CODING_AGENT_DIR: dir }),
    ),
  );
  assert.equal(result.status, 0, result.stderr);

  const models = JSON.parse(
    await fs.readFile(path.join(dir, 'models.json'), 'utf8'),
  );
  assert.equal(models.providers.subconscious.apiKey, key);
  assert.equal(
    models.providers.subconscious.baseUrl,
    'https://gateway.example/v1',
  );
  assert.equal(models.providers.mine.apiKey, 'keep');
});

test('Pi install writes every catalog model for a key containing a quote', async () => {
  // One model makes MODEL_ENTRIES_JSON a bare object, which is valid on its
  // own; two or more make it a comma-joined list that needs its own brackets
  // on the way into --argjson.
  const dir = path.join(testDir, 'pi-multi');
  const catalog = [
    'subconscious/one',
    'subconscious/two',
    'subconscious/three',
  ];
  const key = "sk-plain'with quote";
  const result = runSync(
    setupCommand(
      'pi',
      ['install', '--api-key', key],
      baseEnv({
        PI_CODING_AGENT_DIR: dir,
        SUBCONSCIOUS_MODELS: catalog.join('\n'),
      }),
    ),
  );
  assert.equal(result.status, 0, result.stderr);
  const models = JSON.parse(
    await fs.readFile(path.join(dir, 'models.json'), 'utf8'),
  );
  assert.equal(models.providers.subconscious.apiKey, key);
  assert.deepEqual(
    models.providers.subconscious.models.map((m) => m.id),
    // modelIds() puts the launch MODEL first, then the catalog.
    ['subconscious/glm-5.3-marathon', ...catalog],
  );
});
