import { dashboardPath } from '@openpanel/core/modules/auth/auth.constants';

const AUTH_PATH = /^\/(?:login|verify|reset-password|oauth|api)(?:\/|$)/i;
// Only this one-time continuation can return to login after password, MFA
// or social sign-in. The API checks the browser cookie and the account.
const WORKSPACE_RESUME = /^\/login\?workspace=[^&#]+&resume=[a-zA-Z0-9_-]{32}$/;
const SIGNED_OUT = 'openpanel.sso.signed-out';
const LAST_ATTEMPT = 'openpanel.sso.last-attempt';
const RETRY_DELAY_MS = 60_000;

export function beginAutoLogin(): boolean {
  try {
    if (localStorage.getItem(SIGNED_OUT)) {
      return false;
    }
    const now = Date.now();
    const previous = Number(sessionStorage.getItem(LAST_ATTEMPT));
    if (now - previous < RETRY_DELAY_MS) {
      return false;
    }
    sessionStorage.setItem(LAST_ATTEMPT, String(now));
    return true;
  } catch {
    // Without storage we cannot prevent a redirect loop. Keep the button.
    return false;
  }
}

export function setSignedIn(signedIn: boolean) {
  try {
    if (signedIn) {
      sessionStorage.removeItem(LAST_ATTEMPT);
      localStorage.removeItem(SIGNED_OUT);
    } else {
      localStorage.setItem(SIGNED_OUT, '1');
    }
  } catch {
    // Manual sign-in also works with storage disabled.
  }
}

export function afterLogin(path?: string, verify = false) {
  if (verify) {
    return path ? `/verify?returnTo=${encodeURIComponent(path)}` : '/verify';
  }
  return dashboardCallback(window.location.origin, path);
}

export function dashboardCallback(dashboardUrl: string, returnTo?: string) {
  const url = dashboardPath(dashboardUrl, returnTo);
  if (
    !url ||
    (AUTH_PATH.test(url.pathname) && !WORKSPACE_RESUME.test(returnTo ?? ''))
  ) {
    return dashboardUrl;
  }
  return url.href;
}
