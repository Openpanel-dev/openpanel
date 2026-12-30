import { expect, test } from './fixtures';

test('Page Insights suggests checking goals for single views in the selected range', async ({
  page,
  seed,
}) => {
  const origin = 'https://example.test';
  const dates = {
    range: 'custom',
    startDate: '2026-03-09',
    endDate: '2026-03-10',
  };
  const inputs: unknown[] = [];
  const responses = {
    'gsc.getConnection': { siteUrl: origin },
    'gsc.getCannibalization': [],
    'gsc.getPageDetails': { timeseries: [], queries: [] },
    'gsc.getPages': [
      {
        page: `${origin}/plans`,
        impressions: 100,
        clicks: 5,
        ctr: 0.05,
        position: 8,
      },
    ],
    'event.pages': {
      data: [
        { origin, path: '/plans', sessions: 20, bounce_rate: 70 },
        { origin: '', path: '/docs', sessions: 30, bounce_rate: 75 },
      ],
    },
  };
  for (const [procedure, json] of Object.entries(responses)) {
    await page.route(`**/trpc/${procedure}**`, (route) => {
      const url = new URL(route.request().url());
      const input = JSON.parse(url.searchParams.get('input') ?? '{}').json;
      // The Top pages table makes a separate request with a smaller limit.
      if (input?.limit === 1000 || input?.take === 1000) {
        inputs.push(input);
      }
      return route.fulfill({ json: { result: { data: { json } } } });
    });
  }
  await page.route('**/misc/favicon**', (route) =>
    route.fulfill({ status: 404 })
  );

  const [favicon] = await Promise.all([
    page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        url.pathname.endsWith('/misc/favicon') &&
        url.searchParams.get('url') === origin
      );
    }),
    page.goto(
      `/${seed.organizationId}/acme-web/seo?range=custom&start=${dates.startDate}&end=${dates.endDate}&overrideInterval=day`
    ),
  ]);
  const insights = page.getByRole('button', { name: /High bounce/ });
  await expect(insights).toHaveCount(2, { timeout: 30_000 });
  expect(favicon.status()).toBe(404);
  expect(inputs).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ ...dates, take: 1000 }),
      expect.objectContaining({ ...dates, limit: 1000 }),
    ])
  );
  for (const path of ['/plans', '/docs']) {
    const insight = insights.filter({ hasText: path });
    await expect(insight).toContainText('Check goal events');
    await expect(insight.locator('img')).toHaveCount(0);
  }

  const [details] = await Promise.all([
    page.waitForRequest('**/trpc/event.pageTimeseries**'),
    insights.filter({ hasText: '/plans' }).click(),
  ]);
  const input = new URL(details.url()).searchParams.get('input');
  expect(JSON.parse(input ?? '{}').json).toMatchObject({
    ...dates,
    path: '/plans',
  });
});
