import { OpenPanel } from '@openpanel/web';

// The recipe from /docs/device-id, copied as a customer would. `?mode=strict`
// is "nothing until consent", anything else "cookieless until consent".

const COOKIE_NAME = 'op_device_id';
const ONE_YEAR_IN_SECONDS = 60 * 60 * 24 * 365;
const REPLAY_FLUSH_INTERVAL_MS = 1000;

declare global {
  interface Window {
    testbedOp: OpenPanel;
  }
}

function readDeviceId(): string | undefined {
  const match = document.cookie.match(
    new RegExp(`(?:^|; )${COOKIE_NAME}=([^;]*)`)
  );
  return match?.[1] ? decodeURIComponent(match[1]) : undefined;
}

// The testbed runs on http://localhost, where browsers accept `Secure`.
function writeDeviceId(deviceId: string) {
  // biome-ignore lint/suspicious/noDocumentCookie: this page runs the docs' recipe as written, and document.cookie works in every browser
  document.cookie = `${COOKIE_NAME}=${encodeURIComponent(deviceId)}; Max-Age=${ONE_YEAR_IN_SECONDS}; Path=/; SameSite=Lax; Secure`;
}

function removeDeviceId() {
  // biome-ignore lint/suspicious/noDocumentCookie: this page runs the docs' recipe as written, and document.cookie works in every browser
  document.cookie = `${COOKIE_NAME}=; Max-Age=0; Path=/; SameSite=Lax; Secure`;
}

const isStrict =
  new URLSearchParams(window.location.search).get('mode') === 'strict';
const storedDeviceId = readDeviceId();

const op = new OpenPanel({
  clientId: import.meta.env.VITE_OPENPANEL_CLIENT_ID ?? 'testbed-client',
  apiUrl: import.meta.env.VITE_OPENPANEL_API_URL ?? 'http://localhost:3333',
  trackScreenViews: true,
  sessionReplay: {
    enabled: true,
    flushIntervalMs: REPLAY_FLUSH_INTERVAL_MS,
  },
  deviceId: storedDeviceId,
  disabled: isStrict && !storedDeviceId,
});
window.testbedOp = op;

function rememberDevice() {
  const deviceId = readDeviceId() ?? (op.getDeviceId() || crypto.randomUUID());
  writeDeviceId(deviceId);
  op.setDeviceId(deviceId);
}

document.querySelector('#accept')?.addEventListener('click', () => {
  rememberDevice();
  op.ready();
});

document.querySelector('#withdraw')?.addEventListener('click', () => {
  removeDeviceId();
  op.setDeviceId();
  if (isStrict) {
    window.location.reload();
  }
});

document.querySelector('#next')?.addEventListener('click', () => {
  op.track('consent_next_step');
});
