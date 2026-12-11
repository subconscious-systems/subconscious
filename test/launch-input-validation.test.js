import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentById } from '../bin/agent-data.js';
import { takeFlags } from '../bin/agent-launch.js';

test('missing flag values cannot consume another option or a separator', () => {
  const agent = agentById('claude-code');
  for (const next of ['--gateway-url', '--continue', '--']) {
    assert.throws(
      () => takeFlags(agent, ['--api-key', next]),
      /--api-key requires a value/,
    );
  }
  assert.deepEqual(
    takeFlags(agent, ['--api-key=--literal', '--', '--continue']),
    { values: { CLAUDE_CODE_API_KEY: '--literal' }, rest: ['--continue'] },
  );
});
