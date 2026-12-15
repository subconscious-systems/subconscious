import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import {
  buildHandoffPrompt,
  discoverSessions,
  handoffLaunchArgs,
  nativeResumeArgs,
  readSessionMessages,
} from '../bin/sessions.js';

let root;
let roots;

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'subc-sessions-test-'));
  roots = Object.fromEntries(
    ['claude', 'codex', 'pi'].map((harness) => [
      harness,
      path.join(root, harness),
    ]),
  );
  await Promise.all(
    Object.values(roots).map((directory) =>
      fs.mkdir(directory, { recursive: true }),
    ),
  );

  await fs.writeFile(
    path.join(roots.claude, 'claude-id.jsonl'),
    [
      {
        type: 'ai-title',
        aiTitle: 'Repair the parser',
        sessionId: 'claude-id',
      },
      {
        type: 'user',
        cwd: '/work/parser',
        sessionId: 'claude-id',
        message: { role: 'user', content: 'Fix parser edge cases' },
      },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          model: 'subconscious/test',
          content: [
            { type: 'text', text: 'I added the failing test.' },
            { type: 'tool_use', input: { secret: true } },
          ],
        },
      },
    ]
      .map(JSON.stringify)
      .join('\n'),
  );
  await fs.writeFile(
    path.join(roots.codex, 'rollout-codex-id.jsonl'),
    [
      { type: 'session_meta', payload: { id: 'codex-id', cwd: '/work/codex' } },
      { type: 'turn_context', payload: { model: 'subconscious/codex' } },
      {
        type: 'response_item',
        payload: {
          role: 'user',
          content: [{ type: 'input_text', text: 'Review the patch' }],
        },
      },
      {
        type: 'response_item',
        payload: {
          role: 'assistant',
          content: [{ type: 'output_text', text: 'The patch is clean.' }],
        },
      },
    ]
      .map(JSON.stringify)
      .join('\n'),
  );
  await fs.writeFile(
    path.join(roots.pi, 'pi-id.jsonl'),
    [
      { type: 'session', id: 'pi-id', cwd: '/work/pi' },
      { type: 'message', message: { role: 'user', content: 'Build the UI' } },
      {
        type: 'message',
        message: {
          role: 'assistant',
          model: 'subconscious/pi',
          content: [{ type: 'text', text: 'UI built.' }],
        },
      },
    ]
      .map(JSON.stringify)
      .join('\n'),
  );
});

after(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function fakeOpenCode(command, args) {
  assert.equal(command, 'opencode');
  const query = args.at(-1);
  if (query.includes('from session where')) {
    return {
      status: 0,
      stdout: JSON.stringify([
        {
          id: 'open-id',
          title: 'OpenCode migration',
          directory: '/work/open',
          time_created: 100,
          time_updated: 200,
          model: JSON.stringify({ id: 'subconscious/open' }),
        },
      ]),
    };
  }
  return {
    status: 0,
    stdout: JSON.stringify([
      { role: 'user', text: 'Migrate the endpoint' },
      { role: 'assistant', text: 'Endpoint migrated.' },
    ]),
  };
}

test('discovers supported native sessions with stable harness keys', async () => {
  const sessions = await discoverSessions({
    roots,
    execute: fakeOpenCode,
    max: 20,
  });
  assert.deepEqual(
    new Set(sessions.map((session) => session.key)),
    new Set([
      'claude:claude-id',
      'codex:codex-id',
      'opencode:open-id',
      'pi:pi-id',
    ]),
  );
  const claude = sessions.find((session) => session.harness === 'claude');
  assert.equal(claude.title, 'Repair the parser');
  assert.equal(claude.cwd, '/work/parser');
  assert.equal(claude.model, 'subconscious/test');
});

test('builds a bounded text-only handoff without tools or hidden reasoning', async () => {
  const sessions = await discoverSessions({
    roots,
    execute: fakeOpenCode,
    max: 20,
  });
  const claude = sessions.find((session) => session.harness === 'claude');
  const messages = await readSessionMessages(claude);
  const prompt = buildHandoffPrompt(claude, messages);
  assert.match(prompt, /originally run in Claude Code/);
  assert.match(prompt, /Fix parser edge cases/);
  assert.match(prompt, /I added the failing test/);
  assert.doesNotMatch(prompt, /secret|tool_use|reasoning/);
  assert.ok(prompt.length <= 25_500);

  const openCode = sessions.find((session) => session.harness === 'opencode');
  const openMessages = await readSessionMessages(openCode, {
    execute: fakeOpenCode,
  });
  assert.deepEqual(openMessages, [
    { role: 'user', text: 'Migrate the endpoint' },
    { role: 'assistant', text: 'Endpoint migrated.' },
  ]);
});

test('maps native resumes and portable launches to each harness CLI', () => {
  assert.deepEqual(nativeResumeArgs({ harness: 'claude', id: 'abc' }), [
    '--resume',
    'abc',
  ]);
  assert.deepEqual(nativeResumeArgs({ harness: 'codex', id: 'abc' }), [
    'resume',
    'abc',
  ]);
  assert.deepEqual(nativeResumeArgs({ harness: 'opencode', id: 'abc' }), [
    '--session',
    'abc',
  ]);
  assert.deepEqual(
    nativeResumeArgs({ harness: 'pi', id: 'abc', sourcePath: '/tmp/pi.jsonl' }),
    ['--session', '/tmp/pi.jsonl'],
  );
  assert.deepEqual(handoffLaunchArgs('codex', 'context'), ['context']);
  assert.deepEqual(handoffLaunchArgs('opencode', 'context'), [
    '--prompt',
    'context',
  ]);
});

test('empty or unusable indexes fall back to valid session transcripts', async () => {
  for (const content of ['', 'null\n[]\n', '{"unrecognized":true}\n']) {
    const indexes = {
      claude: path.join(roots.claude, '.history-index.jsonl'),
      codex: path.join(roots.codex, '.session-index.jsonl'),
    };
    await fs.writeFile(indexes.claude, content);
    await fs.writeFile(indexes.codex, content);
    const newest = new Date(Date.now() + 60000);
    await fs.utimes(indexes.codex, newest, newest);
    const sessions = await discoverSessions({
      roots,
      indexes,
      execute: () => ({ status: 1 }),
      max: 20,
    });
    assert.ok(
      sessions.some((session) => session.key === 'claude:claude-id'),
      `Claude index: ${content}`,
    );
    assert.ok(
      sessions.some((session) => session.key === 'codex:codex-id'),
      `Codex index: ${content}`,
    );
    const limited = await discoverSessions({
      roots: {
        ...roots,
        codex: path.join(root, 'missing-codex'),
        pi: path.join(root, 'missing-pi'),
      },
      indexes: {
        claude: indexes.claude,
        codex: path.join(root, 'missing-index'),
      },
      execute: () => ({ status: 1 }),
      max: 1,
    });
    assert.deepEqual(
      limited.map((session) => session.key),
      ['claude:claude-id'],
    );
    const limitedCodex = await discoverSessions({
      roots: {
        ...roots,
        claude: path.join(root, 'missing-claude'),
        pi: path.join(root, 'missing-pi'),
      },
      indexes: {
        claude: path.join(root, 'missing-index'),
        codex: indexes.codex,
      },
      execute: () => ({ status: 1 }),
      max: 1,
    });
    assert.deepEqual(
      limitedCodex.map((session) => session.key),
      ['codex:codex-id'],
    );
  }
});

test('fallback discovery excludes the history index files themselves', async () => {
  const indexes = {
    claude: path.join(roots.claude, '.history-index.jsonl'),
    codex: path.join(roots.codex, '.session-index.jsonl'),
  };
  // Records that parse but name no session id: the claude index file itself
  // would otherwise surface as a bogus session named after the file.
  await fs.writeFile(indexes.claude, '{"unrecognized":true}\n');
  await fs.writeFile(indexes.codex, '{"unrecognized":true}\n');
  const sessions = await discoverSessions({
    roots,
    indexes,
    execute: () => ({ status: 1 }),
    max: 20,
  });
  assert.ok(sessions.some((session) => session.key === 'claude:claude-id'));
  assert.ok(sessions.some((session) => session.key === 'codex:codex-id'));
  assert.ok(
    sessions.every(
      (session) => !Object.values(indexes).includes(session.sourcePath),
    ),
  );
});

test('session discovery ignores non-object JSONL records in history indexes', async () => {
  const indexes = {
    claude: path.join(root, 'claude-history.jsonl'),
    codex: path.join(root, 'codex-index.jsonl'),
  };
  const junk = [null, false, 123, 'unexpected record', []];
  await fs.writeFile(
    indexes.claude,
    [
      ...junk,
      { sessionId: 'claude-id', display: 'Indexed Claude', timestamp: 1 },
    ]
      .map(JSON.stringify)
      .join('\n'),
  );
  await fs.writeFile(
    indexes.codex,
    [
      ...junk,
      {
        id: 'codex-id',
        thread_name: 'Indexed Codex',
        updated_at: '2026-01-01',
      },
    ]
      .map(JSON.stringify)
      .join('\n'),
  );
  const sessions = await discoverSessions({
    roots,
    indexes,
    execute: () => ({ status: 1 }),
  });
  assert.equal(
    sessions.find((session) => session.key === 'claude:claude-id')?.title,
    'Indexed Claude',
  );
  assert.equal(
    sessions.find((session) => session.key === 'codex:codex-id')?.title,
    'Indexed Codex',
  );
});

test('transcript readers ignore non-object JSONL records without losing messages', async () => {
  const records = [
    null,
    false,
    123,
    'unexpected record',
    [],
    { type: 'user', content: 'Keep this message' },
  ];
  for (const harness of ['claude', 'codex', 'pi']) {
    const sourcePath = path.join(root, `mixed-${harness}.jsonl`);
    const message =
      harness === 'codex'
        ? {
            type: 'event_msg',
            payload: { type: 'user_message', message: 'Keep this message' },
          }
        : harness === 'pi'
          ? {
              type: 'message',
              message: { role: 'user', content: 'Keep this message' },
            }
          : records.at(-1);
    await fs.writeFile(
      sourcePath,
      [...records.slice(0, -1), message].map(JSON.stringify).join('\n'),
    );
    assert.deepEqual(await readSessionMessages({ harness, sourcePath }), [
      { role: 'user', text: 'Keep this message' },
    ]);
  }
});

test('a stuck opencode cannot block session discovery or the event loop', {
  skip: process.platform === 'win32',
}, async () => {
  const binDir = await fs.mkdtemp(path.join(os.tmpdir(), 'subc-opencode-'));
  const fake = path.join(binDir, 'opencode');
  await fs.writeFile(fake, "#!/bin/sh\ntrap '' TERM\nexec sleep 20\n", {
    mode: 0o755,
  });
  const originalPath = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${originalPath}`;
  const events = [];
  const timer = setTimeout(() => events.push('timer'), 50);
  const started = Date.now();
  try {
    const sessions = await discoverSessions({
      roots,
      commandTimeoutMs: 300,
    });
    events.push('discovered');
    assert.ok(
      Date.now() - started < 3000,
      `discovery took ${Date.now() - started}ms`,
    );
    assert.deepEqual(events, ['timer', 'discovered']);
    assert.equal(
      sessions.some((session) => session.harness === 'opencode'),
      false,
    );
  } finally {
    clearTimeout(timer);
    process.env.PATH = originalPath;
    await fs.rm(binDir, { recursive: true, force: true });
  }
});

async function homeWithClaudeSession(configName, sessionId) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'subc-sessions-home-'));
  const project = path.join(home, configName, 'projects', '-work-app');
  await fs.mkdir(project, { recursive: true });
  await fs.writeFile(path.join(home, configName, 'settings.json'), '{}');
  await fs.writeFile(
    path.join(project, `${sessionId}.jsonl`),
    JSON.stringify({
      type: 'user',
      cwd: '/work/app',
      sessionId,
      message: { role: 'user', content: 'Ship it' },
    }),
  );
  return home;
}

test('Claude sessions come from the folder plain claude uses', async (t) => {
  const home = await homeWithClaudeSession('.claude-personal', 'personal-id');
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const noOpenCode = () => ({ status: 1, stdout: '' });
  const keys = async (env) =>
    (await discoverSessions({ home, env, execute: noOpenCode, max: 20 })).map(
      (session) => session.key,
    );

  const personal = path.join(home, '.claude-personal');
  assert.deepEqual(await keys({ CLAUDE_CONFIG_DIR: personal }), [
    'claude:personal-id',
  ]);
  // subc no longer swaps CLAUDE_CONFIG_DIR, so the 6.3-era source override is
  // ignored: sessions come from wherever plain claude keeps them.
  assert.deepEqual(
    await keys({ SUBC_CLAUDE_CONFIG_SOURCE: personal }),
    [],
    'the retired 6.3 source override is ignored',
  );
  assert.deepEqual(await keys({}), [], 'no CLAUDE_CONFIG_DIR reads ~/.claude');
});
