import {
  type EncryptionKey,
  encryptCredential,
} from '@openpanel/shared/server';
import {
  sendDiscordNotification,
  sendTestDiscordNotification,
} from '../../../clients/integrations/discord';
import {
  postWebhook,
  type WebhookResult,
} from '../../../clients/integrations/fetcher';
import { ProviderError } from '../../../clients/provider-error';
import type { CoreConfig } from '../../../config';
import {
  evaluatePayloadTemplate,
  PayloadTemplateError,
  validatePayloadTemplate,
} from '../../../shared/payload-template';
import {
  type IIntegrationConfig,
  type IWebhookConfig,
  looksEncrypted,
  WEBHOOK_JSONATA_TEMPLATE_MAX_LENGTH,
  WEBHOOK_JSONATA_TEMPLATE_REQUIRED_ERROR,
} from '../integration.constants';
import {
  createGCSAdapter,
  createS3Adapter,
  type IObjectStoreAdapter,
} from './object-store';
import { safeWebhookFetcher } from './safe-fetcher';
import { sendSlackNotification } from './slack';

export const JAVASCRIPT_PAYLOAD_UNAVAILABLE_ERROR =
  'JavaScript payloads are not available. Switch the webhook to Raw event or Custom (JSONata).';

export const JSONATA_PAYLOAD_EMPTY_ERROR =
  'The custom payload expression returned nothing';

/** Narrow the integration config union to one `type`. */
export type ConfigOf<T extends IIntegrationConfig['type']> = Extract<
  IIntegrationConfig,
  { type: T }
>;

/**
 * Structural mirror of @openpanel/db `INotificationPayload`, kept local so the
 * integrations package needn't depend on db. The worker passes the real,
 * fully-typed payload — it's assignable to this looser shape.
 */
export type INotificationDeliverPayload =
  | { type: 'event'; event: unknown }
  | { type: 'funnel'; funnel: unknown };

export interface INotificationDeliverArgs<
  T extends IIntegrationConfig['type'],
> {
  config: ConfigOf<T>;
  notification: { title: string; message: string };
  payload: INotificationDeliverPayload;
}

/**
 * Server-side behavior for one integration type. Capability slots are optional;
 * the core descriptor's `kinds` declares which are present. The `satisfies
 * Record` below makes a missing entry a compile error.
 */
export interface IServerIntegration<T extends IIntegrationConfig['type']> {
  type: T;
  // Notification sink (delivered when a notification rule matches).
  notification?: {
    deliver(args: INotificationDeliverArgs<T>): Promise<unknown> | unknown;
  };
  export?: {
    createAdapter(
      config: ConfigOf<T>,
      coreConfig: CoreConfig
    ): IObjectStoreAdapter;
  };
  // Optional synchronous config validation run before persisting. Returning
  // invalid rejects the create/update.
  validateConfig?(config: ConfigOf<T>): { valid: boolean; error?: string };
  // Optional pre-save connection test (used by the generic tRPC procedure).
  testConnection?(
    config: ConfigOf<T>,
    coreConfig: CoreConfig
  ): Promise<{ success: boolean; error?: string }>;
  /**
   * Config values that must never travel back to a client. ONE declaration
   * drives everything we do with a secret — redact on read, carry the stored
   * value over when an update submits a blank, encrypt at rest, reject a
   * replayed ciphertext — so they can never drift apart as integrations are
   * added.
   */
  secretFields?: readonly IConfigSecret<ConfigOf<T>>[];
}

/**
 * `keyof` over a union yields only the shared keys, which would drop
 * `secretAccessKey` (it lives on just one arm of the S3 auth-mode union).
 * Distributing keeps every arm's keys while still catching a typo.
 */
type AllConfigKeys<T> = T extends unknown ? keyof T : never;

/** A top-level key, or a dotted path whose first segment is a real key. */
type SecretPath<C> =
  | Extract<AllConfigKeys<C>, string>
  | `${Extract<AllConfigKeys<C>, string>}.${string}`;

export interface IConfigSecret<C> {
  path: SecretPath<C>;
  /**
   * Also encrypt at rest, and reject the value if it arrives already encrypted
   * (a replay).
   *
   * Only for values whose readers decrypt at use. The object-store adapters
   * do; the notification senders read `config.url` / `config.headers` /
   * `incoming_webhook.url` raw, so those are redact-only until they decrypt
   * too (which needs a backfill of the existing plaintext rows).
   */
  encrypted?: boolean;
  /**
   * The value is a Record<string, string> whose VALUES are secret — webhook
   * auth headers. Keys stay visible so the form can still show which headers
   * are set, and carry-over is per key.
   */
  record?: boolean;
  /**
   * The config value that receives this secret. The stored secret is carried
   * over only while that value is unchanged: otherwise an edit could point a
   * credential the editor never saw at a destination they control.
   */
  boundTo?: SecretPath<C>;
}

/**
 * A delivery that the destination did not accept is a `ProviderError`, carrying
 * the `retryable` the transport already classified. Returning the failed result
 * instead is what let a 500 from a customer's webhook report as a delivered
 * notification.
 */
async function deliverWebhook(
  provider: string,
  send: Promise<WebhookResult>
): Promise<WebhookResult> {
  const result = await send;
  if (!result.ok) {
    throw new ProviderError(provider, `${provider} webhook delivery failed`, {
      status: result.status,
      retryable: result.retryable,
    });
  }
  return result;
}

const slackServer: IServerIntegration<'slack'> = {
  type: 'slack',
  // The bot token and the incoming-webhook URL are both bearer credentials for
  // the customer's Slack workspace. Redact-only: the worker reads them raw, and
  // nothing round-trips them (the OAuth callback rewrites the whole config), so
  // there is no carry-over to worry about.
  secretFields: [{ path: 'access_token' }, { path: 'incoming_webhook.url' }],
  notification: {
    deliver: ({ config, notification }) =>
      deliverWebhook(
        'slack',
        sendSlackNotification({
          fetcher: safeWebhookFetcher,
          webhookUrl: config.incoming_webhook.url,
          message: [`🔔 *${notification.title}*`, notification.message].join(
            '\n'
          ),
        })
      ),
  },
};

const discordServer: IServerIntegration<'discord'> = {
  type: 'discord',
  // The webhook URL is the credential: anyone holding it can post to the
  // channel. Redact-only, the sender reads it raw.
  secretFields: [{ path: 'url' }],
  testConnection: async (config) => {
    const res = await sendTestDiscordNotification(
      config.url,
      safeWebhookFetcher
    );
    return res.ok
      ? { success: true }
      : { success: false, error: 'Failed to send test notification' };
  },
  notification: {
    deliver: ({ config, notification }) =>
      deliverWebhook(
        'discord',
        sendDiscordNotification({
          fetcher: safeWebhookFetcher,
          webhookUrl: config.url,
          message: [`🔔 **${notification.title}**`, notification.message].join(
            '\n'
          ),
        })
      ),
  },
};

/** What a custom payload's expression reads: the event itself, or the funnel's events in order. */
function payloadTemplateInput(payload: INotificationDeliverPayload): unknown {
  return payload.type === 'event' ? payload.event : payload.funnel;
}

export function validateJsonataTemplate(
  expression: string
): { valid: true } | { valid: false; error: string } {
  if (expression.trim() === '') {
    return { valid: false, error: WEBHOOK_JSONATA_TEMPLATE_REQUIRED_ERROR };
  }
  if (expression.length > WEBHOOK_JSONATA_TEMPLATE_MAX_LENGTH) {
    return {
      valid: false,
      error: `The expression can be at most ${WEBHOOK_JSONATA_TEMPLATE_MAX_LENGTH} characters`,
    };
  }
  const parsed = validatePayloadTemplate(expression);
  return parsed.valid
    ? parsed
    : { valid: false, error: `Invalid JSONata expression: ${parsed.error}` };
}

function validateWebhookConfig(config: IWebhookConfig): {
  valid: boolean;
  error?: string;
} {
  if (config.mode === 'javascript') {
    return { valid: false, error: JAVASCRIPT_PAYLOAD_UNAVAILABLE_ERROR };
  }
  if (config.mode === 'jsonata') {
    return validateJsonataTemplate(config.jsonataTemplate ?? '');
  }
  return { valid: true };
}

/**
 * Evaluates a custom payload. A failing expression fails the same way on
 * every retry, so it is a permanent refusal.
 */
export async function renderJsonataPayload(
  expression: string,
  payload: INotificationDeliverPayload
): Promise<unknown> {
  try {
    const body = await evaluatePayloadTemplate(
      expression,
      payloadTemplateInput(payload)
    );
    if (body === undefined) {
      throw new PayloadTemplateError(JSONATA_PAYLOAD_EMPTY_ERROR);
    }
    return body;
  } catch (error) {
    if (error instanceof PayloadTemplateError) {
      throw new ProviderError('webhook', error.message, { retryable: false });
    }
    throw error;
  }
}

function buildWebhookBody({
  config,
  notification,
  payload,
}: INotificationDeliverArgs<'webhook'>): Promise<unknown> | unknown {
  switch (config.mode) {
    case 'raw':
      return payload;
    case 'jsonata':
      return renderJsonataPayload(config.jsonataTemplate ?? '', payload);
    case 'javascript':
      // A stored template is never run; sending another body instead would
      // deliver one the receiver was not built for.
      throw new ProviderError('webhook', JAVASCRIPT_PAYLOAD_UNAVAILABLE_ERROR, {
        retryable: false,
      });
    default:
      return { title: notification.title, message: notification.message };
  }
}

const webhookServer: IServerIntegration<'webhook'> = {
  type: 'webhook',
  // Header VALUES routinely carry an Authorization bearer. Keys stay visible so
  // the form still shows which headers are configured; blank values carry over
  // per key on update, but only to the same URL. Redact-only — postWebhook
  // sends them raw.
  secretFields: [{ path: 'headers', record: true, boundTo: 'url' }],
  validateConfig: validateWebhookConfig,
  notification: {
    deliver: async (args) => {
      const body = await buildWebhookBody(args);
      // The webhook URL, its headers and its body are user-controlled, and
      // this runs inside our network. Re-validate the destination on every
      // send rather than trusting it from when it was saved.
      return await deliverWebhook(
        'webhook',
        postWebhook(
          safeWebhookFetcher,
          args.config.url,
          body,
          args.config.headers ?? {}
        )
      );
    },
  },
};

const s3Server: IServerIntegration<'s3_export'> = {
  type: 's3_export',
  export: {
    createAdapter: (config, coreConfig) => createS3Adapter(config, coreConfig),
  },
  testConnection: (config, coreConfig) =>
    createS3Adapter(config, coreConfig).testConnection(),
  // Absent in iam_role configs; the generic helpers skip keys that aren't there.
  secretFields: [{ path: 'secretAccessKey', encrypted: true }],
};

const gcsServer: IServerIntegration<'gcs_export'> = {
  type: 'gcs_export',
  export: {
    createAdapter: (config, coreConfig) => createGCSAdapter(config, coreConfig),
  },
  testConnection: (config, coreConfig) =>
    createGCSAdapter(config, coreConfig).testConnection(),
  secretFields: [{ path: 'serviceAccountKey', encrypted: true }],
};

export const SERVER_INTEGRATIONS = {
  slack: slackServer,
  discord: discordServer,
  webhook: webhookServer,
  // Pseudo-integrations dispatched by sendToApp/sendToEmail flags before the
  // registry lookup; no server delivery handler of their own.
  app: { type: 'app' },
  email: { type: 'email' },
  s3_export: s3Server,
  gcs_export: gcsServer,
} satisfies {
  [T in IIntegrationConfig['type']]: IServerIntegration<T>;
};

/**
 * Look up a server integration by type. Indexing the record by a union-typed
 * key widens the handler params, so the one unavoidable cast in the whole
 * dispatch path lives here; call sites get a correctly-typed IServerIntegration<T>.
 */
export function getServerIntegration<T extends IIntegrationConfig['type']>(
  type: T
): IServerIntegration<T> {
  return SERVER_INTEGRATIONS[type] as unknown as IServerIntegration<T>;
}

// Generic secret handling, driven by each plugin's `secretFields`.
//
// Credentials are WRITE-ONLY: blanked before a config is returned to a client,
// and restored from the stored row when an update submits a blank. Returning a
// stored credential would hand a project *reader* the org's secrets: `read` is
// bare project membership. For the encrypted ones it is worse than disclosure:
// decryptCredential accepts any `enc:` value under the single global key, so a
// returned ciphertext is a portable bearer token, not an opaque handle.

type LooseConfig = Record<string, unknown>;

/** Lenient like `isKind`: an empty/unknown config simply has no secrets. */
function secretsFor(config: unknown): readonly IConfigSecret<never>[] {
  const type = (config as { type?: string } | null)?.type;
  if (!(type && type in SERVER_INTEGRATIONS)) {
    return [];
  }
  const plugin = SERVER_INTEGRATIONS[
    type as IIntegrationConfig['type']
  ] as IServerIntegration<IIntegrationConfig['type']>;
  return (plugin.secretFields ?? []) as readonly IConfigSecret<never>[];
}

function readPath(config: unknown, path: string): unknown {
  let cursor: unknown = config;
  for (const segment of path.split('.')) {
    if (typeof cursor !== 'object' || cursor === null) {
      return undefined;
    }
    cursor = (cursor as LooseConfig)[segment];
  }
  return cursor;
}

/** Immutably set `path`, cloning only the objects along the way. */
function writePath<C>(config: C, path: string, value: unknown): C {
  const [head, ...rest] = path.split('.');
  if (head === undefined) {
    return config;
  }
  const source = config as LooseConfig;
  if (rest.length === 0) {
    return { ...source, [head]: value } as C;
  }
  const child = source[head];
  if (typeof child !== 'object' || child === null) {
    return config;
  }
  return {
    ...source,
    [head]: writePath(child, rest.join('.'), value),
  } as C;
}

/**
 * Apply `map` to every declared secret. `map` returns the replacement, or
 * undefined to leave the value alone. Returns the original object by identity
 * when nothing changed, so callers can cheaply skip a copy.
 */
function mapSecrets<C>(
  config: C,
  map: (
    value: string,
    secret: IConfigSecret<never>,
    recordKey?: string
  ) => string | undefined
): C {
  let next = config;

  for (const secret of secretsFor(config)) {
    const current = readPath(next, secret.path);

    if (secret.record) {
      if (typeof current !== 'object' || current === null) {
        continue;
      }
      let replacement: Record<string, unknown> | undefined;
      for (const [key, value] of Object.entries(current as LooseConfig)) {
        if (typeof value !== 'string') {
          continue;
        }
        const mapped = map(value, secret, key);
        if (mapped === undefined || mapped === value) {
          continue;
        }
        replacement ??= { ...(current as LooseConfig) };
        replacement[key] = mapped;
      }
      if (replacement) {
        next = writePath(next, secret.path, replacement);
      }
      continue;
    }

    if (typeof current !== 'string') {
      continue;
    }
    const mapped = map(current, secret);
    if (mapped === undefined || mapped === current) {
      continue;
    }
    next = writePath(next, secret.path, mapped);
  }

  return next;
}

/** Encrypt every declared secret that is stored encrypted. */
export function encryptConfigSecrets<C>(key: EncryptionKey, config: C): C {
  return mapSecrets(config, (value, secret) =>
    secret.encrypted ? encryptCredential(key, value) : undefined
  );
}

/** Blank every declared secret before a config leaves the API. */
export function redactConfigSecrets<C>(config: C): C {
  return mapSecrets(config, (value) => (value === '' ? undefined : ''));
}

// Every function that returns an integration row — here and in the
// notification service, which embeds the rows attached to each rule — goes
// through this. Returning a row straight from Prisma is how the Slack bot
// token, the Slack incoming-webhook url and webhook header values reached any
// client that could list notification rules.
export function redactIntegration<T extends { config: unknown }>(
  integration: T
): T {
  const config = redactConfigSecrets(integration.config);
  return config === integration.config
    ? integration
    : { ...integration, config };
}

/**
 * Restore secrets the client left blank from the stored row, so an edit that
 * doesn't retype them keeps working now that reads are redacted. Record values
 * carry over per key, so clearing one header still clears it while the others
 * survive.
 */
export function carryOverConfigSecrets<C>(next: C, stored: unknown): C {
  return mapSecrets(next, (value, secret, recordKey) => {
    if (value !== '') {
      return undefined;
    }
    const isDestinationChanged =
      secret.boundTo !== undefined &&
      readPath(next, secret.boundTo) !== readPath(stored, secret.boundTo);
    if (isDestinationChanged) {
      return undefined;
    }
    const previous = readPath(stored, secret.path);
    if (recordKey === undefined) {
      return typeof previous === 'string' ? previous : undefined;
    }
    if (typeof previous !== 'object' || previous === null) {
      return undefined;
    }
    const previousValue = (previous as LooseConfig)[recordKey];
    return typeof previousValue === 'string' ? previousValue : undefined;
  });
}

/**
 * Path of the first encrypted secret that arrived already encrypted, if any.
 * Callers reject the request: a client never legitimately holds a ciphertext,
 * so one on the wire is a replay attempt. Redact-only fields are stored in
 * plaintext, so an `enc:`-looking value there is just a string.
 */
export function findEncryptedSecretField(config: unknown): string | undefined {
  for (const secret of secretsFor(config)) {
    if (!secret.encrypted) {
      continue;
    }
    const value = readPath(config, secret.path);
    if (typeof value === 'string' && looksEncrypted(value)) {
      return secret.path;
    }
  }
  return undefined;
}

/**
 * Paths of the credentials that are present but blank. Blank is what a read
 * returns, so a blank credential is indistinguishable from "keep the stored
 * one" and is never a value worth saving.
 *
 * An ABSENT field is not missing — it is not applicable to this config variant
 * (an `iam_role` S3 config carries no `secretAccessKey` at all), and the zod
 * schema already guarantees the field exists on the variants that need it.
 */
export function findMissingSecretFields(config: unknown): string[] {
  if (typeof config !== 'object' || config === null) {
    return [];
  }
  const missing: string[] = [];
  for (const secret of secretsFor(config)) {
    const value = readPath(config, secret.path);
    if (value === '') {
      missing.push(secret.path);
      continue;
    }
    if (!secret.record || typeof value !== 'object' || value === null) {
      continue;
    }
    for (const [key, recordValue] of Object.entries(value as LooseConfig)) {
      if (recordValue === '') {
        missing.push(`${secret.path}.${key}`);
      }
    }
  }
  return missing;
}
