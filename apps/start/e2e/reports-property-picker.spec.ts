import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';
import {
  addEvent,
  hideFeedbackPrompt,
  openSidebar,
  trpcMutation,
  trpcQuery,
} from './reports-helpers';

const SAAS = 'acme-saas';
const UNDERLYING_EVENTS = ['project_created', 'signup_completed'];
// A property only the second underlying event carries.
const UNDERLYING_PROPERTY = 'signup_source';

test.use({ actionTimeout: 20_000 });

async function openReportEditor(page: Page): Promise<void> {
  await hideFeedbackPrompt(page);
  await page.goto(`/acme/${SAAS}/reports`);
  await page.waitForLoadState('networkidle');
}

async function pickAverageOfProperty(page: Page): Promise<void> {
  const sheet = await openSidebar(page);
  await sheet.getByRole('button', { name: 'All events', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Average of property' }).click();
}

async function openEventProperties(page: Page, chip: string): Promise<void> {
  const sheet = await openSidebar(page);
  // The series' own "Add filter" comes before the report-wide one.
  await sheet.getByRole('button', { name: chip, exact: true }).first().click();
  await page.getByRole('menuitem', { name: 'Event properties' }).click();
}

function propertySearch(page: Page) {
  return page.getByPlaceholder('Search', { exact: true });
}

test('a saved custom event offers the properties and values of its events', async ({
  page,
}) => {
  const { values } = await trpcQuery<{ values: string[] }>(
    page,
    'chart.values',
    {
      projectId: SAAS,
      event: 'signup_completed',
      property: `properties.${UNDERLYING_PROPERTY}`,
    }
  );
  const [storedValue] = values;
  if (!storedValue) {
    throw new Error(`The seed has no ${UNDERLYING_PROPERTY} values`);
  }
  const customEvent = await trpcMutation<{ id: string; name: string }>(
    page,
    'customEvent.create',
    {
      projectId: SAAS,
      name: `E2E picker ${Date.now()}`,
      items: UNDERLYING_EVENTS.map((name) => ({ name, filters: [] })),
    }
  );
  try {
    await openReportEditor(page);
    const sheet = await openSidebar(page);
    await sheet
      .getByRole('combobox')
      .filter({ hasText: 'Select event' })
      .click();
    await page.getByPlaceholder('Search event...').fill(customEvent.name);
    await page.getByRole('option').filter({ hasText: 'Custom event' }).click();

    const property = page
      .getByRole('menu')
      .getByText(UNDERLYING_PROPERTY, { exact: true });

    await pickAverageOfProperty(page);
    await openEventProperties(page, 'Select property');
    await propertySearch(page).fill(UNDERLYING_PROPERTY);
    await expect(property).toBeVisible();
    await page.keyboard.press('Escape');

    await openEventProperties(page, 'Add filter');
    await propertySearch(page).fill(UNDERLYING_PROPERTY);
    await property.click();
    await sheet.getByRole('button', { name: 'Select...', exact: true }).click();
    await expect(
      page.getByRole('option', { name: storedValue, exact: true })
    ).toBeVisible();
  } finally {
    await trpcMutation(page, 'customEvent.delete', {
      id: customEvent.id,
      projectId: SAAS,
    });
  }
});

test('the property picker reopens without the previous search', async ({
  page,
}) => {
  await openReportEditor(page);
  await addEvent(page, 'signup_completed');
  await pickAverageOfProperty(page);

  await openEventProperties(page, 'Select property');
  await propertySearch(page).fill('matches nothing');
  await page.keyboard.press('Escape');

  await openEventProperties(page, 'Select property');
  await expect(propertySearch(page)).toHaveValue('');
});

for (const { picker, chip } of [
  { picker: 'aggregation', chip: 'Select property' },
  { picker: 'filter', chip: 'Add filter' },
]) {
  test(`the ${picker} picker opens on the custom properties`, async ({
    page,
  }) => {
    await openReportEditor(page);
    await addEvent(page, 'signup_completed');
    await pickAverageOfProperty(page);
    await openEventProperties(page, chip);

    const menu = page.getByRole('menu');
    await expect(
      menu.getByText(UNDERLYING_PROPERTY, { exact: true })
    ).toBeInViewport();

    await propertySearch(page).fill('os_version');
    await expect(menu.getByText('os_version', { exact: true })).toBeVisible();
  });
}
