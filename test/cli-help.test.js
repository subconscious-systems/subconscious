// The footer is the last thing `subc --help` shows. These tests pin that it
// reads friendly and points to the docs, without touching the sections above.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/cli.js', import.meta.url));

function runHelp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subc-footer-'));
  try {
    const env = { ...process.env, SUBC_CONFIG_DIR: dir, NO_COLOR: '1' };
    const result = spawnSync(process.execPath, [cli, '--help'], {
      env,
      encoding: 'utf8',
    });
    return `${result.stdout}${result.stderr}`;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('subc --help footer points to the docs', () => {
  assert.match(
    runHelp(),
    /or read the docs at https:\/\/docs\.subconscious\.dev\./,
  );
});

test('subc --help footer reads friendly and keeps the per-command hint', () => {
  const output = runHelp();
  assert.match(
    output,
    /Need a hand\? Run subc <command> help for command-specific usage,/,
  );
  // The old terse footer is gone.
  assert.doesNotMatch(
    output,
    /Use subc <command> help for command-specific usage\./,
  );
});
