// The image window: keep a request to Subconscious at the newest screenshots.
//
// Every coding agent resends its whole history, every screenshot included, on
// every turn, so a long screenshot session's upload grows without end. The
// Subconscious gateway refuses a request body over 48 MiB with HTTP 413
// request_too_large. It does not trim images and does not add text around
// them, so the client owns both. subc's Pi extension (index.ts) and OpenCode
// plugin apply this rule before the request leaves the machine:
//
//   put the text IMAGE_LABEL before every image; keep the newest images, up
//   to MAX_IMAGES and about SOFT_IMAGE_BYTES in total; remove every older
//   image and leave its label.
//
// The label is what keeps Subconscious Cache working. Because the label is
// before every image on every request, removing an image later removes only
// the image's own tokens, and nothing around it moves. The cache then reuses
// the rest of the conversation. The window labels every image from the first
// request that has one, not only once trimming starts. Otherwise the prompt
// would change for every image at the moment trimming starts.
//
// The cache reuses KV across one removed span per request, so each request
// removes at most one more image than the request before it. The window
// replays the history request by request, and each assistant message closes
// the request that produced it. A turn that adds several images therefore
// still removes one, and the window catches up over the next requests. Until
// it does, a request can keep more than MAX_IMAGES or SOFT_IMAGE_BYTES: both
// are soft limits. Only a request that would pass HARD_IMAGE_BYTES drops
// straight back under both soft limits, which costs that request its cache
// hit instead of failing it.

export const MAX_IMAGES = 30;
export const IMAGE_LABEL = 'image';
const MIB = 1024 * 1024;
/** Where trimming starts; room below the hard limit to catch up. */
export const DEFAULT_SOFT_IMAGE_MIB = 25;
/** Never forwarded above this. */
export const DEFAULT_HARD_IMAGE_MIB = 30;
export const SOFT_IMAGE_BYTES =
  positiveNumber(
    process.env.SUBCONSCIOUS_IMAGE_WINDOW_SOFT_MIB,
    DEFAULT_SOFT_IMAGE_MIB,
  ) * MIB;
export const HARD_IMAGE_BYTES =
  positiveNumber(
    process.env.SUBCONSCIOUS_IMAGE_WINDOW_HARD_MIB,
    DEFAULT_HARD_IMAGE_MIB,
  ) * MIB;
const SUBCONSCIOUS_MODEL = /^subconscious\//;

function positiveNumber(raw, fallback) {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function contentParts(message) {
  return Array.isArray(message?.content) ? message.content : [];
}

function isChatImage(part) {
  return part?.type === 'image_url';
}

function isLabel(part) {
  return part?.type === 'text' && part.text === IMAGE_LABEL;
}

function chatImageSize(part) {
  const url =
    typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
  return typeof url === 'string' ? url.length : 0;
}

/**
 * The size of every image in the messages, oldest first, and the image count
 * of each request in the history, oldest first and ending with this one. Each
 * assistant message closes the request that produced it.
 */
export function imageHistory(messages) {
  const sizes = [];
  const requests = [];
  for (const message of messages) {
    if (message?.role === 'assistant') requests.push(sizes.length);
    for (const part of contentParts(message))
      if (isChatImage(part)) sizes.push(chatImageSize(part));
  }
  requests.push(sizes.length);
  return { sizes, requests };
}

/**
 * How many of the oldest images this request removes, given its imageHistory.
 * Each request removes at most one image more than the request before it. A
 * request that would pass the hard limit instead drops straight back under
 * both soft limits. The answer depends only on the request, and the newest
 * image is always kept.
 */
export function imagesToDrop(
  { sizes, requests },
  maxImages = MAX_IMAGES,
  softBytes = SOFT_IMAGE_BYTES,
  hardBytes = HARD_IMAGE_BYTES,
) {
  const total = [0];
  for (const size of sizes) total.push(total.at(-1) + size);
  const kept = (from, to) => total[to] - total[from];
  let dropped = 0;
  // Fewest oldest images to drop for the rest to meet both soft limits.
  let needed = 0;
  for (const count of requests) {
    needed = Math.max(needed, count - maxImages);
    while (needed + 1 < count && kept(needed, count) > softBytes) needed += 1;
    if (dropped < needed) dropped += 1;
    if (kept(dropped, count) > hardBytes) dropped = needed;
  }
  return dropped;
}

/**
 * Returns a new OpenAI chat payload with the label before every image and the
 * oldest images removed, or undefined when there is nothing to change. A
 * removed image leaves only its label. An image that already follows the
 * label gets no second one.
 */
export function windowImages(
  payload,
  maxImages = MAX_IMAGES,
  softBytes = SOFT_IMAGE_BYTES,
  hardBytes = HARD_IMAGE_BYTES,
) {
  if (!SUBCONSCIOUS_MODEL.test(payload?.model ?? '')) return undefined;
  if (!Array.isArray(payload.messages)) return undefined;
  const history = imageHistory(payload.messages);
  if (history.sizes.length === 0) return undefined;
  let drop = imagesToDrop(history, maxImages, softBytes, hardBytes);
  let changed = false;
  const messages = payload.messages.map((message) => {
    const parts = contentParts(message);
    if (!parts.some(isChatImage)) return message;
    const content = [];
    parts.forEach((part, index) => {
      if (!isChatImage(part)) {
        content.push(part);
        return;
      }
      if (!isLabel(parts[index - 1])) {
        content.push({ type: 'text', text: IMAGE_LABEL });
        changed = true;
      }
      if (drop > 0) {
        drop -= 1;
        changed = true;
      } else {
        content.push(part);
      }
    });
    return { ...message, content };
  });
  return changed ? { ...payload, messages } : undefined;
}

/**
 * Wraps a fetch so every JSON request body goes through windowImages first.
 * Anything else, or a body that is not JSON, is sent unchanged: a problem here
 * must never break a coding session.
 */
export function windowFetch(fetchFn) {
  return async (input, init) => {
    if (typeof init?.body !== 'string') return fetchFn(input, init);
    let windowed;
    try {
      windowed = windowImages(JSON.parse(init.body));
    } catch {
      return fetchFn(input, init);
    }
    if (!windowed) return fetchFn(input, init);
    return fetchFn(input, { ...init, body: JSON.stringify(windowed) });
  };
}
