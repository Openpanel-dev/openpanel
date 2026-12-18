import { beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test';

const executeTemplate = mock(() => Promise.resolve({ transformed: true }));
const validateTemplate = mock(() => ({ valid: true }));
const postWebhook = mock(() =>
  Promise.resolve({ ok: true, status: 200, retryable: false })
);

mock.module('../../../shared/js-runtime', () => ({
  execute: executeTemplate,
  validate: validateTemplate,
}));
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

const javascriptConfig = {
  type: 'webhook',
  url: 'https://example.com/hook',
  headers: {},
  mode: 'javascript',
  javascriptTemplate: '(payload) => payload',
} as const;

const messageConfig = { ...javascriptConfig, mode: 'message' } as const;

const deliverArgs = {
  notification: { title: 'Title', message: 'Message' },
  payload: { type: 'event', event: { name: 'purchase' } },
} as const;

describe('webhook javascript payload', () => {
  beforeEach(() => {
    executeTemplate.mockClear();
    validateTemplate.mockClear();
    postWebhook.mockClear();
  });

  it('fails a javascript delivery without running the template or sending', async () => {
    const delivery = webhook.notification?.deliver({
      ...deliverArgs,
      config: javascriptConfig,
    });

    await expect(delivery).rejects.toMatchObject({
      name: 'ProviderError',
      message: registry.JAVASCRIPT_PAYLOAD_UNAVAILABLE_ERROR,
      retryable: false,
    });
    expect(executeTemplate).not.toHaveBeenCalled();
    expect(postWebhook).not.toHaveBeenCalled();
  });

  it('still delivers the message body in message mode', async () => {
    await webhook.notification?.deliver({
      ...deliverArgs,
      config: messageConfig,
    });

    expect(postWebhook).toHaveBeenCalledTimes(1);
    expect(postWebhook).toHaveBeenCalledWith(
      expect.anything(),
      'https://example.com/hook',
      { title: 'Title', message: 'Message' },
      {}
    );
    expect(executeTemplate).not.toHaveBeenCalled();
  });

  it('rejects saving a javascript config', () => {
    expect(webhook.validateConfig?.(javascriptConfig)).toEqual({
      valid: false,
      error: registry.JAVASCRIPT_PAYLOAD_UNAVAILABLE_ERROR,
    });
    expect(validateTemplate).not.toHaveBeenCalled();
  });

  it('accepts a message config', () => {
    expect(webhook.validateConfig?.(messageConfig)).toEqual({ valid: true });
  });
});
