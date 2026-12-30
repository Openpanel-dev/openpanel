import { expect, test } from './fixtures';

test('SEO weights the overview and shows combined CTR for competing pages', async ({
  page,
  seed,
}) => {
  // The seeded projects have no Google account. Use the same uneven traffic
  // for two days in the overview and two pages competing for one query.
  const first = { clicks: 1, impressions: 10, ctr: 0.1, position: 2 };
  const second = { clicks: 0, impressions: 90, ctr: 0, position: 8 };
  const origin = 'https://example.test';
  const responses = {
    getConnection: { siteUrl: origin },
    getOverview: [
      { date: '2026-03-09', ...first },
      { date: '2026-03-10', ...second },
    ],
    getPreviousOverview: [],
    getCannibalization: [
      {
        query: 'example plans',
        totalClicks: 1,
        totalImpressions: 100,
        pages: [
          { page: `${origin}/plans`, ...first },
          { page: '/pricing', ...second },
        ],
      },
    ],
  };
  for (const [procedure, json] of Object.entries(responses)) {
    await page.route(`**/trpc/gsc.${procedure}**`, (route) =>
      route.fulfill({ json: { result: { data: { json } } } })
    );
  }
  await page.route('**/misc/favicon**', (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14"/>',
    })
  );

  await page.goto(
    `/${seed.organizationId}/acme-web/seo?range=custom&start=2026-03-09&end=2026-03-10&overrideInterval=day`
  );
  const metric = (label: string) =>
    page
      .getByText(label, { exact: true })
      .first()
      .locator('../..')
      .locator('span.font-mono')
      .first();
  await expect(metric('CTR')).toHaveText('1', { timeout: 30_000 });
  await expect(metric('Avg Position')).toHaveText('7.4');

  const keyword = page.getByRole('button', {
    name: /example plans.*1\.0% CTR/,
  });
  await keyword.press('Enter');
  const plans = page.getByRole('button', { name: /^\/plans/ });
  await expect(plans.locator('img')).toBeVisible();
  const pricing = page.getByRole('button', { name: /^\/pricing/ });
  await expect(pricing).toBeVisible();
  await expect(pricing.locator('img')).toHaveCount(0);
});
