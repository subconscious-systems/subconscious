import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentById } from '../bin/agent-data.js';
import { ensureMinimumVersion } from '../bin/agent-install.js';
import {
  claudeVersionNeedsUpgrade,
  MIN_CLAUDE_CODE_VERSION,
  parseClaudeVersion,
  readClaudeVersion,
} from '../bin/agents.js';
import { parseCodexVersion } from '../bin/codex-env-policy.js';

test('parseClaudeVersion reads the official Claude Code banner', () => {
  assert.equal(parseClaudeVersion('2.1.259 (Claude Code)\n'), '2.1.259');
  assert.equal(parseClaudeVersion('v2.1.242'), '2.1.242');
  assert.equal(
    parseClaudeVersion('@anthropic-ai/claude-code/2.1.180'),
    '2.1.180',
  );
  assert.equal(parseClaudeVersion('not a version'), null);
});

test('claudeVersionNeedsUpgrade treats the model-picker floor as inclusive', () => {
  assert.equal(
    claudeVersionNeedsUpgrade('2.1.241', MIN_CLAUDE_CODE_VERSION),
    true,
  );
  assert.equal(
    claudeVersionNeedsUpgrade('2.1.242', MIN_CLAUDE_CODE_VERSION),
    false,
  );
  assert.equal(
    claudeVersionNeedsUpgrade('2.1.259', MIN_CLAUDE_CODE_VERSION),
    false,
  );
  assert.equal(claudeVersionNeedsUpgrade(null, MIN_CLAUDE_CODE_VERSION), false);
});

test('readClaudeVersion uses the resolved binary and fails open', () => {
  const calls = [];
  const version = readClaudeVersion('claude', '/tmp/claude-bin', {
    execFileSync(bin, args, options) {
      calls.push({ bin, args, path: options.env.PATH });
      return '2.1.180 (Claude Code)\n';
    },
  });
  assert.equal(version, '2.1.180');
  assert.equal(calls[0].bin, 'claude');
  assert.deepEqual(calls[0].args, ['--version']);
  assert.match(calls[0].path, /^\/tmp\/claude-bin/);

  assert.equal(
    readClaudeVersion('claude', '/missing', {
      execFileSync() {
        throw new Error('not found');
      },
    }),
    null,
  );
});

test('ensureMinimumVersion returns the raw version text it read', async () => {
  // One probe feeds both the minimum-version warning and the codex runbook's
  // snapshot gate, so the raw text — not a parsed form — is what travels on:
  // a pre-release suffix decides how the gate sorts the version.
  const calls = [];
  const text = await ensureMinimumVersion(
    agentById('codex'),
    '/tmp/codex-bin',
    {
      mayPrompt: false,
      execFileSync(bin, args) {
        calls.push({ bin, args });
        return 'codex-cli 0.158.0-rc.2\n';
      },
    },
  );
  assert.equal(text, 'codex-cli 0.158.0-rc.2\n');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['--version']);
  assert.equal(parseCodexVersion(text), '0.158.0-rc.2');

  // An agent without a minimum version asks nothing and reports no text.
  const free = { install: {}, name: 'no-floor' };
  assert.equal(await ensureMinimumVersion(free, '/nowhere'), null);
});
