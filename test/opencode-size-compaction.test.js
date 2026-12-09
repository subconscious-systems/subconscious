import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import {
  COMPACT_AT_BYTES,
  DEFAULT_COMPACT_AT_MIB,
  shouldCompact,
} from '../bin/runbook/opencode/size-compaction.js';

const MIB = 1024 * 1024;
const LIMIT = 10;

function request(overrides = {}) {
  return {
    kind: 'primary',
    sessionID: 'ses_1',
    model: 'subconscious/glm-5.3',
    bytes: LIMIT + 1,
    compacting: new Set(),
    ...overrides,
  };
}

test('compacts a main-session request to Subconscious over the limit', () => {
  assert.equal(shouldCompact(request(), LIMIT), true);
});

test('does not compact at or under the limit', () => {
  assert.equal(shouldCompact(request({ bytes: LIMIT }), LIMIT), false);
  assert.equal(shouldCompact(request({ bytes: 0 }), LIMIT), false);
});

test('never counts the compaction request itself', () => {
  // The summary request carries the whole history. Counting it would start
  // the next compaction as soon as this one finished.
  assert.equal(shouldCompact(request({ kind: 'compaction' }), LIMIT), false);
  assert.equal(shouldCompact(request({ kind: 'title' }), LIMIT), false);
  assert.equal(shouldCompact(request({ kind: undefined }), LIMIT), false);
});

test('requests one compaction per session at a time', () => {
  const compacting = new Set(['ses_1']);
  assert.equal(shouldCompact(request({ compacting }), LIMIT), false);
  assert.equal(
    shouldCompact(request({ compacting, sessionID: 'ses_2' }), LIMIT),
    true,
  );
});

test('leaves other providers and requests without a session alone', () => {
  assert.equal(shouldCompact(request({ model: 'gpt-5' }), LIMIT), false);
  assert.equal(shouldCompact(request({ model: undefined }), LIMIT), false);
  assert.equal(shouldCompact(request({ sessionID: '' }), LIMIT), false);
  assert.equal(shouldCompact(request({ sessionID: undefined }), LIMIT), false);
});

test('defaults to 32 MiB', () => {
  assert.equal(DEFAULT_COMPACT_AT_MIB, 32);
  if (process.env.SUBCONSCIOUS_COMPACT_AT_MIB === undefined) {
    assert.equal(COMPACT_AT_BYTES, 32 * MIB);
  }
});

function limitWith(value) {
  const env = { ...process.env, SUBCONSCIOUS_COMPACT_AT_MIB: value };
  if (value === undefined) delete env.SUBCONSCIOUS_COMPACT_AT_MIB;
  const out = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "import { COMPACT_AT_BYTES } from './bin/runbook/opencode/size-compaction.js'; console.log(COMPACT_AT_BYTES);",
    ],
    { env, encoding: 'utf8' },
  );
  return Number(out.trim());
}

test('SUBCONSCIOUS_COMPACT_AT_MIB sets the limit, and a bad value keeps the default', () => {
  assert.equal(limitWith('8'), 8 * MIB);
  assert.equal(limitWith('0.5'), 0.5 * MIB);
  assert.equal(limitWith('0'), 32 * MIB);
  assert.equal(limitWith('-3'), 32 * MIB);
  assert.equal(limitWith('lots'), 32 * MIB);
  assert.equal(limitWith(undefined), 32 * MIB);
});
