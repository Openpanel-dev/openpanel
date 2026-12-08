import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import { TESTBED_URL } from '../playwright.config';
import {
  eventsSince,
  replayChunksSince,
  replayPayloadsForSession,
  type StoredEvent,
  waitFor,
  waitForEvents,
} from './clickhouse';

// The recipe from /docs/device-id, driven through the real pipeline: the
// consent page (consent.html) and script tag page carry the docs' code.

const COOKIE_NAME = 'op_device_id';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MIN_REPLAY_CHUNKS = 3;
const REPLAY_ACTIVITY_MS = 1500;
const NOTHING_SENT_WAIT_MS = 8000;
// rrweb event types (EventType in rrweb).
const RRWEB_FULL_SNAPSHOT = 2;
const RRWEB_INCREMENTAL = 3;

function named(events: StoredEvent[], name: string) {
  return events.filter((event) => event.name === name);
}

async function storedCookie(context: BrowserContext) {
  const cookies = await context.cookies(TESTBED_URL);
  return cookies.find((cookie) => cookie.name === COOKIE_NAME)?.value;
}

// Mouse moves give the replay recorder something to send in every chunk.
async function keepReplayBusy(page: Page) {
  for (const [x, y] of [
    [40, 40],
    [200, 120],
    [80, 220],
    [260, 60],
  ] as const) {
    await page.mouse.move(x, y, { steps: 5 });
  }
  await page.waitForTimeout(REPLAY_ACTIVITY_MS);
}

async function expectReplayOnSession(since: Date, sessionId: string) {
  const chunks = await waitFor(
    () => replayChunksSince(since),
    (stored) => stored.length >= MIN_REPLAY_CHUNKS
  );
  expect(chunks.some((chunk) => chunk.is_full_snapshot)).toBe(true);
  expect([...new Set(chunks.map((chunk) => chunk.session_id))]).toEqual([
    sessionId,
  ]);
}

test('a returning visitor keeps the cookie device and one session through identify and replay', async ({
  context,
  page,
}) => {
  const since = new Date();
  const deviceId = `testbed-cookie-${crypto.randomUUID()}`;
  const profileId = `testbed-user-${crypto.randomUUID()}`;
  await context.addCookies([
    { name: COOKIE_NAME, value: deviceId, url: TESTBED_URL },
  ]);

  await page.goto('/consent.html');
  await keepReplayBusy(page);
  // The server answers identify with the IP and user agent device; the replay
  // chunks after it must stay on the cookie device's session.
  await page.evaluate(
    (id) => window.testbedOp.identify({ profileId: id, email: 'a@b.co' }),
    profileId
  );
  await keepReplayBusy(page);
  await page.getByRole('button', { name: 'Next step' }).click();
  await keepReplayBusy(page);

  const events = await waitForEvents(
    TESTBED_URL,
    since,
    (stored) =>
      named(stored, 'screen_view').length >= 1 &&
      named(stored, 'consent_next_step').length >= 1
  );
  const [landing] = named(events, 'screen_view');
  const [nextStep] = named(events, 'consent_next_step');
  expect(landing?.device_id).toBe(deviceId);
  expect(nextStep?.device_id).toBe(deviceId);
  expect(nextStep?.profile_id).toBe(profileId);
  expect(nextStep?.session_id).toBe(landing?.session_id);

  await expectReplayOnSession(since, landing?.session_id ?? '');
});

test('changing the device mid-visit opens the new session with a full replay snapshot', async ({
  context,
  page,
}) => {
  const since = new Date();
  const firstDeviceId = `testbed-cookie-${crypto.randomUUID()}`;
  const nextDeviceId = `testbed-switched-${crypto.randomUUID()}`;
  await context.addCookies([
    { name: COOKIE_NAME, value: firstDeviceId, url: TESTBED_URL },
  ]);

  await page.goto('/consent.html');
  await keepReplayBusy(page);
  // Switch only once the first device has a session and replay on it.
  await page.waitForFunction(() => window.testbedOp.getSessionId() !== '');
  const firstSessionId = await page.evaluate(() =>
    window.testbedOp.getSessionId()
  );
  await waitFor(
    () => replayChunksSince(since),
    (stored) => stored.some((chunk) => chunk.session_id === firstSessionId)
  );
  await page.evaluate((id) => window.testbedOp.setDeviceId(id), nextDeviceId);
  await page.getByRole('button', { name: 'Next step' }).click();
  await keepReplayBusy(page);

  const [nextStep] = named(
    await waitForEvents(TESTBED_URL, since, (stored) =>
      named(stored, 'consent_next_step').some(
        (event) => event.device_id === nextDeviceId
      )
    ),
    'consent_next_step'
  );
  const chunks = await waitFor(
    () => replayChunksSince(since),
    (stored) =>
      stored.some((chunk) => chunk.session_id === nextStep?.session_id)
  );
  expect(nextStep?.session_id).not.toBe(firstSessionId);
  expect(new Set(chunks.map((chunk) => chunk.session_id))).toEqual(
    new Set([firstSessionId, nextStep?.session_id])
  );

  // The new session must hold a DOM baseline before its first DOM change.
  // The checkout's Meta event can land in its own chunk first, so wait for
  // a DOM event to arrive before reading the order.
  const isDomEvent = (event: { type: number }) =>
    event.type === RRWEB_FULL_SNAPSHOT || event.type === RRWEB_INCREMENTAL;
  const nextSessionEvents = await waitFor(
    async () =>
      (await replayPayloadsForSession(nextStep?.session_id ?? '')).flatMap(
        (chunk) => JSON.parse(chunk.payload) as { type: number }[]
      ),
    (events) => events.some(isDomEvent)
  );
  expect(nextSessionEvents.find(isDomEvent)?.type).toBe(RRWEB_FULL_SNAPSHOT);
});

test('nothing until consent: queued events and replay are sent with the new cookie, withdrawing stops tracking', async ({
  context,
  page,
}) => {
  const since = new Date();
  await page.goto('/consent.html?mode=strict');
  await keepReplayBusy(page);
  expect(await eventsSince(TESTBED_URL, since)).toEqual([]);

  await page.getByRole('button', { name: 'Accept' }).click();
  const deviceId = await storedCookie(context);
  expect(deviceId).toMatch(UUID);
  await keepReplayBusy(page);

  const events = await waitForEvents(
    TESTBED_URL,
    since,
    (stored) => named(stored, 'screen_view').length >= 1
  );
  const [landing] = named(events, 'screen_view');
  expect(landing?.device_id).toBe(deviceId);
  await expectReplayOnSession(since, landing?.session_id ?? '');

  await page.getByRole('button', { name: 'Withdraw consent' }).click();
  await page.waitForLoadState('load');
  expect(await storedCookie(context)).toBeUndefined();

  const afterWithdraw = new Date();
  await page.getByRole('button', { name: 'Next step' }).click();
  await page.waitForTimeout(NOTHING_SENT_WAIT_MS);
  expect(await eventsSince(TESTBED_URL, afterWithdraw)).toEqual([]);
});

test('cookieless until consent: the cookie keeps the device the visit already had, withdrawing drops it', async ({
  context,
  page,
}) => {
  const since = new Date();
  await page.goto('/consent.html');
  const [landing] = named(
    await waitForEvents(
      TESTBED_URL,
      since,
      (stored) => named(stored, 'screen_view').length >= 1
    ),
    'screen_view'
  );
  expect(landing?.properties.__deviceId).toBeUndefined();

  await page.getByRole('button', { name: 'Accept' }).click();
  expect(await storedCookie(context)).toBe(landing?.device_id);
  await page.getByRole('button', { name: 'Next step' }).click();

  const [remembered] = named(
    await waitForEvents(
      TESTBED_URL,
      since,
      (stored) => named(stored, 'consent_next_step').length >= 1
    ),
    'consent_next_step'
  );
  expect(remembered?.properties.__deviceId).toBe(landing?.device_id);
  expect(remembered?.device_id).toBe(landing?.device_id);
  expect(remembered?.session_id).toBe(landing?.session_id);

  await page.getByRole('button', { name: 'Withdraw consent' }).click();
  expect(await storedCookie(context)).toBeUndefined();
  await page.getByRole('button', { name: 'Next step' }).click();

  const steps = named(
    await waitForEvents(
      TESTBED_URL,
      since,
      (stored) => named(stored, 'consent_next_step').length >= 2
    ),
    'consent_next_step'
  );
  expect(steps[1]?.properties.__deviceId).toBeUndefined();
});

test('the script tag reads the cookie and takes setDeviceId through window.op', async ({
  context,
  page,
}) => {
  const since = new Date();
  const deviceId = `testbed-cookie-${crypto.randomUUID()}`;
  const switchedDeviceId = `testbed-switched-${crypto.randomUUID()}`;
  await context.addCookies([
    { name: COOKIE_NAME, value: deviceId, url: TESTBED_URL },
  ]);

  await page.goto('/script-tag.html');
  await page.waitForFunction(() => 'loadTracker' in window);
  await page.evaluate(() => window.loadTracker());
  await page.evaluate(() => window.op('track', 'script_tag_cookie'));
  await page.evaluate((id) => window.op('setDeviceId', id), switchedDeviceId);
  await page.evaluate(() => window.op('track', 'script_tag_switched'));

  const events = await waitForEvents(
    TESTBED_URL,
    since,
    (stored) =>
      named(stored, 'script_tag_cookie').length >= 1 &&
      named(stored, 'script_tag_switched').length >= 1
  );
  expect(named(events, 'script_tag_cookie')[0]?.device_id).toBe(deviceId);
  expect(named(events, 'script_tag_switched')[0]?.device_id).toBe(
    switchedDeviceId
  );
});

test('a device id kept in a first-party cookie is the device on every visit', async ({
  browser,
}) => {
  const since = new Date();
  const deviceId = `testbed-cookie-${crypto.randomUUID()}`;
  const cookie = { name: COOKIE_NAME, value: deviceId, url: TESTBED_URL };

  // Two contexts are two visits: nothing but the cookie carries over.
  for (const path of ['/', '/product/p1']) {
    const visit = await browser.newContext();
    await visit.addCookies([cookie]);
    const page = await visit.newPage();
    await page.goto(path);
    await waitForEvents(TESTBED_URL, since, (stored) =>
      stored.some(
        (event) => event.path === path && event.device_id === deviceId
      )
    );
    await visit.close();
  }

  const visits = named(
    await eventsSince(TESTBED_URL, since),
    'screen_view'
  ).filter((event) => event.device_id === deviceId);
  expect(visits.map((event) => event.path)).toEqual(['/', '/product/p1']);
  expect(visits[0]?.session_id).toBeTruthy();
});
