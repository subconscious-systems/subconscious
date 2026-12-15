import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { windowsSetup } from '../bin/windows/setup.js';

const cli = fileURLToPath(new URL('../bin/cli.js', import.meta.url));
const ownedModels = [
  'subconscious-cli/subconscious/test',
  'subconscious/subconscious/test',
];
const customModel = 'subconscious-cli-custom/test';
const ownedProviders = ['subconscious', 'subconscious-cli'];

async function fixture(model) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'subc-open-legacy-'));
  const directory = path.join(root, '.opencode');
  const file = path.join(directory, 'opencode.json');
  await fs.mkdir(directory);
  await fs.writeFile(
    file,
    JSON.stringify({
      provider: {
        subconscious: { name: 'Current gateway' },
        'subconscious-cli': { name: 'Legacy gateway' },
        'subconscious-cli-custom': { name: 'User namespace' },
        other: { name: 'Keep this' },
      },
      model,
      theme: 'keep-this',
    }),
  );
  return { root, file };
}

async function legacyOnlyFixture(model) {
  const { root, file } = await fixture(model);
  const document = JSON.parse(await fs.readFile(file, 'utf8'));
  delete document.provider.subconscious;
  await fs.writeFile(file, JSON.stringify(document));
  return { root, file };
}

function assertCleaned(document, model) {
  for (const id of ownedProviders)
    assert.equal(document.provider[id], undefined, id);
  assert.deepEqual(document.provider, {
    'subconscious-cli-custom': { name: 'User namespace' },
    other: { name: 'Keep this' },
  });
  assert.equal(document.model, model === customModel ? customModel : undefined);
  assert.equal(document.theme, 'keep-this');
}

test('Windows OpenCode status reports a legacy-only subconscious-cli integration', async () => {
  const { root } = await legacyOnlyFixture(
    'subconscious-cli/subconscious/test',
  );
  try {
    const messages = [];
    await windowsSetup(
      'opencode',
      'status',
      [],
      {},
      { home: root, log: (message) => messages.push(message) },
    );
    assert.ok(
      messages.some((message) => message.includes('legacy integration exists')),
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Windows OpenCode cleanup removes both owned providers and clears their model selections', async () => {
  for (const model of [...ownedModels, customModel]) {
    const { root, file } = await fixture(model);
    try {
      await windowsSetup(
        'opencode',
        'uninstall',
        [],
        {},
        { home: root, log: () => {} },
      );
      assertCleaned(JSON.parse(await fs.readFile(file, 'utf8')), model);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }
});

test('Unix OpenCode uninstall removes both owned providers and clears their model selections', {
  skip: process.platform === 'win32',
}, async () => {
  for (const model of [...ownedModels, customModel]) {
    const { root, file } = await fixture(model);
    try {
      const result = spawnSync(
        process.execPath,
        [cli, 'opencode', 'uninstall'],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            HOME: root,
            XDG_CONFIG_HOME: path.join(root, '.config'),
            SUBC_DISABLE_UPDATE_CHECK: '1',
          },
        },
      );
      assert.equal(result.status, 0, result.stderr);
      assertCleaned(JSON.parse(await fs.readFile(file, 'utf8')), model);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }
});
