// Size-based compaction for OpenCode: compact a session before its requests
// reach the Subconscious request size limit.
//
// Subconscious compresses context on the server, so the token counts OpenCode
// sees stay low and its own auto compaction rarely fires. subc also sets the
// OpenCode context limit far above any real session. A long session therefore
// grows by bytes, not tokens, until the gateway refuses it with HTTP 413
// request_too_large. OpenCode recovers from that 413 by compacting, but each
// recovery costs one or two refused uploads at the limit.
//
// subc's OpenCode plugin (plugin/server.ts) measures each request after the
// image window and asks OpenCode to compact the session when the request is
// larger than COMPACT_AT_BYTES. OpenCode runs the compaction after the current
// step. Only main-session requests count: the compaction request itself
// carries the whole history, so counting it would start another compaction,
// forever.

const MIB = 1024 * 1024;
/** Default threshold, in MiB, for SUBCONSCIOUS_COMPACT_AT_MIB. */
export const DEFAULT_COMPACT_AT_MIB = 32;
export const COMPACT_AT_BYTES =
  positiveNumber(
    process.env.SUBCONSCIOUS_COMPACT_AT_MIB,
    DEFAULT_COMPACT_AT_MIB,
  ) * MIB;
/** The request kind OpenCode gives the main session's model requests. */
export const PRIMARY_KIND = 'primary';
const SUBCONSCIOUS_MODEL = /^subconscious\//;

function positiveNumber(raw, fallback) {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * Whether one request should start a compaction of its session.
 *
 * @param {object} request
 * @param {string | undefined} request.kind OpenCode's request kind.
 * @param {string | undefined} request.sessionID
 * @param {string | undefined} request.model The model in the request body.
 * @param {number} request.bytes The request body size as sent.
 * @param {Set<string>} request.compacting Sessions with a compaction already
 *   requested and not yet finished.
 * @param {number} [limit] Compact when the body is larger than this.
 */
export function shouldCompact(
  { kind, sessionID, model, bytes, compacting },
  limit = COMPACT_AT_BYTES,
) {
  return (
    kind === PRIMARY_KIND &&
    typeof sessionID === 'string' &&
    sessionID !== '' &&
    SUBCONSCIOUS_MODEL.test(model ?? '') &&
    !compacting.has(sessionID) &&
    bytes > limit
  );
}
