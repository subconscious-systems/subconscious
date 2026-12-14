import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import zlib from 'node:zlib';
import {
  availableEncodings,
  COMPRESS_OVER_BYTES,
  chooseEncoding,
  compress,
  createRequestCompression,
  decompress,
} from '../bin/runbook/opencode/request-compression.js';

const TARGET = 'http://127.0.0.1:1/v1/chat/completions';
const LIMIT = 100;
const HAS_ZSTD = availableEncodings().includes('zstd');
const BEST = HAS_ZSTD ? 'zstd' : 'gzip';

function body(bytes) {
  return JSON.stringify({
    model: 'subconscious/glm-5.3',
    messages: [],
    pad: 'x'.repeat(bytes),
  });
}

function request(text, headers = {}) {
  return new Request(TARGET, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer key',
      'x-subconscious-client': 'opencode',
      ...headers,
    },
    body: text,
  });
}

async function compressed(compression, text, providerID = 'subconscious') {
  return compression.compressRequest({
    providerID,
    request: request(text),
    body: text,
  });
}

/** A fetch stub that records each request and answers with `status`. */
function recorder(status) {
  const calls = [];
  const send = async (req) => {
    calls.push({
      encoding: req.headers.get('content-encoding'),
      authorization: req.headers.get('authorization'),
      client: req.headers.get('x-subconscious-client'),
      method: req.method,
      url: req.url,
      body: await req.text(),
    });
    return new Response('{}', { status });
  };
  return { calls, send };
}

test('compresses bodies over 16 KiB by default and leaves smaller ones', async () => {
  assert.equal(COMPRESS_OVER_BYTES, 16 * 1024);
  const compression = createRequestCompression({ flag: undefined });
  // OpenCode's title request is about 2 KiB; its first turn is 34 KiB.
  assert.equal(await compressed(compression, body(2 * 1024)), null);
  assert.equal(await compressed(compression, body(16 * 1024 - 64)), null);
  const big = await compressed(compression, body(34 * 1024));
  assert.equal(big.headers.get('content-encoding'), BEST);
});

test('compresses only bodies larger than the threshold', async () => {
  const compression = createRequestCompression({ threshold: LIMIT });
  const exact = 'y'.repeat(LIMIT);
  assert.equal(await compressed(compression, exact), null);
  assert.notEqual(await compressed(compression, `${exact}y`), null);
});

test('a compressed request keeps its target and headers, and decodes to the body', async () => {
  for (const encoding of availableEncodings()) {
    const compression = createRequestCompression({
      flag: encoding,
      threshold: LIMIT,
    });
    const text = body(50_000);
    const sent = await compressed(compression, text);
    assert.equal(sent.headers.get('content-encoding'), encoding);
    assert.equal(sent.headers.get('content-length'), null);
    assert.equal(sent.headers.get('content-type'), 'application/json');
    assert.equal(sent.headers.get('authorization'), 'Bearer key');
    assert.equal(sent.headers.get('x-subconscious-client'), 'opencode');
    assert.equal(sent.method, 'POST');
    assert.equal(sent.url, TARGET);
    const wire = Buffer.from(await sent.arrayBuffer());
    assert.ok(wire.length < Buffer.byteLength(text) / 10);
    assert.equal((await decompress(wire, encoding)).toString('utf8'), text);
  }
});

test('never compresses requests to other providers', async () => {
  const compression = createRequestCompression({ threshold: LIMIT });
  assert.equal(await compressed(compression, body(1000), 'openai'), null);
  const text = body(1000);
  assert.equal(
    await compression.compressRequest({
      providerID: undefined,
      request: request(text),
      body: text,
    }),
    null,
  );
});

test('the flag turns compression off, pins an encoding, or keeps the default', () => {
  const both = ['zstd', 'gzip'];
  for (const off of [
    '0',
    'off',
    'OFF',
    'false',
    'no',
    ' off ',
    'none',
    'identity',
    'disable',
    'disabled',
  ]) {
    assert.equal(chooseEncoding(off, both), null);
  }
  for (const on of [undefined, '', '1', 'on', 'true', 'auto', 'brotli']) {
    assert.equal(chooseEncoding(on, both), 'zstd');
  }
  assert.equal(chooseEncoding('gzip', both), 'gzip');
  assert.equal(chooseEncoding('zstd', both), 'zstd');
  // A runtime without zstd falls back to gzip, even when zstd is named.
  assert.equal(chooseEncoding('zstd', ['gzip']), 'gzip');
  assert.equal(chooseEncoding(undefined, ['gzip']), 'gzip');
});

test('the flag off sends every request unchanged', async () => {
  const compression = createRequestCompression({
    flag: 'off',
    threshold: LIMIT,
  });
  assert.equal(compression.encoding, null);
  assert.equal(await compressed(compression, body(50_000)), null);
});

test('prefers zstd when the runtime has it, and gzip otherwise', () => {
  const fn = () => {};
  assert.deepEqual(
    availableEncodings({ zstdCompress: fn, zstdDecompress: fn }),
    ['zstd', 'gzip'],
  );
  assert.deepEqual(availableEncodings({}), ['gzip']);
  assert.deepEqual(availableEncodings({ zstdCompress: fn }), ['gzip']);
  assert.equal(
    createRequestCompression({ flag: undefined, available: ['gzip'] }).encoding,
    'gzip',
  );
});

function encodingWith(value) {
  const env = { ...process.env, SUBCONSCIOUS_COMPRESS_REQUESTS: value };
  if (value === undefined) delete env.SUBCONSCIOUS_COMPRESS_REQUESTS;
  const out = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "import { createRequestCompression } from './bin/runbook/opencode/request-compression.js'; console.log(String(createRequestCompression().encoding));",
    ],
    { env, encoding: 'utf8' },
  );
  return out.trim();
}

test('SUBCONSCIOUS_COMPRESS_REQUESTS reaches the default state', () => {
  assert.equal(encodingWith(undefined), BEST);
  assert.equal(encodingWith('0'), 'null');
  assert.equal(encodingWith('off'), 'null');
  assert.equal(encodingWith('gzip'), 'gzip');
});

test('zstd frames stay inside the 8 MiB window RFC 9659 allows for HTTP', {
  skip: !HAS_ZSTD,
}, async () => {
  // A large, varied body: a single-segment frame would set the window to
  // the whole body size.
  const lines = [];
  for (let i = 0, size = 0; size < 12 * 1024 * 1024; i++) {
    const line = `${i} ${Math.sin(i).toString(36)} ${(i * 7919).toString(16)}`;
    lines.push(line);
    size += line.length + 1;
  }
  const frame = await compress(lines.join('\n'), 'zstd');
  assert.equal(frame.readUInt32LE(0), 0xfd2fb528);
  const descriptor = frame[4];
  assert.equal((descriptor >> 5) & 1, 0, 'not a single-segment frame');
  const exponent = frame[5] >> 3;
  const mantissa = frame[5] & 7;
  const base = 2 ** (10 + exponent);
  assert.ok(base + (base / 8) * mantissa <= 8 * 1024 * 1024);
});

test('a compressed request refused with 400 or 415 is resent uncompressed', async () => {
  for (const status of [400, 415]) {
    const { calls, send } = recorder(200);
    const compression = createRequestCompression({
      threshold: LIMIT,
      fetch: send,
    });
    const text = body(5000);
    const sent = await compressed(compression, text);
    const resent = await compression.resendIdentity({
      providerID: 'subconscious',
      request: sent,
      response: new Response('{"error":{}}', { status }),
    });
    assert.equal(resent.status, 200);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], {
      encoding: null,
      authorization: 'Bearer key',
      client: 'opencode',
      method: 'POST',
      url: TARGET,
      body: text,
    });
    // The uncompressed resend worked, so compression stops for the process.
    assert.equal(compression.encoding, null);
    assert.equal(await compressed(compression, text), null);
  }
});

test('a genuine 400 that also fails uncompressed leaves compression on', async () => {
  const { calls, send } = recorder(400);
  const compression = createRequestCompression({
    threshold: LIMIT,
    fetch: send,
  });
  const sent = await compressed(compression, body(5000));
  const resent = await compression.resendIdentity({
    providerID: 'subconscious',
    request: sent,
    response: new Response('{"error":{}}', { status: 400 }),
  });
  // OpenCode gets the uncompressed answer: the same error it would get
  // without the plugin.
  assert.equal(resent.status, 400);
  assert.equal(calls.length, 1);
  assert.equal(compression.encoding, BEST);
  assert.notEqual(await compressed(compression, body(5000)), null);
});

test('other responses and requests are never resent', async () => {
  const { calls, send } = recorder(200);
  const compression = createRequestCompression({
    threshold: LIMIT,
    fetch: send,
  });
  const sent = () => compressed(compression, body(5000));
  for (const status of [200, 401, 413, 429, 500]) {
    const resent = await compression.resendIdentity({
      providerID: 'subconscious',
      request: await sent(),
      response: new Response('{}', { status }),
    });
    assert.equal(resent, null);
  }
  // An identity request that gets 400 is a genuine error.
  assert.equal(
    await compression.resendIdentity({
      providerID: 'subconscious',
      request: request(body(5000)),
      response: new Response('{}', { status: 400 }),
    }),
    null,
  );
  assert.equal(
    await compression.resendIdentity({
      providerID: 'openai',
      request: await sent(),
      response: new Response('{}', { status: 415 }),
    }),
    null,
  );
  assert.equal(calls.length, 0);
  assert.equal(compression.encoding, BEST);
});

test('after the gateway accepts a compressed request, only a 415 is resent', async () => {
  const { calls, send } = recorder(200);
  const compression = createRequestCompression({
    threshold: LIMIT,
    fetch: send,
  });
  const text = body(5000);
  assert.equal(
    await compression.resendIdentity({
      providerID: 'subconscious',
      request: await compressed(compression, text),
      response: new Response('{}', { status: 200 }),
    }),
    null,
  );
  // A 400 now comes from the request itself, such as a context-length
  // error, so OpenCode gets it without a second upload.
  assert.equal(
    await compression.resendIdentity({
      providerID: 'subconscious',
      request: await compressed(compression, text),
      response: new Response('{"error":{}}', { status: 400 }),
    }),
    null,
  );
  assert.equal(calls.length, 0);
  // A 415 still means the gateway does not read this encoding.
  const resent = await compression.resendIdentity({
    providerID: 'subconscious',
    request: await compressed(compression, text),
    response: new Response('{"error":{}}', { status: 415 }),
  });
  assert.equal(resent.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].encoding, null);
});

test('a resend with no response in time rejects and leaves compression on', async () => {
  let aborted = false;
  const compression = createRequestCompression({
    threshold: LIMIT,
    resendTimeoutMs: 20,
    fetch: (req) =>
      new Promise((_, reject) => {
        req.signal.addEventListener('abort', () => {
          aborted = true;
          reject(req.signal.reason);
        });
      }),
  });
  await assert.rejects(
    compression.resendIdentity({
      providerID: 'subconscious',
      request: await compressed(compression, body(5000)),
      response: new Response('{}', { status: 400 }),
    }),
    /no response in 20 ms/,
  );
  assert.equal(aborted, true);
  assert.equal(compression.encoding, BEST);
});

test('a resend that cannot be sent rejects and leaves compression on', async () => {
  const compression = createRequestCompression({
    threshold: LIMIT,
    fetch: async () => {
      throw new TypeError('fetch failed');
    },
  });
  const sent = await compressed(compression, body(5000));
  await assert.rejects(
    compression.resendIdentity({
      providerID: 'subconscious',
      request: sent,
      response: new Response('{}', { status: 400 }),
    }),
    /fetch failed/,
  );
  assert.equal(compression.encoding, BEST);
});

test('compress and decompress refuse an unknown encoding', async () => {
  await assert.rejects(compress('{}', 'br'), /cannot compress with br/);
  await assert.rejects(decompress(Buffer.alloc(0), 'br'), /cannot decompress/);
  await assert.rejects(compress('{}', 'constructor'), /cannot compress/);
  // gzip from this module is ordinary gzip.
  const gz = await compress('{"a":1}', 'gzip');
  assert.equal(zlib.gunzipSync(gz).toString(), '{"a":1}');
});
