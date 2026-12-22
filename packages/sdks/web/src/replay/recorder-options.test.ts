import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { JSDOM } from 'jsdom';

interface RecordOptions {
  checkoutEveryNms?: number;
  emit?: (event: { type: number; timestamp: number }) => void;
}

let recordOptions: RecordOptions = {};
const takeFullSnapshot = mock((_isCheckout?: boolean) => undefined);

mock.module('rrweb', () => ({
  record: Object.assign(
    (options: RecordOptions) => {
      recordOptions = options;
      return () => undefined;
    },
    { takeFullSnapshot }
  ),
}));

const { checkpointReplayRecorder, startReplayRecorder, stopReplayRecorder } =
  await import('./recorder');

const FIVE_MINUTES_MS = 5 * 60 * 1000;

let dom: JSDOM;

beforeEach(() => {
  dom = new JSDOM('<!doctype html><html><body></body></html>');
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
  });
  recordOptions = {};
  takeFullSnapshot.mockClear();
});

afterEach(() => {
  stopReplayRecorder();
  dom.window.close();
});

describe('full snapshot interval', () => {
  test('defaults to five minutes, whatever the flush interval', () => {
    startReplayRecorder({ flushIntervalMs: 5000 }, () => undefined);

    expect(recordOptions.checkoutEveryNms).toBe(FIVE_MINUTES_MS);
  });

  test('can be set on its own', () => {
    startReplayRecorder({ fullSnapshotIntervalMs: 60_000 }, () => undefined);

    expect(recordOptions.checkoutEveryNms).toBe(60_000);
  });
});

describe('checkpoint on a device change', () => {
  test('before rrweb records, only the session changes', () => {
    startReplayRecorder({}, () => undefined);
    const changeSession = mock(() => undefined);

    checkpointReplayRecorder(changeSession);

    expect(changeSession).toHaveBeenCalledTimes(1);
    expect(takeFullSnapshot).not.toHaveBeenCalled();
  });

  test('a recording sends its buffer under the old session, then snapshots for the new one', () => {
    const steps: string[] = [];
    startReplayRecorder({}, () => steps.push('chunk'));
    recordOptions.emit?.({ type: 3, timestamp: 1 });
    takeFullSnapshot.mockImplementationOnce(() => {
      steps.push('snapshot');
    });

    checkpointReplayRecorder(() => steps.push('change session'));

    expect(steps).toEqual(['chunk', 'change session', 'snapshot']);
    expect(takeFullSnapshot).toHaveBeenCalledWith(true);
  });
});
