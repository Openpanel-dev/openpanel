import { afterAll, beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import type { IChartEvent } from '../report/report.constants';

interface FakeRule {
  id: string;
  name: string;
  projectId: string;
  sendToApp: boolean;
  sendToEmail: boolean;
  config: { type: 'events' | 'funnel'; events: IChartEvent[] };
  template: string | null;
  integrations: { id: string }[];
}

const ruleStore = new Map<string, FakeRule>();
const integrationStore = new Map<
  string,
  {
    id: string;
    projectId: string | null;
    organizationId: string;
    config: unknown;
  }
>();

function makeRule(overrides: Partial<FakeRule> & { id: string }): FakeRule {
  return {
    name: 'Rule',
    projectId: 'proj_1',
    sendToApp: false,
    sendToEmail: false,
    config: { type: 'events', events: [] },
    template: null,
    integrations: [],
    ...overrides,
  };
}

const publishedEvents: unknown[] = [];
// Spread a SNAPSHOT of the real module and restore it in afterAll: `mock.module` has no
// per-file scope under bare `bun test`, and a partial factory deletes `getRedisCache`
// and friends for every file that runs next.
const realRedis = { ...(await import('@openpanel/redis')) };
mock.module('@openpanel/redis', () => ({
  ...realRedis,
  cacheable: (
    _name: string,
    fn: (...args: unknown[]) => unknown,
    _ttl: number
  ) => fn,
  publishEvent: (channel: string, type: string, event: unknown) => {
    publishedEvents.push({ channel, type, event });
  },
}));

const realPrismaClient = {
  ...(await import('@openpanel/db/src/prisma-client')),
};

afterAll(async () => {
  mock.module('@openpanel/redis', () => realRedis);
  mock.module('@openpanel/db/src/prisma-client', () => realPrismaClient);
});

const notificationRule = {
  findMany: mock(async ({ where }: { where: { projectId: string } }) =>
    [...ruleStore.values()].filter((r) => r.projectId === where.projectId)
  ),
  findUniqueOrThrow: mock(
    async ({ where: { id } }: { where: { id: string } }) => {
      const found = ruleStore.get(id);
      if (!found) {
        throw new Error(`rule ${id} not found`);
      }
      return found;
    }
  ),
  create: mock(async ({ data }: { data: Partial<FakeRule> }) => {
    const row = makeRule({
      id: `rule_${ruleStore.size + 1}`,
      ...data,
    } as never);
    ruleStore.set(row.id, row);
    return row;
  }),
  update: mock(
    async ({
      where: { id },
      data,
    }: {
      where: { id: string };
      data: Partial<FakeRule>;
    }) => {
      const existing = ruleStore.get(id);
      if (!existing) {
        throw new Error(`rule ${id} not found`);
      }
      const next = { ...existing, ...data };
      ruleStore.set(id, next as FakeRule);
      return next;
    }
  ),
  delete: mock(async ({ where: { id } }: { where: { id: string } }) => {
    const existing = ruleStore.get(id);
    ruleStore.delete(id);
    return existing;
  }),
};

const integration = {
  findMany: mock(async ({ where }: { where: { id: { in: string[] } } }) =>
    [...integrationStore.values()].filter((i) => where.id.in.includes(i.id))
  ),
};

const project = {
  findUniqueOrThrow: mock(async () => ({
    name: 'Project',
    organizationId: 'org_1',
  })),
};

const member = {
  findMany: mock(async () => [
    {
      userId: 'u_all',
      role: 'member',
      projectScope: 'all',
      projects: [],
      user: { email: 'all@example.com' },
    },
    {
      userId: 'u_other',
      role: 'member',
      projectScope: 'selected',
      projects: [{ projectId: 'proj_other', level: null }],
      user: { email: 'other@example.com' },
    },
    {
      userId: 'u_this',
      role: 'member',
      projectScope: 'selected',
      projects: [{ projectId: 'proj_1', level: null }],
      user: { email: 'this@example.com' },
    },
  ]),
};
const projectAccess = { findMany: mock(async () => []) };

const sentEmails: { to: string; template: string }[] = [];
mock.module('../../clients/email', () => ({
  sendEmail: (template: string, options: { to: string }) => {
    sentEmails.push({ to: options.to, template });
    return Promise.resolve();
  },
}));

// Every function under test takes `ServiceDeps`, so `deps.db` IS the fake
// below. The `@openpanel/db/src/prisma-client` mock stays for `Prisma.JsonNull`
// / `Prisma.DbNull`, which `prismaSentinels` reads from that module.
const actualPrismaClient = await import('@openpanel/db/src/prisma-client');
mock.module('@openpanel/db/src/prisma-client', () => ({
  ...actualPrismaClient,
  db: { notificationRule, integration, project, member, projectAccess },
}));

const deps = {
  db: { notificationRule, integration, project, member, projectAccess },
  config: {},
} as unknown as import('../../services').ServiceDeps;

let subject: typeof import('./notification.service');
beforeAll(async () => {
  subject = await import('./notification.service');
});

beforeEach(() => {
  ruleStore.clear();
  integrationStore.clear();
  sentEmails.length = 0;
  publishedEvents.length = 0;
  notificationRule.create.mockClear();
  notificationRule.update.mockClear();
});

const CLICK_EVENT = { name: 'click', filters: [] } as never;

test('isBaseIntegration finds app and email, nothing else', () => {
  expect(subject.isBaseIntegration('app')).toBeTruthy();
  expect(subject.isBaseIntegration('email')).toBeTruthy();
  expect(subject.isBaseIntegration('slack_1')).toBeUndefined();
});

test('matchEvent matches by exact name', () => {
  const payload = { name: 'click' } as never;
  expect(subject.matchEvent(payload, CLICK_EVENT)).toBe(true);
  expect(subject.matchEvent({ name: 'purchase' } as never, CLICK_EVENT)).toBe(
    false
  );
});

test('matchEvent matches any event name on a wildcard', () => {
  const wildcard = { name: '*', filters: [] } as never;
  expect(subject.matchEvent({ name: 'anything' } as never, wildcard)).toBe(
    true
  );
});

test('matchEventFilters: an empty value list always matches', () => {
  expect(
    subject.matchEventFilters({} as never, [
      { name: 'country', operator: 'is', value: [] } as never,
    ])
  ).toBe(true);
});

test('matchEventFilters: "is" matches the exact property value', () => {
  const payload = { country: 'SE' } as never;
  expect(
    subject.matchEventFilters(payload, [
      { name: 'country', operator: 'is', value: ['SE'] } as never,
    ])
  ).toBe(true);
  expect(
    subject.matchEventFilters(payload, [
      { name: 'country', operator: 'is', value: ['US'] } as never,
    ])
  ).toBe(false);
});

test('matchEventFilters: regex matches through RE2, slashes stripped', () => {
  const payload = { path: '/product/42' } as never;
  const regex = (value: string) =>
    [{ name: 'path', operator: 'regex', value: [value] }] as never;

  expect(
    subject.matchEventFilters(payload, regex('/^\\/product\\/\\d+$/'))
  ).toBe(true);
  expect(subject.matchEventFilters(payload, regex('^/cart'))).toBe(false);
});

test('matchEventFilters: a stored regex RE2 cannot compile never matches and is logged once', () => {
  const payload = { path: '/product/42' } as never;
  const lookahead = [
    { name: 'path', operator: 'regex', value: ['(?=/product)/p'] },
  ] as never;
  const warn = mock(() => undefined);
  const logger = { warn } as never;

  expect(subject.matchEventFilters(payload, lookahead, logger)).toBe(false);
  expect(subject.matchEventFilters(payload, lookahead, logger)).toBe(false);
  expect(warn).toHaveBeenCalledTimes(1);
});

test('matchEventFilters: a backtracking-prone regex stays fast', () => {
  const payload = { name: `${'a'.repeat(50_000)}!` } as never;
  const startedAt = performance.now();
  expect(
    subject.matchEventFilters(payload, [
      { name: 'name', operator: 'regex', value: ['(a+)+$'] },
    ] as never)
  ).toBe(false);
  expect(performance.now() - startedAt).toBeLessThan(250);
});

const FILTERS_FOR_A_PROFILE = [
  ['is', 'true'],
  ['isNot', 'false'],
  ['isNotNull'],
];
const FILTERS_FOR_NO_PROFILE = [['is', 'false'], ['isNot', 'true'], ['isNull']];

test.each([
  ['a profile id', 'p1', 'd1', FILTERS_FOR_A_PROFILE],
  ['a profile id and no device id', 'p1', '', FILTERS_FOR_A_PROFILE],
  ['the device id as profile id', 'd1', 'd1', FILTERS_FOR_NO_PROFILE],
  ['an empty profile id', '', 'd1', FILTERS_FOR_NO_PROFILE],
  ['neither id', '', '', FILTERS_FOR_NO_PROFILE],
])('matchEventFilters: has_profile on an event with %s', (_label, profileId, deviceId, expected) => {
  const matching = [...FILTERS_FOR_A_PROFILE, ...FILTERS_FOR_NO_PROFILE].filter(
    ([operator, ...value]) =>
      subject.matchEventFilters({ profileId, deviceId } as never, [
        { name: 'has_profile', operator, value } as never,
      ])
  );
  expect(matching).toEqual(expected);
});

const UNFILLED_VALUES = [[], [''], ['  '], [null], ['/a', '']];

test.each(
  UNFILLED_VALUES
)('matchEvent: an exclude rule with the unfilled filter value %p excludes nothing', (...value) => {
  const payload = { name: 'click', path: '/a', country: 'SE' } as never;
  const filled = { name: 'country', operator: 'is', value: ['SE'] };
  const unfilled = { name: 'path', operator: 'contains', value };
  const excludeRule = (filters: unknown[]) =>
    ({ type: 'event', name: 'click', segment: 'event', filters }) as never;

  expect(subject.matchEvent(payload, excludeRule([unfilled]))).toBe(false);
  expect(subject.matchEvent(payload, excludeRule([filled, unfilled]))).toBe(
    false
  );
  expect(subject.matchEvent(payload, excludeRule([filled]))).toBe(true);
});

test('matchEvent: an exclude rule without filters or with a null operator still excludes', () => {
  const payload = { name: 'click' } as never;
  const isNull = { name: 'country', operator: 'isNull', value: [] };
  for (const filters of [[], [isNull]]) {
    const rule = { type: 'event', name: 'click', segment: 'event', filters };
    expect(subject.matchEvent(payload, rule as never)).toBe(true);
  }
});

test('matchEvent: a notification rule ignores an unfilled filter and checks the others', () => {
  const payload = { name: 'click', country: 'SE' } as never;
  const rule = (country: string) =>
    ({
      name: 'click',
      segment: 'event',
      filters: [
        { name: 'path', operator: 'is', value: [] },
        { name: 'country', operator: 'is', value: [country] },
      ],
    }) as never;
  expect(subject.matchEvent(payload, rule('SE'))).toBe(true);
  expect(subject.matchEvent(payload, rule('US'))).toBe(false);
});

test.each([
  ['referrer_name', 'referrerName'],
  ['referrer_type', 'referrerType'],
  ['os_version', 'osVersion'],
  ['browser_version', 'browserVersion'],
  ['sdk_name', 'sdkName'],
  ['sdk_version', 'sdkVersion'],
  ['device_id', 'deviceId'],
  ['profile_id', 'profileId'],
  ['session_id', 'sessionId'],
])('matchEventFilters: every operator reads %s off the event', (column, field) => {
  const matchingOperators = (name: string) =>
    OPERATORS.filter((operator) =>
      subject.matchEventFilters({ [field]: '3' } as never, [
        { name, operator, value: ['3'] } as never,
      ])
    );
  const expected = [
    'is',
    'contains',
    'startsWith',
    'endsWith',
    'regex',
    'isNotNull',
    'gte',
    'lte',
  ];
  expect(matchingOperators(column)).toEqual(expected as never);
  expect(matchingOperators(field)).toEqual(expected as never);
});

const matches = (property: unknown, operator: string, ...value: unknown[]) =>
  subject.matchEventFilters({ properties: { key: property } } as never, [
    { name: 'properties.key', operator, value } as never,
  ]);

const OPERATORS = [
  'is',
  'isNot',
  'contains',
  'doesNotContain',
  'startsWith',
  'endsWith',
  'regex',
  'isNull',
  'isNotNull',
  'gt',
  'gte',
  'lt',
  'lte',
] as const;

// Operators that match when the filter value is '3'.
test.each([
  [
    '3',
    [
      'is',
      'contains',
      'startsWith',
      'endsWith',
      'regex',
      'isNotNull',
      'gte',
      'lte',
    ],
  ],
  [
    3,
    [
      'is',
      'contains',
      'startsWith',
      'endsWith',
      'regex',
      'isNotNull',
      'gte',
      'lte',
    ],
  ],
  [4, ['isNot', 'doesNotContain', 'isNotNull', 'gt', 'gte']],
  [0, ['isNot', 'doesNotContain', 'isNotNull', 'lt', 'lte']],
  [-2.5, ['isNot', 'doesNotContain', 'isNotNull', 'lt', 'lte']],
  ['abc', ['isNot', 'doesNotContain', 'isNotNull']],
  [true, ['isNot', 'doesNotContain', 'isNotNull']],
  [false, ['isNot', 'doesNotContain', 'isNotNull']],
  ['', ['isNot', 'doesNotContain', 'isNull']],
  [null, ['isNot', 'doesNotContain', 'isNull']],
  [undefined, ['isNot', 'doesNotContain', 'isNull']],
  [[3], ['isNot', 'doesNotContain', 'isNull']],
  [{ nested: 3 }, ['isNot', 'doesNotContain', 'isNull']],
])('matchEventFilters: property %p against "3"', (property, expected) => {
  expect(
    OPERATORS.filter((operator) => matches(property, operator, '3'))
  ).toEqual(expected as never);
});

const matchesNull = (payload: unknown, name: string) =>
  (['isNull', 'isNotNull'] as const).filter((operator) =>
    subject.matchEventFilters(payload as never, [{ name, operator, value: [] }])
  );

test.each([
  ['null', null, 'isNull'],
  ['missing', undefined, 'isNull'],
  ['empty text', '', 'isNull'],
  ['blank text', '  ', 'isNull'],
  ['0', 0, 'isNotNull'],
  ['false', false, 'isNotNull'],
  ['text', 'SAVE10', 'isNotNull'],
  ['an object', { code: 'X' }, 'isNull'],
  ['an array', ['X'], 'isNull'],
  ['an object sent as JSON text', '{"code":"X"}', 'isNull'],
])('matchEventFilters: a property that is %s matches only its null operator', (_label, property, expected) => {
  expect(
    matchesNull({ properties: { key: property } }, 'properties.key')
  ).toEqual([expected as 'isNull']);
});

test('matchEventFilters: null operators read nested properties, nested or already flattened', () => {
  const nested = { properties: { cart: { coupon: 'X', note: null } } };
  const flattened = { properties: { 'cart.coupon': 'X' } };
  expect(matchesNull(nested, 'properties.cart.coupon')).toEqual(['isNotNull']);
  expect(matchesNull(flattened, 'properties.cart.coupon')).toEqual([
    'isNotNull',
  ]);
  expect(matchesNull(nested, 'properties.cart.note')).toEqual(['isNull']);
  expect(matchesNull(nested, 'properties.missing.coupon')).toEqual(['isNull']);
});

test('matchEventFilters: null operators read event fields by column or payload name', () => {
  const payload = {
    country: undefined,
    city: '',
    os: 'iOS',
    referrerName: 'Google',
    duration: 0,
    createdAt: new Date(),
  };
  for (const name of ['country', 'city', 'region', 'revenue', 'os_version']) {
    expect(matchesNull(payload, name)).toEqual(['isNull']);
  }
  for (const name of [
    'os',
    'referrer_name',
    'referrerName',
    'duration',
    'created_at',
  ]) {
    expect(matchesNull(payload, name)).toEqual(['isNotNull']);
  }
});

test.each([
  'profile.email',
  'profile.properties.plan',
  'group.name',
  'session.duration',
  'properties.items.*.id',
  'unknown_field',
])('matchEventFilters: neither null operator matches %s, which the event cannot answer', (name) => {
  expect(matchesNull({ properties: {} }, name)).toEqual([]);
});

test('matchEventFilters: a null filter still combines with the other filters', () => {
  const filters = [
    { name: 'country', operator: 'isNull', value: [] },
    { name: 'path', operator: 'is', value: ['/a'] },
  ] as never;
  expect(subject.matchEventFilters({ path: '/a' } as never, filters)).toBe(
    true
  );
  expect(subject.matchEventFilters({ path: '/b' } as never, filters)).toBe(
    false
  );
});

test('matchEventFilters: numbers compare as numbers whichever side is text', () => {
  expect(matches(3, 'is', 3)).toBe(true);
  expect(matches('3', 'is', 3)).toBe(true);
  expect(matches(3, 'is', '3.0')).toBe(true);
  expect(matches(3, 'isNot', '3.0')).toBe(false);
  expect(matches(3, 'is', '1', '3')).toBe(true);
  expect(matches(3, 'isNot', '1', '3')).toBe(false);
  expect(matches(10, 'gt', '9')).toBe(true);
  expect(matches('10', 'gt', 9)).toBe(true);
});

test('matchEventFilters: two texts are compared as text', () => {
  expect(matches('3.0', 'is', '3')).toBe(false);
  expect(matches(' SE ', 'is', 'SE')).toBe(true);
  expect(matches('SE', 'is', 'se')).toBe(false);
});

test('matchEventFilters: a missing or non-numeric side never becomes 0', () => {
  for (const property of [undefined, null, '', 'abc', true, [], {}]) {
    expect(matches(property, 'lt', '10')).toBe(false);
    expect(matches(property, 'gte', '0')).toBe(false);
    expect(matches(property, 'gt', '-1')).toBe(false);
    expect(matches(property, 'is', 0)).toBe(false);
  }
  for (const filterValue of ['', 'abc', null, false]) {
    expect(matches(1, 'gt', filterValue)).toBe(false);
    expect(matches(-1, 'lt', filterValue)).toBe(false);
  }
});

test('matchEventFilters: booleans match their text', () => {
  expect(matches(true, 'is', 'true')).toBe(true);
  expect(matches(true, 'is', true)).toBe(true);
  expect(matches(false, 'isNot', 'true')).toBe(true);
});

test('matchEventFilters: reads revenue and duration off the event itself', () => {
  const payload = { revenue: 99.5, duration: 0 } as never;
  const filter = (name: string, operator: string, value: string) =>
    [{ name, operator, value: [value] }] as never;
  expect(
    subject.matchEventFilters(payload, filter('revenue', 'gt', '99'))
  ).toBe(true);
  expect(
    subject.matchEventFilters(payload, filter('duration', 'gt', '30'))
  ).toBe(false);
  expect(
    subject.matchEventFilters(payload, filter('duration', 'is', '0'))
  ).toBe(true);
});

test('matchEvent: a filter that throws does not match and is logged', () => {
  const error = mock(() => undefined);
  const payload = { name: 'click', projectId: 'proj_1' } as never;
  const broken = {
    name: '*',
    filters: [{ name: 'path', operator: 'is', value: null }],
  } as never;

  expect(subject.matchEvent(payload, broken, { error } as never)).toBe(false);
  expect(subject.matchEvent(payload, broken)).toBe(false);
  expect(error).toHaveBeenCalledTimes(1);
});

test('getHasFunnelRules / getFunnelRules split on config.type', () => {
  const rules = [
    makeRule({ id: 'r1', config: { type: 'events', events: [] } }),
    makeRule({ id: 'r2', config: { type: 'funnel', events: [] } }),
  ] as never;
  expect(subject.getHasFunnelRules(rules)).toBe(true);
  expect(subject.getFunnelRules(rules)).toHaveLength(1);
  expect(subject.getHasFunnelRules([makeRule({ id: 'r3' })] as never)).toBe(
    false
  );
});

test('notificationTemplateEvent falls back to a default when no template is set', () => {
  const rule = makeRule({ id: 'r1', template: null });
  const result = subject.notificationTemplateEvent({
    payload: { name: 'click' } as never,
    rule: rule as never,
  });
  expect(result).toBe('You received a new "click" event');
});

test('notificationTemplateEvent substitutes $EVENT_NAME, $RULE_NAME and {{path}} placeholders', () => {
  const rule = makeRule({
    id: 'r1',
    name: 'My Rule',
    template: '$RULE_NAME saw $EVENT_NAME from {{properties.country}}',
  });
  const result = subject.notificationTemplateEvent({
    payload: { name: 'click', properties: { country: 'SE' } } as never,
    rule: rule as never,
  });
  expect(result).toBe('My Rule saw click from SE');
});

test('notificationTemplateFunnel joins matched event names with an arrow', () => {
  const rule = makeRule({ id: 'r1', template: null });
  const result = subject.notificationTemplateFunnel({
    events: [{ name: 'view' }, { name: 'checkout' }] as never,
    rule: rule as never,
  });
  expect(result).toBe('Funnel "Rule" completed');
});

test('notificationTemplateFunnel fills placeholders from the last event', () => {
  const rule = makeRule({
    id: 'r1',
    name: 'Signup',
    template:
      '$RULE_NAME/{{rule_name}}: $EVENT_NAME, {{name}} from {{country}} on {{properties.plan.tier}}',
  });
  const result = subject.notificationTemplateFunnel({
    events: [
      {
        name: 'view',
        country: 'US',
        properties: { 'plan.tier': 'free' },
      },
      {
        name: 'checkout',
        country: 'SE',
        properties: { 'plan.tier': 'pro' },
      },
    ] as never,
    rule: rule as never,
  });
  expect(result).toBe(
    'Signup/Signup: view -> checkout, checkout from SE on pro'
  );
});

test('notificationTemplateFunnel keeps the placeholder when the last event has no value', () => {
  const rule = makeRule({ id: 'r1', template: 'Visitor from {{city}}' });
  const result = subject.notificationTemplateFunnel({
    events: [
      { name: 'view', city: 'Stockholm' },
      { name: 'checkout' },
    ] as never,
    rule: rule as never,
  });
  expect(result).toBe('Visitor from {{city}}');
});

test('templates show zero and false values', () => {
  const rule = makeRule({
    id: 'r1',
    template: '{{revenue}} {{properties.trial}} {{properties.seats}}',
  });
  const event = {
    name: 'checkout',
    revenue: 0,
    properties: { trial: false, seats: '' },
  } as never;
  const expected = '0 false {{properties.seats}}';

  expect(
    subject.notificationTemplateEvent({ payload: event, rule: rule as never })
  ).toBe(expected);
  expect(
    subject.notificationTemplateFunnel({ events: [event], rule: rule as never })
  ).toBe(expected);
});

test('templates read property keys that contain a brace', () => {
  const rule = makeRule({ id: 'r1', template: '{{properties.a{b}} {{{' });
  const event = { name: 'checkout', properties: { 'a{b': 'yes' } } as never;

  expect(
    subject.notificationTemplateFunnel({ events: [event], rule: rule as never })
  ).toBe('yes {{{');
});

test('templates insert event text literally', () => {
  const rule = makeRule({
    id: 'r1',
    template: '$EVENT_NAME on {{path}} in {{city}}',
  });
  const event = {
    name: 'view {{country}}',
    path: "/$&/$'/{{country}}",
    city: '$RULE_NAME',
    country: 'SE',
  } as never;
  const expected = "view {{country}} on /$&/$'/{{country}} in $RULE_NAME";

  expect(
    subject.notificationTemplateEvent({ payload: event, rule: rule as never })
  ).toBe(expected);
  expect(
    subject.notificationTemplateFunnel({ events: [event], rule: rule as never })
  ).toBe(expected);
});

test('a funnel completed in a session reads placeholders from its last step, whatever order the events come in', async () => {
  const { checkNotificationRulesForSessionEnd } = await import(
    './src/notification-dispatch'
  );
  ruleStore.set(
    'rule_1',
    makeRule({
      id: 'rule_1',
      sendToEmail: true,
      template: '$EVENT_NAME from {{country}}',
      config: {
        type: 'funnel',
        events: [
          { name: 'view', filters: [] },
          { name: 'checkout', filters: [] },
        ] as never,
      },
    })
  );
  const add = mock(async (_job: { notification: { title: string } }) => null);
  const sessionEvent = (name: string, country: string, second: number) => ({
    name,
    country,
    projectId: 'proj_1',
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, second)),
  });

  await checkNotificationRulesForSessionEnd(
    {
      ...deps,
      db: {
        notificationRule,
        project: { findUnique: async () => ({ name: 'Project' }) },
      },
      queues: { notification: { sendNotification: { add } } },
    } as never,
    [
      sessionEvent('session_end', 'NO', 3),
      sessionEvent('checkout', 'S\u0000E', 2),
      sessionEvent('view', 'US', 1),
    ] as never
  );

  expect(add).toHaveBeenCalledTimes(1);
  expect(add.mock.calls[0]?.[0].notification.title).toBe(
    'view -> checkout from SE'
  );
});

test('listNotificationRules merges the app/email pseudo-integrations onto real ones', async () => {
  ruleStore.set(
    'rule_1',
    makeRule({
      id: 'rule_1',
      sendToApp: true,
      sendToEmail: false,
      integrations: [{ id: 'slack_1' }],
    })
  );

  const result = await subject.listNotificationRules(deps, 'proj_1');

  expect(result).toHaveLength(1);
  expect(result[0]?.integrations.map((i) => i.id)).toEqual(['app', 'slack_1']);
});

test('listNotificationRules returns no credential values from the attached integrations', async () => {
  ruleStore.set(
    'rule_1',
    makeRule({
      id: 'rule_1',
      integrations: [
        {
          id: 'slack_1',
          name: 'Slack',
          config: {
            type: 'slack',
            access_token: 'xoxb-secret',
            incoming_webhook: { url: 'https://hooks.slack.com/T/B/secret' },
          },
        } as never,
        {
          id: 'hook_1',
          name: 'Hook',
          config: {
            type: 'webhook',
            url: 'https://example.com/hook',
            headers: { Authorization: 'Bearer very-secret' },
          },
        } as never,
      ],
    })
  );

  const result = await subject.listNotificationRules(deps, 'proj_1');
  const serialized = JSON.stringify(result);

  expect(serialized).not.toContain('xoxb-secret');
  expect(serialized).not.toContain('/T/B/secret');
  expect(serialized).not.toContain('very-secret');
  // What the rule card reads survives.
  expect(result[0]?.integrations.map((i) => i.id)).toEqual([
    'slack_1',
    'hook_1',
  ]);
  expect(result[0]?.integrations[1]).toMatchObject({
    name: 'Hook',
    config: { type: 'webhook', headers: { Authorization: '' } },
  });
});

test('createOrUpdateNotificationRule rejects an integration from another project', async () => {
  integrationStore.set('slack_1', {
    id: 'slack_1',
    projectId: 'proj_other',
    organizationId: 'org_1',
    config: { type: 'slack' },
  });

  await expect(
    subject.createOrUpdateNotificationRule(deps, {
      name: 'Rule',
      config: { type: 'events', events: [] },
      integrations: ['slack_1'],
      sendToApp: false,
      sendToEmail: false,
      projectId: 'proj_1',
    })
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

test('createOrUpdateNotificationRule rejects an export-only integration', async () => {
  integrationStore.set('s3_1', {
    id: 's3_1',
    projectId: 'proj_1',
    organizationId: 'org_1',
    config: { type: 's3_export' },
  });

  await expect(
    subject.createOrUpdateNotificationRule(deps, {
      name: 'Rule',
      config: { type: 'events', events: [] },
      integrations: ['s3_1'],
      sendToApp: false,
      sendToEmail: false,
      projectId: 'proj_1',
    })
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
});

test('createOrUpdateNotificationRule rejects a regex filter RE2 cannot compile', async () => {
  notificationRule.create.mockClear();
  await expect(
    subject.createOrUpdateNotificationRule(deps, {
      name: 'Rule',
      config: {
        type: 'events',
        events: [
          {
            name: 'screen_view',
            segment: 'event',
            filters: [
              {
                name: 'path',
                operator: 'regex',
                value: ['(a)\\1'],
              },
            ],
          },
        ],
      } as never,
      integrations: ['app'],
      sendToApp: true,
      sendToEmail: false,
      projectId: 'proj_1',
    })
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  expect(notificationRule.create).not.toHaveBeenCalled();
});

test('createOrUpdateNotificationRule creates a new rule when id is absent', async () => {
  const created = await subject.createOrUpdateNotificationRule(deps, {
    name: 'Rule',
    config: { type: 'events', events: [] },
    integrations: ['app'],
    sendToApp: true,
    sendToEmail: false,
    projectId: 'proj_1',
  });

  expect(created).toMatchObject({ name: 'Rule', sendToApp: true });
  expect(notificationRule.create).toHaveBeenCalledTimes(1);
});

test('deleteNotificationRule removes the row', async () => {
  ruleStore.set('rule_1', makeRule({ id: 'rule_1' }));
  await subject.deleteNotificationRule(deps, 'rule_1');
  expect(ruleStore.has('rule_1')).toBe(false);
});

test('deliverNotification publishes the app pseudo-integration instead of enqueuing an email or plugin', async () => {
  await subject.deliverNotification(deps, {
    projectId: 'proj_1',
    title: 'Hello',
    message: 'World',
    sendToApp: true,
  } as never);

  expect(publishedEvents).toEqual([
    {
      channel: 'notification',
      type: 'created',
      event: {
        projectId: 'proj_1',
        title: 'Hello',
        message: 'World',
        sendToApp: true,
      },
    },
  ]);
});

test('deliverNotification emails only the members who can open the project', async () => {
  await subject.deliverNotification(deps, {
    projectId: 'proj_1',
    title: 'Hello',
    message: 'World',
    sendToApp: false,
    sendToEmail: true,
  } as never);

  expect(member.findMany).toHaveBeenCalled();
  expect(sentEmails).toEqual([
    { to: 'all@example.com', template: 'notification-rule' },
    { to: 'this@example.com', template: 'notification-rule' },
  ]);
});
