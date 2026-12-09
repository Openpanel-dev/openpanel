import { OpenPanel } from '@openpanel/web';

// The first-party cookie recipe from the docs (/docs/device-id), so the
// testbed shows a returning visitor keeping its device.
const DEVICE_ID_COOKIE = /(?:^|; )op_device_id=([^;]*)/;

function readDeviceId() {
  const match = document.cookie.match(DEVICE_ID_COOKIE);
  return match?.[1] ? decodeURIComponent(match[1]) : undefined;
}

export const op = new OpenPanel({
  clientId: import.meta.env.VITE_OPENPANEL_CLIENT_ID ?? 'testbed-client',
  apiUrl: import.meta.env.VITE_OPENPANEL_API_URL ?? 'http://localhost:3333',
  trackScreenViews: true,
  trackOutgoingLinks: true,
  trackAttributes: true,
  deviceId: readDeviceId(),
  disabled: true,
});
