import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

// Any local user can read a running process's argv from ps or
// /proc/<pid>/cmdline, so the hook must hand curl the API key and the request
// body — and hand jq the prompt — some other way. A fake curl and a jq
// wrapper, both first on PATH, record exactly what each tool was exec'd with.

const hook = new URL('../bin/runbook/copilot/hook.sh', import.meta.url)
  .pathname;
const testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'subc-copilot-argv-'));
const binDir = path.join(testDir, 'bin');
const apiKey = 'sk-test-argv-check';
const prompt = 'argv check prompt text';

// The real tools, found before the spies shadow them on PATH.
async function findOnPath(name) {
  for (const dir of process.env.PATH.split(path.delimiter)) {
    const file = path.join(dir, name);
    try {
      await fs.access(file, fsConstants.X_OK);
      return file;
    } catch {}
  }
  throw new Error(`${name} not found on PATH`);
}
const realJq = await findOnPath('jq');

await fs.mkdir(binDir);
// A curl stand-in: one line per argument. Header files (-H @file) are read
// so the test can confirm the key still reaches the request; the body
// arrives on stdin.
await fs.writeFile(
  path.join(binDir, 'curl'),
  `#!/bin/sh
for arg in "$@"; do
  printf '%s\\n' "$arg" >> "$CURL_ARGS"
  case "$arg" in
    @-) ;;
    @*) cat "\${arg#@}" >> "$CURL_HEADER_FILES" ;;
  esac
done
cat >> "$CURL_BODY"
`,
  { mode: 0o755 },
);
// A jq wrapper: one line per argument, then the real jq with the same argv.
await fs.writeFile(
  path.join(binDir, 'jq'),
  `#!/bin/sh
for arg in "$@"; do
  printf '%s\\n' "$arg" >> "$JQ_ARGS"
done
exec '${realJq}' "$@"
`,
  { mode: 0o755 },
);

after(async () => {
  await fs.rm(testDir, { recursive: true, force: true });
});

function fireHook(env, payload) {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', [hook], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(payload));
  });
}

// The hook's environment for one fire with the spies on PATH. `logs` names
// the files the spies write; the gateway points at a port nothing listens
// on, since the fake curl never connects.
function hookEnv(home, logs) {
  return {
    ...process.env,
    PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
    HOME: home,
    SUBCONSCIOUS_GATEWAY_URL: 'http://127.0.0.1:9',
    SUBCONSCIOUS_API_KEY: apiKey,
    SUBCONSCIOUS_HOOKS_ENV: path.join(home, 'missing.env'),
    CURL_ARGS: logs.args,
    CURL_HEADER_FILES: logs.headers,
    CURL_BODY: logs.body,
    JQ_ARGS: logs.jq,
  };
}

function inputFor(promptText) {
  return {
    hook_event_name: 'UserPromptSubmit',
    session_id: 'copilot-argv',
    prompt: promptText,
    cwd: '/workspace/subconscious',
  };
}

test('the Copilot hook keeps the API key and prompt out of the argv of every process it launches', async () => {
  const home = await fs.mkdtemp(path.join(testDir, 'spies-'));
  const logs = {
    args: path.join(home, 'curl-args.txt'),
    headers: path.join(home, 'curl-headers.txt'),
    body: path.join(home, 'curl-body.txt'),
    jq: path.join(home, 'jq-args.txt'),
  };
  const result = await fireHook(hookEnv(home, logs), inputFor(prompt));
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { continue: true });
  const curlArgs = await fs.readFile(logs.args, 'utf8');
  const jqArgs = await fs.readFile(logs.jq, 'utf8');
  for (const [tool, argv] of [
    ['curl', curlArgs],
    ['jq', jqArgs],
  ]) {
    for (const secret of [apiKey, prompt]) {
      assert.ok(
        !argv.includes(secret),
        `${secret} leaked into ${tool} argv:\n${argv}`,
      );
    }
  }
  assert.match(curlArgs, /\/v1\/agent-hooks$/m, 'the spies saw curl run');
  assert.match(jqArgs, /conversation_ensure/, 'the spies saw jq run');
  // The key still goes out, just not through argv.
  assert.equal(
    await fs.readFile(logs.headers, 'utf8'),
    `Authorization: Bearer ${apiKey}\n`,
  );
  assert.deepEqual(JSON.parse(await fs.readFile(logs.body, 'utf8')), {
    event: 'conversation_ensure',
    conversation_id: 'copilot-argv',
    prompt,
    workspace: 'subconscious',
    hook_event_name: 'UserPromptSubmit',
  });
});

test('the Copilot hook still reports the prompt to the gateway over real curl', async () => {
  const reports = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => {
      body += chunk;
    });
    request.on('end', () => {
      reports.push({ url: request.url, headers: request.headers, body });
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end('{}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const home = await fs.mkdtemp(path.join(testDir, 'report-'));
    // Real curl and real jq: no spies on PATH for this test.
    const env = {
      ...process.env,
      HOME: home,
      SUBCONSCIOUS_GATEWAY_URL: `http://127.0.0.1:${port}`,
      SUBCONSCIOUS_API_KEY: apiKey,
      SUBCONSCIOUS_HOOKS_ENV: path.join(home, 'missing.env'),
    };
    const reportedPrompt = 'line one\nline "two"';
    const result = await fireHook(env, inputFor(reportedPrompt));
    assert.equal(result.code, 0, result.stderr);
    assert.equal(reports.length, 1);
    assert.equal(reports[0].url, '/v1/agent-hooks');
    assert.equal(reports[0].headers.authorization, `Bearer ${apiKey}`);
    assert.equal(reports[0].headers['content-type'], 'application/json');
    assert.equal(reports[0].headers['x-subconscious-client'], 'copilot');
    assert.equal(JSON.parse(reports[0].body).prompt, reportedPrompt);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
