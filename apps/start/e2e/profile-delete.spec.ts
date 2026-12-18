// The "Delete profile" dialog on a seeded profile. It stops short of deleting:
// the seed is shared, and the request service has its own tests.

import { expect as baseExpect, test } from './fixtures';
import {
  anonymousApi,
  gotoHydrated,
  screenshot,
  trpcMutation,
} from './settings-helpers';

const expect = baseExpect.configure({ timeout: 30_000 });
test.describe.configure({ timeout: 240_000 });

const PROJECT_ID = 'acme-saas';

async function firstIdentifiedProfile(page: import('@playwright/test').Page) {
  await page.goto(`/acme/${PROJECT_ID}/profiles/identified`);
  const link = page.locator(`a[href*="/${PROJECT_ID}/profiles/usr_"]`).first();
  await expect(link).toBeVisible();
  return (await link.getAttribute('href')) ?? '';
}

test('an admin confirms by typing who is deleted', async ({ page }) => {
  const href = await firstIdentifiedProfile(page);
  const deleteButton = (current: typeof page) =>
    current.getByRole('button', { name: 'Delete profile' });
  await gotoHydrated(page, href, deleteButton);
  const shownName = await page.getByRole('heading', { level: 1 }).innerText();

  await deleteButton(page).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText(
    'together with all of their events, sessions and session replays up to now. Anything they send after this may be kept. This cannot be undone.'
  );
  const confirm = dialog.getByRole('button', { name: 'Delete profile' });
  await expect(confirm).toBeDisabled();

  const personLabel = await dialog
    .getByLabel(/to confirm/)
    .getAttribute('placeholder');
  expect(personLabel).toBeTruthy();
  expect(shownName).toContain(personLabel);
  await dialog.getByLabel(/to confirm/).fill('someone else');
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel(/to confirm/).fill(personLabel ?? '');
  await expect(confirm).toBeEnabled();
  await screenshot(page, 'profile-delete-dialog');

  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toBeHidden();
});

test('a caller without a session cannot request a deletion', async () => {
  const anonymous = await anonymousApi();
  const result = await trpcMutation(anonymous, 'profile.requestDeletion', {
    projectId: PROJECT_ID,
    profileId: 'usr_any',
  });
  expect(result.status).toBe(401);
  await anonymous.dispose();
});
