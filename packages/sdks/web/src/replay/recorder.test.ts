import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from 'bun:test';
import { JSDOM } from 'jsdom';
import type { eventWithTime } from 'rrweb';

type Emit = (event: eventWithTime, isCheckout?: boolean) => void;

let emit: Emit = () => undefined;

mock.module('rrweb', () => ({
  record: (options: { emit: Emit }) => {
    emit = options.emit;
    return () => undefined;
  },
}));

const { startReplayRecorder, stopReplayRecorder } = await import('./recorder');
const { PLACEHOLDER_IMAGE_DATA_URI } = await import('./oversize');

const FULL_SNAPSHOT = 2;
const META = 4;
const TRACK_BODY_LIMIT_BYTES = 1_048_576;

function fullSnapshotWithImage(base64Length: number): eventWithTime {
  return {
    type: FULL_SNAPSHOT,
    timestamp: 2,
    data: {
      node: {
        type: 2,
        tagName: 'img',
        attributes: {
          src: `data:image/png;base64,${'A'.repeat(base64Length)}`,
        },
      },
    },
  } as unknown as eventWithTime;
}

const INCREMENTAL_SNAPSHOT = 3;

function quoteHeavyMutation(timestamp: number): eventWithTime {
  const adds = Array.from({ length: 30_000 }, () => ({ 'data-a': 'x' }));
  return {
    type: INCREMENTAL_SNAPSHOT,
    timestamp,
    data: { adds },
  } as unknown as eventWithTime;
}

const meta = { type: META, timestamp: 1, data: {} } as unknown as eventWithTime;

let dom: JSDOM;

beforeEach(() => {
  dom = new JSDOM('<!doctype html><html><body></body></html>');
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
  });
});

afterEach(() => {
  stopReplayRecorder();
  dom.window.close();
});

describe('startReplayRecorder', () => {
  test('sends a full snapshot over the chunk cap with its images replaced', () => {
    const chunks: { is_full_snapshot: boolean; payload: string }[] = [];
    startReplayRecorder({}, (chunk) => chunks.push(chunk));

    emit(meta);
    emit(fullSnapshotWithImage(1_500_000), true);

    const snapshotChunk = chunks.find((chunk) =>
      chunk.payload.includes(`"type":${FULL_SNAPSHOT}`)
    );
    expect(snapshotChunk?.is_full_snapshot).toBe(true);
    expect(snapshotChunk?.payload.length).toBeLessThanOrEqual(
      TRACK_BODY_LIMIT_BYTES
    );
    const [snapshot] = JSON.parse(snapshotChunk?.payload ?? '[]');
    expect(snapshot.data.node.attributes.src).toBe(PLACEHOLDER_IMAGE_DATA_URI);
  });

  test('drops an event that stays over the chunk cap without its data URIs', () => {
    const chunks: unknown[] = [];
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
    startReplayRecorder({}, (chunk) => chunks.push(chunk));

    emit(
      {
        type: FULL_SNAPSHOT,
        timestamp: 2,
        data: { title: 'x'.repeat(TRACK_BODY_LIMIT_BYTES) },
      } as unknown as eventWithTime,
      true
    );

    expect(chunks).toHaveLength(0);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  test('splits a chunk that fits raw but not once escaped in the /track body', () => {
    const chunks: object[] = [];
    startReplayRecorder({}, (chunk) => chunks.push(chunk));

    emit(quoteHeavyMutation(1));
    emit(quoteHeavyMutation(2));
    stopReplayRecorder();

    const rawLength = JSON.stringify([
      quoteHeavyMutation(1),
      quoteHeavyMutation(2),
    ]).length;
    expect(rawLength).toBeLessThan(TRACK_BODY_LIMIT_BYTES);
    expect(chunks).toHaveLength(2);
    for (const chunk of chunks) {
      const body = JSON.stringify({ type: 'replay', payload: chunk });
      expect(body.length).toBeLessThanOrEqual(TRACK_BODY_LIMIT_BYTES);
    }
  });
});
