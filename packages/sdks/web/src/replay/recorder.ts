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
  fullSnapshotIntervalMs?: number;
  maxEventsPerChunk?: number;
  maxPayloadBytes?: number;
};

// A full snapshot copies the whole page, so how often one is taken decides
// most of a recording's size; it must not follow the flush interval. Same
// interval as PostHog. rrweb only checks it when it records an event, so an
// idle page takes no extra snapshots.
const DEFAULT_FULL_SNAPSHOT_INTERVAL_MS = 5 * 60 * 1000;

export type ReplayChunkPayload = {
  chunk_index: number;
  events_count: number;
  is_full_snapshot: boolean;
  started_at: string;
  ended_at: string;
  payload: string;
};

// rrweb's maskAllInputs skips hidden inputs, which carry CSRF tokens and
// similar. They render nothing, so blocking them costs the replay nothing.
const HIDDEN_INPUT_SELECTOR = 'input[type="hidden" i]';
const DEFAULT_BLOCK_SELECTOR = '[data-openpanel-replay-block]';

let stopRecording: (() => void) | null = null;
let flushRecording: (() => void) | null = null;
// rrweb can return from record() before it records (while the document is
// still loading), and takeFullSnapshot() throws until it does.
let hasStartedRecording = false;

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
  const fullSnapshotIntervalMs =
    config.fullSnapshotIntervalMs ?? DEFAULT_FULL_SNAPSHOT_INTERVAL_MS;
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
      hasStartedRecording = true;
      buffer.push(event);
      flushIfNeeded(!!isCheckout);
    },
    checkoutEveryNms: fullSnapshotIntervalMs,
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
    blockSelector: `${config.blockSelector ?? DEFAULT_BLOCK_SELECTOR}, ${HIDDEN_INPUT_SELECTOR}`,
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

  flushRecording = () => {
    if (buffer.length > 0) {
      flush(containsFullSnapshot(buffer));
    }
  };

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
    flushRecording = null;
    hasStartedRecording = false;
  };
}

/**
 * Starts a new baseline for a new session: what is buffered goes out under
 * the old one first, then a full snapshot opens the recording for the next.
 * Without it the new session would only hold incremental events, which
 * cannot be replayed.
 */
export function checkpointReplayRecorder(changeSession: () => void): void {
  flushRecording?.();
  changeSession();
  // Before recording starts, rrweb's first snapshot opens the new session.
  if (flushRecording && hasStartedRecording) {
    record.takeFullSnapshot(true);
  }
}

export function stopReplayRecorder(): void {
  if (stopRecording) {
    stopRecording();
  }
}
