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

const INITIAL_START = '2026-03-09';
const CUSTOM_DATES = `range=custom&start=${INITIAL_START}&end=2026-03-10&overrideInterval=day`;

test('Pages keeps a linked page until the date window changes', async ({
  page,
  seed,
}) => {
  const cursors: number[] = [];
  await page.route('**/trpc/event.pages**', (route) => {
    const url = new URL(route.request().url());
    const input = JSON.parse(url.searchParams.get('input') ?? '{}').json;
    cursors.push(input.cursor);
    const count = input.startDate === INITIAL_START ? 101 : 1;
    const offset = input.cursor * input.take;
    const length = Math.max(0, Math.min(input.take, count - offset));
    const data = Array.from({ length }, (_, index) => ({
      origin: '',
      path: `/article-${offset + index}`,
      sessions: 20,
      pageviews: 25,
      bounce_rate: 75,
      avg_duration: 1,
    }));
    const json = { data, meta: { count } };
    return route.fulfill({ json: { result: { data: { json } } } });
  });

  await page.goto(
    `/${seed.organizationId}/acme-web/pages?${CUSTOM_DATES}&page=3`
  );
  const thirdPage = page.getByRole('button', { name: '3', exact: true });
  await expect(thirdPage).toBeVisible();
  await expect(page.getByText('/article-100', { exact: true })).toBeVisible();
  expect(cursors).toEqual([2]);

  await page.getByRole('button', { name: 'Interval: Day' }).press('Enter');
  await page.getByRole('menuitem', { name: 'Hour' }).press('Enter');
  await expect.poll(() => cursors).toEqual([2, 2]);

  await page.getByRole('button', { name: 'Previous period' }).press('Enter');
  await expect.poll(() => cursors).toEqual([2, 2, 0]);
  await expect(page).not.toHaveURL(/[?&]page=/);
  await expect(page.getByText('/article-0', { exact: true })).toBeVisible();

  await page.goBack();
  await expect(page).toHaveURL(/[?&]page=3/);
  await expect(thirdPage).toBeVisible();

  await page.keyboard.press('w');
  await expect(page).toHaveURL(/range=7d/);
  await expect(page).not.toHaveURL(/[?&]page=/);
  await expect(page.getByText('/article-0', { exact: true })).toBeVisible();
});

test('SEO lists restart on the first page when custom dates change', async ({
  page,
  seed,
}) => {
  const rows = Array.from({ length: 16 }, (_, index) => ({
    page: `https://example.test/article-${index}`,
    query: `article ${index}`,
    impressions: 100,
    clicks: 1,
    ctr: 0.01,
    position: 5,
  }));
  for (const [procedure, response] of Object.entries({
    'gsc.getConnection': { siteUrl: 'https://example.test' },
    'gsc.getCannibalization': [],
    'gsc.getPages': rows,
    'gsc.getQueries': rows,
    'event.pages': { data: [] },
  })) {
    await page.route(`**/trpc/${procedure}**`, (route) => {
      const url = new URL(route.request().url());
      const input = JSON.parse(url.searchParams.get('input') ?? '{}').json;
      const json =
        response === rows && input.startDate !== INITIAL_START
          ? rows.slice(0, 1)
          : response;
      return route.fulfill({ json: { result: { data: { json } } } });
    });
  }

  await page.goto(`/${seed.organizationId}/acme-web/seo?${CUSTOM_DATES}`);
  const lists = ['Opportunities', 'Top pages', 'Top queries'].map((name) =>
    page.locator('.card').filter({ has: page.getByRole('heading', { name }) })
  );
  for (const list of lists) {
    await list
      .getByRole('button', { name: '1', exact: true })
      .locator('+ button')
      .click();
    await expect(list.getByText(/^(9|16)-16 of 16$/)).toBeVisible();
  }
  await page.getByRole('button', { name: 'Previous period' }).click();
  await expect(page.getByText('1-1 of 1', { exact: true })).toHaveCount(3);
  await expect(page.getByRole('button', { name: /Low CTR/ })).toHaveCount(1);
});
