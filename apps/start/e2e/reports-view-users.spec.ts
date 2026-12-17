import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';
import {
  createDashboard,
  createReport,
  deleteDashboard,
  eventSeries,
  hideFeedbackPrompt,
  reportInput,
  shot,
  trpcQuery,
  waitForChart,
} from './reports-helpers';

const SHOP = 'acme-shop';
const ANSWER_TIMEOUT_MS = 30_000;
const REPORT_FILTER = {
  id: 'country',
  name: 'country',
  operator: 'is',
  value: ['US'],
};

interface Chart {
  series: { data: { date: string; count: number }[] }[];
}

interface FunnelChart {
  current: { steps: { count: number }[] }[];
}

async function openSavedReport(
  page: Page,
  dashboardId: string,
  name: string,
  report: Record<string, unknown>
) {
  const { id } = await createReport(page, dashboardId, name, report);
  await page.goto(`/acme/${SHOP}/reports/${id}`);
  await page.waitForLoadState('networkidle');
  await waitForChart(page);
}

/** The users the dialog asks for when `open` runs. */
async function usersListedBy(
  page: Page,
  procedure: string,
  open: () => Promise<void>
) {
  const answer = page.waitForResponse(
    (response) => response.url().includes(`/trpc/${procedure}`),
    { timeout: ANSWER_TIMEOUT_MS }
  );
  await open();
  const response = await answer;
  expect(response.status()).toBe(200);
  return (await response.json()).result.data.json as { id: string }[];
}

test.use({ actionTimeout: 15_000 });

test.beforeEach(async ({ page }) => {
  test.setTimeout(180_000);
  await hideFeedbackPrompt(page);
  await page.setViewportSize({ width: 1440, height: 1100 });
  await page.goto('/login');
});

test('View Users lists as many users as the first, partly covered week counts', async ({
  page,
}) => {
  const dashboard = await createDashboard(page, SHOP, 'view users');
  try {
    const report = reportInput(SHOP, {
      interval: 'week',
      range: '7d',
      series: eventSeries(['screen_view'], { segment: 'user' }),
      globalFilters: [REPORT_FILTER],
    });
    const chart = await trpcQuery<Chart>(page, 'chart.chart', report);
    const firstCount = chart.series[0]?.data[0]?.count;
    expect(firstCount).toBeGreaterThan(0);

    await openSavedReport(page, dashboard.id, 'View users week', report);
    const box = await page
      .locator('#report-editor [data-report-chart="linear"] svg')
      .first()
      .boundingBox();
    if (!box) {
      throw new Error('chart not drawn');
    }
    const point = { x: box.x + box.width * 0.1, y: box.y + box.height * 0.5 };
    const users = await usersListedBy(page, 'chart.getProfiles', async () => {
      const viewUsers = page.getByRole('menuitem', { name: 'View Users' });
      // A click only opens the menu once the chart has picked up the hovered point.
      await expect(async () => {
        await page.mouse.move(point.x, point.y);
        await page.mouse.click(point.x, point.y);
        await expect(viewUsers).toBeVisible({ timeout: 1000 });
      }).toPass({ timeout: 15_000 });
      await viewUsers.click();
    });
    expect(users).toHaveLength(firstCount ?? 0);
    await expect(
      page.getByRole('dialog').locator('a[href*="/profiles/"]').first()
    ).toBeVisible();
    await shot(page, 'view-users-week');
  } finally {
    await deleteDashboard(page, dashboard.id);
  }
});

test("a funnel step lists only the users its report's filters let through", async ({
  page,
}) => {
  const dashboard = await createDashboard(page, SHOP, 'view funnel users');
  try {
    const report = reportInput(SHOP, {
      chartType: 'funnel',
      series: eventSeries(['product_viewed', 'add_to_cart']),
      globalFilters: [REPORT_FILTER],
      options: { type: 'funnel', funnelGroup: 'profile_id', funnelWindow: 24 },
    });
    const funnel = await trpcQuery<FunnelChart>(page, 'chart.funnel', report);
    const firstStep = funnel.current[0]?.steps[0]?.count;
    expect(firstStep).toBeGreaterThan(0);

    await openSavedReport(page, dashboard.id, 'View users funnel', report);
    const users = await usersListedBy(page, 'chart.getFunnelProfiles', () =>
      page.getByTitle('View users who completed this step').first().click()
    );
    expect(users).toHaveLength(firstStep ?? 0);
    await shot(page, 'view-users-funnel');
  } finally {
    await deleteDashboard(page, dashboard.id);
  }
});
