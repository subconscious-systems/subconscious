// Pi extension (Pi loads a folder's index.ts): label every image in a request
// to Subconscious and keep the request at the newest 30 images, so a long
// screenshot session's upload stops growing. The rule lives in window.js
// (plain JS so the CLI's tests can import it).

import { windowImages } from './window.js';

export default function (pi: {
  on: (
    event: 'before_provider_request',
    handler: (event: { payload: unknown }) => unknown,
  ) => void;
}) {
  pi.on('before_provider_request', (event) => {
    // A broken window must never break a coding session: fail open and send
    // the payload exactly as Pi built it.
    try {
      return windowImages(event.payload);
    } catch {
      return undefined;
    }
  });
}
