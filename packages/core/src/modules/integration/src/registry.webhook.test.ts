import { beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test';

const realTemplates = await import('../../../shared/payload-template');
const evaluatePayloadTemplate = mock(realTemplates.evaluatePayloadTemplate);
mock.module('../../../shared/payload-template', () => ({
  ...realTemplates,
  evaluatePayloadTemplate,
}));
const postWebhook = mock(() =>
  Promise.resolve({ ok: true, status: 200, retryable: false })
);
const realFetcher = await import('../../../clients/integrations/fetcher');
mock.module('../../../clients/integrations/fetcher', () => ({
  ...realFetcher,
  postWebhook,
}));

let registry: typeof import('./registry');
let webhook: ReturnType<typeof registry.getServerIntegration<'webhook'>>;
beforeAll(async () => {
  registry = await import('./registry');
  webhook = registry.getServerIntegration('webhook');
});

const baseConfig = {
  type: 'webhook',
  url: 'https://example.com/hook',
  headers: { authorization: 'Bearer abc' },
} as const;

const messageConfig = { ...baseConfig, mode: 'message' } as const;
const rawConfig = { ...baseConfig, mode: 'raw' } as const;
const javascriptConfig = {
  ...baseConfig,
  mode: 'javascript',
  javascriptTemplate: '(payload) => payload',
} as const;
const jsonataConfig = (jsonataTemplate: string) =>
  ({ ...baseConfig, mode: 'jsonata', jsonataTemplate }) as const;

const event = {
  name: 'purchase',
  profileId: 'usr_1',
  properties: { value: 9 },
};
const eventPayload = { type: 'event', event } as const;
const funnelPayload = {
  type: 'funnel',
  funnel: [{ name: 'view' }, { name: 'purchase' }],
} as const;
const notification = { title: 'Title', message: 'Message' };

function deliver(
  config: Parameters<
    NonNullable<typeof webhook.notification>['deliver']
  >[0]['config'],
  payload: typeof eventPayload | typeof funnelPayload = eventPayload
) {
  return webhook.notification?.deliver({ config, notification, payload });
}

function sentRequest() {
  const [, url, body, headers] = postWebhook.mock.calls[0] as unknown as [
    unknown,
    string,
    unknown,
    Record<string, string>,
  ];
  return { url, body, headers, calls: postWebhook.mock.calls.length };
}

function sentBody(): unknown {
  return sentRequest().body;
}

beforeEach(() => {
  evaluatePayloadTemplate.mockClear();
  postWebhook.mockClear();
});

describe('webhook delivery', () => {
  it('posts once to the configured url with its headers', async () => {
    await deliver(rawConfig);
    expect(sentRequest()).toMatchObject({
      url: 'https://example.com/hook',
      headers: { authorization: 'Bearer abc' },
      calls: 1,
    });
  });

  it('sends the title and message in message mode', async () => {
    await deliver(messageConfig);
    expect(sentBody()).toEqual(notification);
    expect(evaluatePayloadTemplate).not.toHaveBeenCalled();
  });

  it('sends the notification payload unchanged in raw mode', async () => {
    await deliver(rawConfig);
    expect(sentBody()).toEqual(eventPayload);
    expect(evaluatePayloadTemplate).not.toHaveBeenCalled();
  });

  it('sends what the expression builds from the event in jsonata mode', async () => {
    await deliver(
      jsonataConfig(
        '{ "event": name, "user": profileId, "value": properties.value }'
      )
    );
    expect(sentBody()).toEqual({ event: 'purchase', user: 'usr_1', value: 9 });
    expect(evaluatePayloadTemplate).toHaveBeenCalledTimes(1);
  });

  it('evaluates a funnel expression against its events in order', async () => {
    await deliver(jsonataConfig('{ "steps": name }'), funnelPayload);
    expect(sentBody()).toEqual({ steps: ['view', 'purchase'] });
  });

  it('fails without sending when the expression returns nothing', async () => {
    await expect(deliver(jsonataConfig('missing'))).rejects.toMatchObject({
      name: 'ProviderError',
      message: registry.JSONATA_PAYLOAD_EMPTY_ERROR,
      retryable: false,
    });
    expect(postWebhook).not.toHaveBeenCalled();
  });

  it('fails without sending when the expression errors', async () => {
    await expect(
      deliver(jsonataConfig('$error("bad input")'))
    ).rejects.toMatchObject({
      name: 'ProviderError',
      message: 'bad input (at character 7)',
      retryable: false,
    });
    expect(postWebhook).not.toHaveBeenCalled();
  });

  it('fails a javascript delivery without running the template or sending', async () => {
    await expect(deliver(javascriptConfig)).rejects.toMatchObject({
      name: 'ProviderError',
      message: registry.JAVASCRIPT_PAYLOAD_UNAVAILABLE_ERROR,
      retryable: false,
    });
    expect(evaluatePayloadTemplate).not.toHaveBeenCalled();
    expect(postWebhook).not.toHaveBeenCalled();
  });
});

describe('webhook config validation', () => {
  it.each([messageConfig, rawConfig])('accepts %p', (config) => {
    expect(webhook.validateConfig?.(config)).toEqual({ valid: true });
  });

  it('accepts a valid jsonata expression', () => {
    expect(
      webhook.validateConfig?.(jsonataConfig('{ "event": name }'))
    ).toEqual({ valid: true });
  });

  it('rejects a jsonata syntax error with its position', () => {
    expect(webhook.validateConfig?.(jsonataConfig('{ "event": '))).toEqual({
      valid: false,
      error:
        'Invalid JSONata expression: Expected "}" before end of expression (at character 11)',
    });
  });

  it('rejects an empty jsonata expression', () => {
    expect(webhook.validateConfig?.(jsonataConfig('  '))).toMatchObject({
      valid: false,
    });
  });

  it('rejects an expression past the length limit', () => {
    expect(
      webhook.validateConfig?.(jsonataConfig(`"${'x'.repeat(10_000)}"`))
    ).toMatchObject({
      valid: false,
      error: expect.stringContaining('at most'),
    });
  });

  it('rejects saving a javascript config', () => {
    expect(webhook.validateConfig?.(javascriptConfig)).toEqual({
      valid: false,
      error: registry.JAVASCRIPT_PAYLOAD_UNAVAILABLE_ERROR,
    });
  });
});
