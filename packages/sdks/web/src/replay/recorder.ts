import type { eventWithTime } from 'rrweb';
import { record } from 'rrweb';
import { fitOversizedEventPayload } from './oversize';

export type ReplayRecorderConfig = {
  maskAllInputs?: boolean;
  maskAllText?: boolean;
  unmaskTextSelector?: string;
  blockSelector?: string;
  blockClass?: string;
  ignoreSelector?: string;
  flushIntervalMs?: number;
  maxEventsPerChunk?: number;
  maxPayloadBytes?: number;
};

export type ReplayChunkPayload = {
  chunk_index: number;
  events_count: number;
  is_full_snapshot: boolean;
  started_at: string;
  ended_at: string;
  payload: string;
};

let stopRecording: (() => void) | null = null;

// `/track` refuses a body over the Kafka message size (1 MiB by default), not
// ingest's 2 MB schema maximum. The payload travels inside that body as a JSON
// string, escaped once more: at most 26% larger on production chunks.
const TRACK_BODY_LIMIT_BYTES = 1_048_576;
const ESCAPING_HEADROOM_BYTES = 256 * 1024;
const DEFAULT_MAX_PAYLOAD_BYTES =
  TRACK_BODY_LIMIT_BYTES - ESCAPING_HEADROOM_BYTES;

// rrweb's EventType.FullSnapshot. A literal, so this module needs only
// `record` from rrweb at runtime.
const FULL_SNAPSHOT_EVENT_TYPE = 2;

function containsFullSnapshot(events: eventWithTime[]): boolean {
  return events.some((event) => event.type === FULL_SNAPSHOT_EVENT_TYPE);
}

export function startReplayRecorder(
  config: ReplayRecorderConfig,
  sendChunk: (payload: ReplayChunkPayload) => void
): void {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return;
  }

  // Stop any existing recorder before starting a new one to avoid leaks
  if (stopRecording) {
    stopRecording();
  }

  const maxEventsPerChunk = config.maxEventsPerChunk ?? 200;
  const flushIntervalMs = config.flushIntervalMs ?? 10_000;
  const maxPayloadBytes = config.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES;

  let buffer: eventWithTime[] = [];
  let chunkIndex = 0;
  let flushTimer: ReturnType<typeof setInterval> | null = null;

  function flush(isFullSnapshot: boolean): void {
    if (buffer.length === 0) {
      return;
    }

    let payloadJson = JSON.stringify(buffer);
    const payloadBytes = new TextEncoder().encode(payloadJson).length;

    if (payloadBytes > maxPayloadBytes) {
      if (buffer.length > 1) {
        const mid = Math.floor(buffer.length / 2);
        const firstHalf = buffer.slice(0, mid);
        const secondHalf = buffer.slice(mid);
        buffer = firstHalf;
        flush(isFullSnapshot && containsFullSnapshot(firstHalf));
        buffer = secondHalf;
        flush(isFullSnapshot && containsFullSnapshot(secondHalf));
        return;
      }
      const fitted = fitOversizedEventPayload(payloadJson, maxPayloadBytes);
      if (!fitted) {
        console.warn(
          '[ReplayRecorder] dropping an event too large to send even without its data URIs',
          { bytes: payloadBytes, type: buffer[0]?.type }
        );
        buffer = [];
        return;
      }
      payloadJson = fitted;
    }

    const startedAt = buffer[0]!.timestamp;
    const endedAt = buffer[buffer.length - 1]!.timestamp;

    try {
      sendChunk({
        chunk_index: chunkIndex,
        events_count: buffer.length,
        is_full_snapshot: isFullSnapshot,
        started_at: new Date(startedAt).toISOString(),
        ended_at: new Date(endedAt).toISOString(),
        payload: payloadJson,
      });
      chunkIndex += 1;
      buffer = [];
    } catch (err) {
      console.error('[ReplayRecorder] sendChunk failed', err);
      throw err;
    }
  }

  function flushIfNeeded(isCheckout: boolean): void {
    const isFullSnapshot = isCheckout || containsFullSnapshot(buffer);
    if (buffer.length >= maxEventsPerChunk) {
      flush(isFullSnapshot);
    } else if (isCheckout && buffer.length > 0) {
      flush(true);
    }
  }

  const maskAllText = config.maskAllText !== false;
  const unmaskTextSelector = config.unmaskTextSelector;

  const stopFn = record({
    emit(event: eventWithTime, isCheckout?: boolean) {
      buffer.push(event);
      flushIfNeeded(!!isCheckout);
    },
    checkoutEveryNms: flushIntervalMs,
    maskAllInputs: config.maskAllInputs ?? true,
    maskTextSelector: maskAllText ? '*' : '[data-openpanel-replay-mask]',
    maskTextFn:
      maskAllText && unmaskTextSelector
        ? (text, element) => {
            if (element?.closest(unmaskTextSelector)) {
              return text;
            }
            return text.replace(/\S/g, '*');
          }
        : undefined,
    blockSelector: config.blockSelector ?? '[data-openpanel-replay-block]',
    blockClass: config.blockClass,
    ignoreSelector: config.ignoreSelector,
  });

  flushTimer = setInterval(() => {
    if (buffer.length > 0) {
      const hasFullSnapshot = containsFullSnapshot(buffer);
      flush(hasFullSnapshot);
    }
  }, flushIntervalMs);

  function onVisibilityChange(): void {
    if (document.visibilityState === 'hidden' && buffer.length > 0) {
      const hasFullSnapshot = containsFullSnapshot(buffer);
      flush(hasFullSnapshot);
    }
  }

  function onPageHide(): void {
    if (buffer.length > 0) {
      const hasFullSnapshot = containsFullSnapshot(buffer);
      flush(hasFullSnapshot);
    }
  }

  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('pagehide', onPageHide);

  stopRecording = () => {
    // Flush any buffered events before tearing down (same logic as flushTimer)
    if (buffer.length > 0) {
      const hasFullSnapshot = containsFullSnapshot(buffer);
      flush(hasFullSnapshot);
    }
    if (flushTimer) {
      clearInterval(flushTimer);
      flushTimer = null;
    }
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('pagehide', onPageHide);
    stopFn?.();
    stopRecording = null;
  };
}

export function stopReplayRecorder(): void {
  if (stopRecording) {
    stopRecording();
  }
}
