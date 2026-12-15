import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { candidateBinDirs } from '../bin/agent-install.js';

// A fake npm that records every invocation and prints a prefix, so the test
// can count how often discovery actually started npm.
async function fakeNpmSetup() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'subc-bindirs-'));
  const home = path.join(dir, 'home');
  const bin = path.join(dir, 'bin');
  const log = path.join(dir, 'npm-calls');
  await fs.mkdir(home);
  await fs.mkdir(bin);
  await fs.writeFile(
    path.join(bin, 'npm'),
    [
      '#!/bin/sh',
      `printf 'npm %s\\n' "$*" >>${JSON.stringify(log)}`,
      `printf '%s' "${JSON.stringify(path.join(dir, 'npm-global'))}"`,
      'exit 0',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  return { dir, home, bin, log };
}

const withEnvironment = async ({ home, pathValue }, run) => {
  const previousHome = process.env.HOME;
  const previousPath = process.env.PATH;
  process.env.HOME = home;
  process.env.PATH = pathValue;
  try {
    return await run();
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  }
};

test('binary directory discovery spawns npm once per process', async () => {
  const { home, bin, log } = await fakeNpmSetup();
  const npmGlobalBin = path.join(path.dirname(home), 'npm-global', 'bin');

  await withEnvironment(
    { home, pathValue: `${bin}${path.delimiter}` },
    async () => {
      const first = candidateBinDirs();
      const again = candidateBinDirs();

      // Same answer, and npm started only once for the repeated call.
      assert.deepEqual(again, first);
      assert.ok(first.includes(npmGlobalBin), first.join(path.delimiter));
      const calls = await fs.readFile(log, 'utf8');
      assert.match(calls, /^npm prefix -g\n$/);

      // A different PATH is a different environment: npm runs again.
      process.env.PATH = `${bin}${path.delimiter}/usr/bin${path.delimiter}`;
      const changed = candidateBinDirs();
      assert.deepEqual(changed, first);
      assert.equal(
        (await fs.readFile(log, 'utf8')).split('\n').filter(Boolean).length,
        2,
      );
    },
  );
});
