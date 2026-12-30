// @vitest-environment jsdom
import { workspacePath } from '@openpanel/core/modules/auth/auth.constants';
import { expect, it } from 'vitest';
import { beginAutoLogin, dashboardCallback, setSignedIn } from './sign-in';

it('limits automatic redirects and respects sign-out across tabs', () => {
  expect(beginAutoLogin()).toBe(true);
  expect(beginAutoLogin()).toBe(false);
  setSignedIn(false);
  sessionStorage.clear();
  expect(beginAutoLogin()).toBe(false);
  setSignedIn(true);
  expect(beginAutoLogin()).toBe(true);
});
it('preserves deep links and rejects external, login-loop and cross-workspace targets', () => {
  const base = 'https://analytics.test';
  const path = '/org/events?range=7d#event';
  const resume = `/login?workspace=org&resume=${'a'.repeat(32)}`;
  expect(dashboardCallback(base, resume)).toBe(base + resume);
  expect(workspacePath(base, 'org', path)).toBe(path);
  for (const target of [
    '//other.test/org',
    '/\\other.test',
    '/foo/../login',
    `${resume}&auto=true`,
  ]) {
    expect(dashboardCallback(base, target)).toBe(base);
  }
  for (const target of [
    '/org/%2e%2e/another',
    '/org-copy/project',
    '//other.test/org',
  ]) {
    expect(workspacePath(base, 'org', target)).toBe('/org');
  }
});
