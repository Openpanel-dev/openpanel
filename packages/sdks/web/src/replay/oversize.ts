/** A 16×16 grey "image removed" square, the same placeholder PostHog uses. */
export const PLACEHOLDER_IMAGE_DATA_URI =
  'data:image/svg+xml;base64,PHN2ZyB3aWR0aD0iMTYiIGhlaWdodD0iMTYiIHZpZXdCb3g9IjAgMCAxNiAxNiIgZmlsbD0ibm9uZSIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj4KPHJlY3Qgd2lkdGg9IjE2IiBoZWlnaHQ9IjE2IiBmaWxsPSJibGFjayIvPgo8cGF0aCBkPSJNOCAwSDE2TDAgMTZWOEw4IDBaIiBmaWxsPSIjMkQyRDJEIi8+CjxwYXRoIGQ9Ik0xNiA4VjE2SDhMMTYgOFoiIGZpbGw9IiMyRDJEMkQiLz4KPC9zdmc+Cg==';

// The rest of a `/track` body around the payload: type, chunk index, counts,
// both timestamps and the session id come to about 260 bytes.
const TRACK_BODY_ENVELOPE_BYTES = 1024;

// Small inline icons cost almost nothing and are what make a replay look right.
const MIN_DATA_URI_LENGTH_TO_SHRINK = 1024;

// Runs on JSON text, where a CSS `url("data:...")` reads `url(\"data:...\")`.
// The data part never consumes `"` or `\`, so every match stays inside one
// JSON string literal and the result still parses.
// The media type is optional (`data:;base64,...`, `data:,...`).
const DATA_URI_IN_JSON =
  /data:([\w.+-]+\/[\w.+-]+)?((?:;[\w.+-]+(?:=[\w.+-]*)?)*),[^"'()\\\s]*/gi;

/**
 * Inlined images and fonts are almost always what makes a full snapshot huge,
 * and base64 barely compresses, so replacing them is the one change that
 * reliably shrinks such an event.
 */
export function shrinkDataUris(json: string): string {
  return json.replace(
    DATA_URI_IN_JSON,
    (match: string, mime: string | undefined) => {
      if (match.length < MIN_DATA_URI_LENGTH_TO_SHRINK) {
        return match;
      }
      const isImage = mime?.toLowerCase().startsWith('image/') ?? false;
      return isImage ? PLACEHOLDER_IMAGE_DATA_URI : '';
    }
  );
}

/**
 * The bytes a chunk adds to the `/track` body, which is what ingest limits:
 * the payload travels as a JSON string inside that body, so every `"` and
 * `\` in it is escaped once more, and the envelope comes on top.
 */
export function trackBodyBytes(payloadJson: string): number {
  const escapedPayload = JSON.stringify(payloadJson);
  return (
    new TextEncoder().encode(escapedPayload).length + TRACK_BODY_ENVELOPE_BYTES
  );
}

/**
 * The payload to send for a chunk whose only event is over the chunk size
 * cap, or `null` when it cannot fit even with its data URIs replaced.
 * The chunk cap, not ingest's 2 MB schema maximum, is the real limit:
 * `/track` refuses any body over the Kafka message size (1 MiB by default).
 * Dropping such an event is the last resort: when it is the full snapshot,
 * the player has nothing to rebuild the page from.
 */
export function fitOversizedEventPayload(
  json: string,
  maxPayloadBytes: number
): string | null {
  const shrunk = shrinkDataUris(json);
  return trackBodyBytes(shrunk) <= maxPayloadBytes ? shrunk : null;
}
