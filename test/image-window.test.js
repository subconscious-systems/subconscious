import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import util from 'node:util';
import {
  IMAGE_LABEL,
  imageHistory,
  imagesToDrop,
  MAX_IMAGES,
  windowFetch,
  windowImages,
} from '../bin/runbook/image-window/window.js';
import { runSync, setupCommand } from './helpers/agent-command.js';

const MODEL = 'subconscious/deepseek-v4.1-flash-marathon';
const LABEL = { type: 'text', text: IMAGE_LABEL };
const ATTACHED = { type: 'text', text: 'Attached image(s) from tool result:' };

/** Image n, with a data URL of `bytes` characters when that is longer. */
function image(n, bytes = 0) {
  const url = `data:image/png;base64,${n}-`;
  return { type: 'image_url', image_url: { url: url.padEnd(bytes, 'A') } };
}

// Pi's shape: tool text, then the turn's screenshots in a following user
// message. `perTurn` screenshots of `bytes` each, over `turns` turns.
function session(turns, perTurn = 1, bytes = 0, model = MODEL) {
  const messages = [{ role: 'user', content: 'take screenshots' }];
  for (let turn = 0; turn < turns; turn++) {
    messages.push({
      role: 'assistant',
      content: null,
      tool_calls: [{ id: `c${turn}`, type: 'function' }],
    });
    messages.push({ role: 'tool', tool_call_id: `c${turn}`, content: 'ok' });
    const images = Array.from({ length: perTurn }, (_, k) =>
      image(turn * perTurn + k, bytes),
    );
    messages.push({ role: 'user', content: [ATTACHED, ...images] });
  }
  return { model, messages };
}

function parts(body) {
  return body.messages.flatMap((message) =>
    Array.isArray(message.content) ? message.content : [],
  );
}

function urls(body) {
  return parts(body)
    .filter((part) => part.type === 'image_url')
    .map((part) => part.image_url.url);
}

function imageBytes(body) {
  return urls(body).reduce((sum, url) => sum + url.length, 0);
}

/**
 * The number of image parts that `later` removed from `earlier`. Fails unless
 * `later` starts with the messages of `earlier`, changed only by removing
 * image parts and leaving everything else, the labels included.
 */
function imagesRemoved(earlier, later) {
  let removed = 0;
  earlier.messages.forEach((message, index) => {
    const next = later.messages[index];
    if (!Array.isArray(message.content)) {
      assert.deepEqual(next, message);
      return;
    }
    assert.deepEqual({ ...next, content: [] }, { ...message, content: [] });
    let j = 0;
    for (const part of message.content) {
      if (
        j < next.content.length &&
        util.isDeepStrictEqual(part, next.content[j])
      )
        j += 1;
      else {
        assert.equal(part.type, 'image_url', `message ${index} changed`);
        removed += 1;
      }
    }
    assert.equal(j, next.content.length, `message ${index} gained parts`);
  });
  return removed;
}

test('a request without images is untouched', () => {
  assert.equal(windowImages(session(0)), undefined);
  assert.equal(
    windowImages({
      model: MODEL,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }),
    undefined,
  );
});

test('every image gets the label before it', () => {
  const body = {
    model: MODEL,
    messages: [
      {
        role: 'user',
        content: [{ type: 'text', text: 'compare' }, image(0), image(1)],
      },
    ],
  };
  const windowed = windowImages(body);
  assert.deepEqual(windowed.messages[0].content, [
    { type: 'text', text: 'compare' },
    LABEL,
    image(0),
    LABEL,
    image(1),
  ]);
  // Under both limits nothing is removed, but every image is labelled.
  const few = windowImages(session(3));
  assert.equal(urls(few).length, 3);
  assert.deepEqual(few.messages[3].content, [ATTACHED, LABEL, image(0)]);
  // The request the agent built is not modified.
  assert.deepEqual(body.messages[0].content.length, 3);
});

test('an image already after the label gets no second one', () => {
  const body = {
    model: MODEL,
    messages: [
      { role: 'user', content: [LABEL, image(0), ATTACHED, image(1)] },
    ],
  };
  assert.deepEqual(windowImages(body).messages[0].content, [
    LABEL,
    image(0),
    ATTACHED,
    LABEL,
    image(1),
  ]);
  // A request the window already labelled is left alone.
  const labelled = windowImages(session(3));
  assert.equal(windowImages(labelled), undefined);
});

test('past the cap the oldest images are removed and leave their label', () => {
  const before = session(MAX_IMAGES + 2);
  const after = windowImages(before);
  const kept = urls(after);
  assert.equal(kept.length, MAX_IMAGES);
  assert.equal(kept[0], image(2).image_url.url);
  // Each step stays; a removed image leaves only its label.
  assert.equal(after.messages.length, before.messages.length);
  assert.deepEqual(after.messages[3].content, [ATTACHED, LABEL]);
  assert.deepEqual(after.messages[9].content, [ATTACHED, LABEL, image(2)]);
  // The request the agent built is not modified.
  assert.equal(urls(before).length, MAX_IMAGES + 2);
});

test('each new turn removes exactly one more image', () => {
  const turn = windowImages(session(MAX_IMAGES + 1));
  const next = windowImages(session(MAX_IMAGES + 2));
  const expected = structuredClone(turn.messages);
  expected[6].content = [ATTACHED, LABEL];
  assert.deepEqual(next.messages.slice(0, -3), expected);
  assert.equal(imagesRemoved(turn, next), 1);
});

// Small limits so a test session crosses them in a few turns.
const SOFT = 10_000;
const HARD = 15_000;

test('a turn that adds 8 images still removes one image per request', () => {
  // 8 screenshots of 100 bytes a turn: past the soft limit the window falls
  // behind by design, one removal per request, until the hard limit.
  let previous;
  const steps = [];
  for (let turns = 1; turns <= 30; turns++) {
    const windowed = windowImages(
      session(turns, 8, 100),
      MAX_IMAGES,
      SOFT,
      HARD,
    );
    assert.ok(imageBytes(windowed) <= HARD, `turn ${turns}`);
    if (previous) {
      const removed = imagesRemoved(previous, windowed);
      steps.push(removed);
      // A request removes one image, or it is back within the soft limits:
      // it needed none, or it passed the hard limit and dropped back.
      if (removed !== 1) {
        assert.ok(imageBytes(windowed) <= SOFT, `turn ${turns}`);
        assert.ok(urls(windowed).length <= MAX_IMAGES, `turn ${turns}`);
      }
    }
    previous = windowed;
  }
  // The count limit is passed on turn 4; from then on each request removes
  // exactly one image, except the requests that reach the hard limit.
  assert.deepEqual(steps.slice(0, 3), [0, 0, 1]);
  const singles = steps.filter((removed) => removed === 1).length;
  const snaps = steps.filter((removed) => removed > 1).length;
  assert.ok(singles >= 15, `${steps}`);
  assert.ok(snaps >= 1, `${steps}`);
  assert.equal(steps.slice(2).filter((removed) => removed === 0).length, 0);
});

test('past the hard limit a request drops back under the soft limit', () => {
  // One turn of 40 screenshots jumps past the hard limit at once.
  const windowed = windowImages(session(1, 40, 1_000), MAX_IMAGES, SOFT, HARD);
  assert.equal(urls(windowed).length, 10);
  assert.ok(imageBytes(windowed) <= SOFT, `${imageBytes(windowed)}`);
  // Every removed image left its label.
  assert.equal(
    parts(windowed).filter((part) => part.text === IMAGE_LABEL).length,
    40,
  );
});

test('requests without new images keep catching up', () => {
  // 14 screenshots in one turn: over the soft limit, under the hard one.
  // Follow-up turns without screenshots remove one image each until the
  // total is back under the soft limit, at 10 screenshots.
  const removed = [0, 1, 2, 3, 4, 5].map((extra) => {
    const body = session(1, 14, 1_000);
    for (let k = 0; k < extra; k++) {
      body.messages.push({ role: 'assistant', content: `thinking ${k}` });
      body.messages.push({ role: 'user', content: 'go on' });
    }
    return 14 - urls(windowImages(body, MAX_IMAGES, SOFT, HARD)).length;
  });
  assert.deepEqual(removed, [1, 2, 3, 4, 4, 4]);
});

test('other providers are never touched', () => {
  assert.equal(windowImages(session(MAX_IMAGES + 5, 1, 0, 'gpt-5')), undefined);
});

test('a payload without messages is left alone', () => {
  assert.equal(windowImages({ model: MODEL }), undefined);
  assert.equal(windowImages(undefined), undefined);
  assert.equal(
    windowImages({ model: MODEL, messages: [null, 'text', 3] }),
    undefined,
  );
});

test('the history closes one request at each assistant message', () => {
  const body = session(2, 3);
  body.messages.push({ role: 'assistant', content: 'done' });
  assert.deepEqual(imageHistory(body.messages).requests, [0, 3, 6, 6]);
  assert.equal(imageHistory(body.messages).sizes.length, 6);
});

// imagesToDrop with one screenshot per request: request k carries the first k.
function oneImagePerRequest(sizes) {
  return { sizes, requests: sizes.map((_, k) => k + 1) };
}

// Removals per request, for requests that carry these many images each.
function removalsPerRequest(sizes, requests, soft, hard) {
  const drops = requests.map((_, r) =>
    imagesToDrop(
      {
        sizes: sizes.slice(0, requests[r]),
        requests: requests.slice(0, r + 1),
      },
      MAX_IMAGES,
      soft,
      hard,
    ),
  );
  return drops.slice(1).map((d, r) => d - drops[r]);
}

// The byte budget: large screenshots can pass the body limit before the count.
test('the window keeps the newest images within both limits', () => {
  const drop = (sizes, max, soft) =>
    imagesToDrop(oneImagePerRequest(sizes), max, soft);
  assert.equal(drop([1, 1, 1], 100, 10), 0);
  assert.equal(drop([1, 1, 1], 2, 10), 1);
  assert.equal(drop([4, 4, 4], 100, 10), 1);
  // The newest image is always kept, even alone over the budget.
  assert.equal(drop([5, 50], 100, 10), 1);
  assert.equal(drop([], 100, 10), 0);
});

test('a request that adds several images removes only one', () => {
  const sizes = Array.from({ length: 16 }, () => 1);
  // Request 2 adds 8 images and goes 6 over the soft limit; it removes 1.
  assert.equal(imagesToDrop({ sizes, requests: [8, 16] }, 100, 10, 100), 1);
  // The same 16 images in one request are one request: still one removal.
  assert.equal(imagesToDrop({ sizes, requests: [16] }, 100, 10, 100), 1);
  // Past the hard limit the request drops straight back under the soft one.
  assert.equal(imagesToDrop({ sizes, requests: [8, 16] }, 100, 10, 14), 6);
});

function seeded(seed) {
  return () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
}

test('never more than one screenshot is removed per request', () => {
  // Sizes vary 0.3 to 1.2 units, as real screenshots do; soft 50, hard 62.
  const random = seeded(7);
  const sizes = Array.from({ length: 300 }, () => 0.3 + 0.9 * random());
  const steps = removalsPerRequest(
    sizes,
    oneImagePerRequest(sizes).requests,
    50,
    62,
  );
  assert.equal(Math.max(...steps), 1);
  assert.equal(Math.min(...steps), 0);
});

test('with 1 to 8 screenshots a request, a request removes one or lands under the soft limit', () => {
  const random = seeded(11);
  const sizes = Array.from({ length: 600 }, () => 0.3 + 0.9 * random());
  const requests = [];
  for (let count = 0; count < sizes.length; ) {
    count = Math.min(sizes.length, count + 1 + Math.floor(random() * 8));
    requests.push(count);
  }
  const soft = 50;
  const steps = removalsPerRequest(sizes, requests, soft, 62);
  let snaps = 0;
  steps.forEach((step, r) => {
    if (step <= 1) return;
    snaps += 1;
    const count = requests[r + 1];
    const dropped = imagesToDrop(
      { sizes: sizes.slice(0, count), requests: requests.slice(0, r + 2) },
      MAX_IMAGES,
      soft,
      62,
    );
    const kept = sizes.slice(dropped, count).reduce((a, b) => a + b, 0);
    assert.ok(kept <= soft, `request ${r + 1} kept ${kept}`);
  });
  assert.ok(steps.filter((step) => step === 1).length > snaps);
});

test('a big screenshot goes over the soft limit, then catches up one per turn', () => {
  const sizes = [10, 10, 10, 10, 10, 15, 10, 10];
  const { requests } = oneImagePerRequest(sizes);
  assert.deepEqual(
    removalsPerRequest(sizes, requests, 50, 62),
    [0, 0, 0, 0, 1, 1, 1],
  );
  // Turn 6 keeps 55 units: over the soft limit, under the hard one.
  assert.equal(
    imagesToDrop(oneImagePerRequest(sizes.slice(0, 6)), MAX_IMAGES, 50, 62),
    1,
  );
});

test('reaching the hard limit drops straight back to the soft limit', () => {
  // Turn 6 would keep 70 units with one removal: over 62, so it drops to 50.
  const sizes = [10, 10, 10, 10, 10, 30];
  assert.equal(imagesToDrop(oneImagePerRequest(sizes), MAX_IMAGES, 50, 62), 3);
});

test('the count limit still removes exactly one per new screenshot', () => {
  const sizes = Array.from({ length: MAX_IMAGES + 50 }, () => 1);
  const history = oneImagePerRequest(sizes);
  assert.equal(imagesToDrop(history, MAX_IMAGES, 1e9, 1e9), 50);
  assert.deepEqual(
    new Set(
      removalsPerRequest(sizes, history.requests, 1e9, 1e9).slice(MAX_IMAGES),
    ),
    new Set([1]),
  );
});

test('big screenshots are trimmed by bytes before the count', () => {
  const kept = urls(windowImages(session(10, 1, 1_000), MAX_IMAGES, 3_500));
  assert.equal(kept.length, 3);
  assert.equal(kept[0], image(7, 1_000).image_url.url);
});

// OpenCode: the same rule, applied inside the fetch OpenCode sends with.
function recordingFetch() {
  const calls = [];
  const fetchFn = async (input, init) => {
    calls.push({ input, init });
    return new Response('{}');
  };
  return { calls, fetchFn };
}

test('the wrapped fetch labels and trims the body it sends', async () => {
  const { calls, fetchFn } = recordingFetch();
  const body = JSON.stringify(session(MAX_IMAGES + 3));
  await windowFetch(fetchFn)('https://gateway.example/v1/chat/completions', {
    method: 'POST',
    body,
  });
  assert.equal(calls.length, 1);
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(urls(sent).length, MAX_IMAGES);
  assert.equal(
    parts(sent).filter((part) => part.text === IMAGE_LABEL).length,
    MAX_IMAGES + 3,
  );
  assert.equal(calls[0].init.method, 'POST');
});

test('the wrapped fetch passes everything else through untouched', async () => {
  const { calls, fetchFn } = recordingFetch();
  const wrapped = windowFetch(fetchFn);
  const textOnly = JSON.stringify(session(0));
  const otherProvider = JSON.stringify(session(3, 1, 0, 'gpt-5'));
  const inits = [
    { body: textOnly },
    { body: otherProvider },
    { body: 'not json' },
    undefined,
  ];
  for (const init of inits)
    await wrapped('https://gateway.example/v1/models', init);
  assert.deepEqual(
    calls.map((call) => call.init),
    [
      { body: textOnly },
      { body: otherProvider },
      { body: 'not json' },
      undefined,
    ],
  );
});

const testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'subc-pi-window-'));
after(async () => {
  await fs.rm(testDir, { recursive: true, force: true });
});

test('subc installs the image window extension with Pi', async () => {
  const piDir = path.join(testDir, 'pi-agent');
  const env = { ...process.env, PI_CODING_AGENT_DIR: piDir };
  const installed = runSync(
    setupCommand(
      'pi',
      [
        'install',
        '--gateway-url',
        'https://gateway.example',
        '--api-key',
        'sk-test',
      ],
      env,
    ),
  );
  assert.equal(installed.status, 0, installed.stderr);
  const dir = path.join(piDir, 'extensions', 'subconscious-image-window');
  for (const file of ['index.ts', 'window.js'])
    await fs.access(path.join(dir, file));

  const removed = runSync(setupCommand('pi', ['uninstall'], env));
  assert.equal(removed.status, 0, removed.stderr);
  await assert.rejects(fs.access(dir));
});
