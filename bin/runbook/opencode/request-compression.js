// Compressed request bodies for OpenCode: upload each large request to the
// Subconscious gateway as zstd or gzip instead of identity JSON.
//
// Coding agents resend the whole conversation on every request, so bodies
// reach hundreds of KiB and can reach the 48 MiB gateway limit. Code-heavy
// bodies shrink to about a quarter of their size. subc's OpenCode plugin
// (plugin/server.ts) compresses a body after the image window and the size
// compaction check, and both of those keep using the uncompressed size: the
// gateway limit applies to the decompressed body.
//
// zstd is preferred when the runtime has it. Measured in OpenCode 2.2.5
// (Bun 1.4.4), default zstd matches default gzip on size and takes a third
// of the time: a 40 MiB code-heavy body becomes 10.8 MB in 122 ms with
// zstd and 11.0 MB in 371 ms with gzip. Default zstd frames use a window of
// at most 2 MiB, under the 8 MiB that RFC 9659 allows for HTTP.
//
// Rollout: a gateway without Content-Encoding support reads the compressed
// bytes as JSON and answers 400, and a gateway that does not accept the
// encoding answers 415. The plugin resends such a request uncompressed, so
// the turn still completes. When that uncompressed resend succeeds, the
// plugin stops compressing for the rest of the process. A request that also
// fails uncompressed was a genuine error and leaves compression on.
//
// Once the gateway has answered one compressed request with 2xx, it reads
// compressed bodies, so a later 400 is about the request itself, such as a
// context-length error. The plugin then resends only on 415, and OpenCode
// gets the 400 without a second upload of the whole body.

import { promisify } from 'node:util';
import zlib from 'node:zlib';

/**
 * Bodies at or under this size are sent as they are. 16 KiB is about the
 * TCP initial congestion window (10 segments of 1460 bytes), so a smaller
 * body already leaves in the first flight and compression saves no round
 * trip. It keeps OpenCode's small title requests (about 2 KiB) identity and
 * compresses every main-session request (34 KiB and more).
 */
export const COMPRESS_OVER_BYTES = 16 * 1024;
/** The OpenCode provider ID subc gives the Subconscious gateway. */
export const PROVIDER_ID = 'subconscious';
/** Responses to a compressed request that start the uncompressed resend. */
export const RESEND_STATUSES = new Set([400, 415]);
/**
 * How long the uncompressed resend waits for the gateway's response
 * headers. A streamed answer's body is not limited. OpenCode gives the
 * request no abort signal, so without this a stalled gateway would hang the
 * turn until the user cancels it.
 */
export const RESEND_TIMEOUT_MS = 5 * 60 * 1000;
const OFF = new Set([
  '0',
  'off',
  'false',
  'no',
  'none',
  'identity',
  'disable',
  'disabled',
]);
const COMPRESS = new Map([['gzip', promisify(zlib.gzip)]]);
const DECOMPRESS = new Map([['gzip', promisify(zlib.gunzip)]]);
if (availableEncodings().includes('zstd')) {
  COMPRESS.set('zstd', promisify(zlib.zstdCompress));
  DECOMPRESS.set('zstd', promisify(zlib.zstdDecompress));
}

/**
 * The encodings this runtime can produce, best first. Bun and Node.js
 * builds without zstd in node:zlib get gzip only.
 */
export function availableEncodings(lib = zlib) {
  return typeof lib.zstdCompress === 'function' &&
    typeof lib.zstdDecompress === 'function'
    ? ['zstd', 'gzip']
    : ['gzip'];
}

/**
 * The encoding for this process from SUBCONSCIOUS_COMPRESS_REQUESTS: null
 * when the flag turns compression off, the named encoding when the runtime
 * has it, otherwise the best available one.
 *
 * @param {string | undefined} flag
 * @param {string[]} available
 */
export function chooseEncoding(flag, available = availableEncodings()) {
  const value = String(flag ?? '')
    .trim()
    .toLowerCase();
  if (OFF.has(value)) return null;
  return available.includes(value) ? value : (available[0] ?? null);
}

/** Compress a request body. */
export async function compress(body, encoding) {
  const fn = COMPRESS.get(encoding);
  if (!fn) throw new Error(`cannot compress with ${encoding}`);
  return fn(Buffer.from(body));
}

/** Decompress a request body this module compressed. */
export async function decompress(bytes, encoding) {
  const fn = DECOMPRESS.get(encoding);
  if (!fn) throw new Error(`cannot decompress ${encoding}`);
  return fn(bytes);
}

/**
 * The compression state of one OpenCode process.
 *
 * @param {object} [options]
 * @param {string | undefined} [options.flag] SUBCONSCIOUS_COMPRESS_REQUESTS.
 * @param {string[]} [options.available] Encodings the runtime can produce.
 * @param {number} [options.threshold] Compress bodies larger than this.
 * @param {typeof fetch} [options.fetch] Sends the uncompressed resend.
 * @param {number} [options.resendTimeoutMs] Header wait for the resend.
 */
export function createRequestCompression({
  flag = process.env.SUBCONSCIOUS_COMPRESS_REQUESTS,
  available = availableEncodings(),
  threshold = COMPRESS_OVER_BYTES,
  fetch: send = globalThis.fetch,
  resendTimeoutMs = RESEND_TIMEOUT_MS,
} = {}) {
  let encoding = chooseEncoding(flag, available);
  // True once the gateway has answered a compressed request with 2xx.
  let accepted = false;
  return {
    /** The encoding new requests get, or null when compression is off. */
    get encoding() {
      return encoding;
    },

    /**
     * The compressed copy of one request, or null to send it unchanged.
     *
     * @param {object} input
     * @param {string | undefined} input.providerID The request's provider.
     * @param {Request} input.request The request as it will be sent.
     * @param {string} input.body The request's body, uncompressed.
     */
    async compressRequest({ providerID, request, body }) {
      const used = encoding;
      if (!used || providerID !== PROVIDER_ID) return null;
      if (Buffer.byteLength(body) <= threshold) return null;
      const headers = new Headers(request.headers);
      headers.set('content-encoding', used);
      headers.delete('content-length');
      return new Request(request, {
        body: await compress(body, used),
        headers,
      });
    },

    /**
     * For a compressed request the gateway refused with 400 or 415: send it
     * again uncompressed and return that response. After the gateway has
     * accepted a compressed request, only a 415 is resent. Returns null for
     * every other request and response. A successful resend turns
     * compression off for the rest of the process. Rejects when the resend
     * cannot be sent or gets no response headers in time; the caller then
     * keeps the original response.
     *
     * @param {object} input
     * @param {string | undefined} input.providerID The request's provider.
     * @param {Request} input.request The request as it was sent.
     * @param {Response} input.response The gateway's response to it.
     */
    async resendIdentity({ providerID, request, response }) {
      if (providerID !== PROVIDER_ID) return null;
      const used = request.headers.get('content-encoding');
      if (!used || !DECOMPRESS.has(used)) return null;
      if (response.ok) {
        accepted = true;
        return null;
      }
      if (!RESEND_STATUSES.has(response.status)) return null;
      if (accepted && response.status !== 415) return null;
      const body = await decompress(
        Buffer.from(await request.clone().arrayBuffer()),
        used,
      );
      const headers = new Headers(request.headers);
      headers.delete('content-encoding');
      headers.delete('content-length');
      const timeout = new AbortController();
      const timer = setTimeout(
        () =>
          timeout.abort(
            new Error(
              `the uncompressed resend got no response in ${resendTimeoutMs} ms`,
            ),
          ),
        resendTimeoutMs,
      );
      const signal = AbortSignal.any([request.signal, timeout.signal]);
      let resent;
      try {
        resent = await send(new Request(request, { body, headers, signal }));
      } finally {
        // The headers arrived: a streamed body may take as long as it needs.
        clearTimeout(timer);
      }
      if (resent.ok) encoding = null;
      return resent;
    },
  };
}
