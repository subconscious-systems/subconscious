// The Subconscious plugin for OpenCode 2.x, loaded from this directory by the
// launch config's `plugins` array. OpenCode 2.x requires this format: a
// default export with an id and a setup function, in a directory, not a
// single .ts file, and it dropped the v1 hooks the old image-window and
// compaction plugins used, so neither loaded at all on 2.x.
//
// What it does, on every request to a Subconscious model:
//
// 1. Keep the request at the newest screenshots. The shared window logic in
//    ../../image-window/window.js puts a text label before every image and
//    removes the oldest images before upload, at most one more per request.
//    That keeps Subconscious Cache reusing the rest of the conversation. The
//    gateway does not trim or label images, so this plugin is the only place
//    OpenCode's images are trimmed.
// 2. Compact the session when the request, as sent, is larger than the
//    threshold in ../size-compaction.js. OpenCode's token-based compaction
//    rarely fires on Subconscious, so request size is the signal. The size
//    is the uncompressed size, because the gateway limit applies to the
//    decompressed body.
// 3. Compress the request body with zstd or gzip when it is larger than the
//    threshold in ../request-compression.js. If the gateway refuses the
//    compressed request with 400 or 415, the http.response hook sends it
//    again uncompressed, so the turn still completes.
//
// What it deliberately does not do yet: report compactions to the gateway.
// The v1 plugin that did is no longer loadable, and the v2 event surface for
// a compaction-completion signal is not documented; porting it is follow-up
// work on SUBCON-767 once that surface is confirmed.

import { Plugin } from '@opencode/plugin';
import { windowImages } from '../../image-window/window.js';
import { createRequestCompression } from '../request-compression.js';
import { shouldCompact } from '../size-compaction.js';

// Sessions with a compaction requested and not yet finished, so one large
// step does not request a second compaction while the first one runs.
const compacting = new Set<string>();

export default Plugin.define({
  id: 'subconscious',
  async setup(ctx) {
    // Fail open: a broken compressor must never break a coding session.
    let compression: ReturnType<typeof createRequestCompression> | undefined;
    try {
      compression = createRequestCompression();
    } catch {
      compression = undefined;
    }

    await ctx.session.hook('http.request', async (event) => {
      let payload: { model?: string } | undefined;
      let sent: string;
      // A broken trim must never break a coding session: fail open.
      try {
        const body = await event.request.clone().text();
        payload = JSON.parse(body);
        const windowed = windowImages(payload);
        sent = windowed ? JSON.stringify(windowed) : body;
        if (windowed)
          event.request = new Request(event.request, { body: sent });
      } catch {
        // Send the request exactly as OpenCode built it.
        return;
      }
      // A failed compaction request must never break a coding session either.
      try {
        const request = {
          kind: event.kind,
          sessionID: event.sessionID,
          model: payload?.model,
          bytes: Buffer.byteLength(sent),
          compacting,
        };
        if (shouldCompact(request)) {
          const sessionID = event.sessionID;
          compacting.add(sessionID);
          // Not awaited: this request is still in flight. OpenCode runs the
          // compaction after the current step.
          Promise.resolve(ctx.session.compact({ sessionID }))
            .catch(() => {})
            .finally(() => compacting.delete(sessionID));
        }
      } catch {
        // Leave the session to OpenCode's own recovery from a 413.
      }
      // A failed compression sends the request uncompressed.
      try {
        const compressed = await compression?.compressRequest({
          providerID: event.model?.providerID,
          request: event.request,
          body: sent,
        });
        if (compressed) event.request = compressed;
      } catch {
        // Send the uncompressed request.
      }
    });

    await ctx.session.hook('http.response', async (event) => {
      // A failed resend keeps the gateway's response.
      try {
        const resent = await compression?.resendIdentity({
          providerID: event.model?.providerID,
          request: event.request,
          response: event.response,
        });
        if (!resent) return;
        const refused = event.response;
        event.response = resent;
        refused.body?.cancel().catch(() => {});
      } catch {
        // Keep the gateway's response.
      }
    });
  },
});
