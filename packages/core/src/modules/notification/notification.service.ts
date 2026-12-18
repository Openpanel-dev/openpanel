// Nothing here imports @openpanel/db as a value, so constructing a client stays
// out of the eager barrel chain (jobs.registry.ts, services.ts) that pulls this module in.

import type { Integration, Prisma } from '@openpanel/db/src/prisma-client';
import { toDots } from '@openpanel/shared';
import { path, pathOr } from 'ramda';
import { cacheablePerDb, type DbScope } from '../../cacheable-per-deps';
import { sendEmail } from '../../clients/email';
import type { Logger } from '../../logger';
import { TRPCBadRequestError, TRPCForbiddenError } from '../../rpc/errors';
import type { ServiceDeps, Services } from '../../services';
import { listProjectMemberEmails } from '../../shared/access-lookups';
import type {
  IServiceCreateEventPayload,
  IServiceEvent,
} from '../event/event.service';
import {
  type IIntegrationConfig,
  isKind,
} from '../integration/integration.constants';
import {
  getServerIntegration,
  redactIntegration,
} from '../integration/src/registry';
import {
  type IProjectFilterEvent,
  isUnfilledFilter,
} from '../project/project.constants';
import type {
  IChartEvent,
  IChartEventFilter,
  IChartEventFilterValue,
} from '../report/report.constants';
import type { ICreateNotificationRule } from './notification.constants';
import {
  testFilterPattern,
  toFilterPattern,
  validateFilterPattern,
} from './src/filter-regex';

export const APP_NOTIFICATION_INTEGRATION_ID = 'app';
export const EMAIL_NOTIFICATION_INTEGRATION_ID = 'email';

export const BASE_INTEGRATIONS: Integration[] = [
  {
    id: APP_NOTIFICATION_INTEGRATION_ID,
    name: 'Website',
    createdAt: new Date(),
    updatedAt: new Date(),
    config: { type: APP_NOTIFICATION_INTEGRATION_ID },
    organizationId: '',
    projectId: null,
  },
  {
    id: EMAIL_NOTIFICATION_INTEGRATION_ID,
    name: 'Email',
    createdAt: new Date(),
    updatedAt: new Date(),
    config: { type: EMAIL_NOTIFICATION_INTEGRATION_ID },
    organizationId: '',
    projectId: null,
  },
];

export const isBaseIntegration = (id: string) =>
  BASE_INTEGRATIONS.find((integration) => integration.id === id);

export type INotificationPayload =
  | { type: 'event'; event: IServiceCreateEventPayload }
  | { type: 'funnel'; funnel: IServiceEvent[] };

// `cacheable` keys on the call's arguments, so deps travel beside the key and
// the Redis key stays unchanged.

export type INotificationRuleCached = Awaited<
  ReturnType<typeof getNotificationRulesByProjectId>
>[number];

// Per process, not per request: checked on every ingested event.
export const getNotificationRulesByProjectId = cacheablePerDb(
  'getNotificationRulesByProjectId',
  (deps: DbScope, projectId: string) =>
    deps.db.notificationRule.findMany({
      where: { projectId },
      select: {
        id: true,
        name: true,
        sendToApp: true,
        sendToEmail: true,
        config: true,
        template: true,
        integrations: { select: { id: true } },
      },
    }),
  60 * 24,
  { cacheEmptyArray: true }
);

/** ClickHouse flattens an object or array into `<name>.<key>`, so `<name>` itself is empty there. */
function toPropertyText(value: unknown): string {
  if (typeof value === 'string') {
    return value.trim();
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return '';
}

/** `Number('')` and `Number(null)` are 0, which would make a missing value match. */
function toNumberOrNull(value: unknown): number | null {
  if (typeof value === 'number') {
    return value;
  }
  if (typeof value !== 'string' || value.trim() === '') {
    return null;
  }
  const parsed = Number(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function compareAsNumbers(
  left: unknown,
  right: unknown,
  compare: (left: number, right: number) => boolean
): boolean {
  const leftNumber = toNumberOrNull(left);
  const rightNumber = toNumberOrNull(right);
  return (
    leftNumber !== null &&
    rightNumber !== null &&
    compare(leftNumber, rightNumber)
  );
}

function isSameValue(
  propertyValue: unknown,
  filterValue: IChartEventFilterValue
): boolean {
  if (toPropertyText(propertyValue) === String(filterValue)) {
    return true;
  }
  const hasNumber =
    typeof propertyValue === 'number' || typeof filterValue === 'number';
  return (
    hasNumber && compareAsNumbers(propertyValue, filterValue, (a, b) => a === b)
  );
}

const PROPERTIES_PREFIX = 'properties.';

const EVENT_FIELDS: ReadonlySet<string> = new Set([
  'name',
  'path',
  'origin',
  'referrer',
  'referrerName',
  'referrerType',
  'country',
  'city',
  'region',
  'longitude',
  'latitude',
  'os',
  'osVersion',
  'browser',
  'browserVersion',
  'device',
  'brand',
  'model',
  'duration',
  'revenue',
  'createdAt',
  'sdkName',
  'sdkVersion',
  'deviceId',
  'profileId',
  'projectId',
  'sessionId',
] satisfies (keyof IServiceCreateEventPayload)[]);

/** Saved filters name the ClickHouse column (`referrer_name`), the payload its field (`referrerName`). */
function toEventField(column: string): string {
  return column.replace(/_([a-z])/g, (_match, letter: string) =>
    letter.toUpperCase()
  );
}

/** An anonymous event has no profile id until it is stored; then it gets the device id. */
function hasProfile({
  profileId,
  deviceId,
}: IServiceCreateEventPayload): boolean {
  return !!profileId && profileId !== deviceId;
}

/**
 * Reads the value as ClickHouse stores it, so a null filter here agrees with
 * one in a report. A name the event cannot answer (`profile.*`, `group.*`, a
 * wildcard) matches neither operator: an exclude rule must not drop events on
 * a value it never saw.
 */
function matchesNullOperator(
  payload: IServiceCreateEventPayload,
  name: string,
  operator: 'isNull' | 'isNotNull'
): boolean {
  let isNull: boolean;
  if (name.startsWith(PROPERTIES_PREFIX)) {
    if (name.includes('*')) {
      return false;
    }
    const key = name.slice(PROPERTIES_PREFIX.length);
    isNull = toPropertyText(toDots(payload.properties)[key]) === '';
  } else {
    const field = toEventField(name);
    if (!EVENT_FIELDS.has(field)) {
      return false;
    }
    const value: unknown = path([field], payload);
    isNull = !(value instanceof Date) && toPropertyText(value) === '';
  }
  return operator === 'isNull' ? isNull : !isNull;
}

export function matchEventFilters(
  payload: IServiceCreateEventPayload,
  filters: IChartEventFilter[],
  logger?: Logger
): boolean {
  return filters.every((filter) => {
    const { name, value, operator } = filter;

    if (operator === 'isNull' || operator === 'isNotNull') {
      if (name === 'has_profile') {
        return hasProfile(payload) === (operator === 'isNotNull');
      }
      return matchesNullOperator(payload, name, operator);
    }

    if (value.length === 0) {
      return true;
    }

    const rawValue: unknown =
      name === 'has_profile'
        ? hasProfile(payload)
        : path(
            name.startsWith(PROPERTIES_PREFIX)
              ? name.split('.')
              : [toEventField(name)],
            payload
          );
    const propertyValue = toPropertyText(rawValue);

    switch (operator) {
      case 'is':
        return value.some((val) => isSameValue(rawValue, val));
      case 'isNot':
        return !value.some((val) => isSameValue(rawValue, val));
      case 'contains':
        return value.some((val) => propertyValue.includes(String(val)));
      case 'doesNotContain':
        return !value.some((val) => propertyValue.includes(String(val)));
      case 'startsWith':
        return value.some((val) => propertyValue.startsWith(String(val)));
      case 'endsWith':
        return value.some((val) => propertyValue.endsWith(String(val)));
      case 'regex':
        return value.some((val) =>
          testFilterPattern(toFilterPattern(val), propertyValue, logger)
        );
      case 'gt':
        return value.some((val) =>
          compareAsNumbers(rawValue, val, (a, b) => a > b)
        );
      case 'lt':
        return value.some((val) =>
          compareAsNumbers(rawValue, val, (a, b) => a < b)
        );
      case 'gte':
        return value.some((val) =>
          compareAsNumbers(rawValue, val, (a, b) => a >= b)
        );
      case 'lte':
        return value.some((val) =>
          compareAsNumbers(rawValue, val, (a, b) => a <= b)
        );
      default:
        return false;
    }
  });
}

const isExcludeRule = (
  rule: IChartEvent | IProjectFilterEvent
): rule is IProjectFilterEvent => 'type' in rule && rule.type === 'event';

/**
 * A filter that throws counts as not matching: ingest runs project filters
 * through here, and an error would cost the event. For the same reason an
 * exclude rule with an unfilled filter matches nothing, while a notification
 * or funnel rule ignores that filter.
 */
export function matchEvent(
  payload: IServiceCreateEventPayload,
  chartEvent: IChartEvent | IProjectFilterEvent,
  logger?: Logger
): boolean {
  if (payload.name !== chartEvent.name && chartEvent.name !== '*') {
    return false;
  }

  try {
    if (
      isExcludeRule(chartEvent) &&
      chartEvent.filters.some(isUnfilledFilter)
    ) {
      return false;
    }
    return matchEventFilters(payload, chartEvent.filters, logger);
  } catch (error) {
    logger?.error(
      { err: error, projectId: payload.projectId, event: payload.name },
      'Event filter failed, treating it as non-matching'
    );
    return false;
  }
}

const isFunnelRule = (rule: INotificationRuleCached) =>
  rule.config.type === 'funnel';

export function getHasFunnelRules(rules: INotificationRuleCached[]): boolean {
  return rules.some(isFunnelRule);
}

export function getFunnelRules(
  rules: INotificationRuleCached[]
): INotificationRuleCached[] {
  return rules.filter(isFunnelRule);
}

// A placeholder never contains `{{`, so a scan stops at the next one and a
// run of unclosed braces stays linear.
const TEMPLATE_TOKEN_REGEX =
  /\$EVENT_NAME|\$RULE_NAME|{{((?:[^{}]|{(?!{))+)}}/g;

type ITemplateEvent = IServiceCreateEventPayload | IServiceEvent;

/** Events read back from ClickHouse keep nested properties under dotted keys. */
function getPlaceholderValue(
  placeholder: string,
  event: ITemplateEvent | undefined
) {
  const value = pathOr('', placeholder.split('.'), event);
  if (value !== '' || !placeholder.startsWith(PROPERTIES_PREFIX)) {
    return value;
  }
  const propertyKey = placeholder.slice(PROPERTIES_PREFIX.length);
  return pathOr('', ['properties', propertyKey], event);
}

function fillTemplate({
  template,
  eventName,
  ruleName,
  event,
}: {
  template: string;
  eventName: string;
  ruleName: string;
  event: ITemplateEvent | undefined;
}): string {
  // One pass, so text inserted from an event is never read as a placeholder.
  return template.replace(
    TEMPLATE_TOKEN_REGEX,
    (token, placeholder?: string) => {
      if (token === '$EVENT_NAME') {
        return eventName;
      }
      if (token === '$RULE_NAME' || placeholder === 'rule_name') {
        return ruleName;
      }
      const value = placeholder ? getPlaceholderValue(placeholder, event) : '';
      if (value === '') {
        return token;
      }
      return typeof value === 'object' ? JSON.stringify(value) : String(value);
    }
  );
}

export function notificationTemplateEvent({
  payload,
  rule,
}: {
  payload: IServiceCreateEventPayload;
  rule: INotificationRuleCached;
}): string {
  if (!rule.template) {
    return `You received a new "${payload.name}" event`;
  }
  return fillTemplate({
    template: rule.template,
    eventName: payload.name,
    ruleName: rule.name,
    event: payload,
  });
}

/** `events` must be in funnel order: placeholders read the completing event. */
export function notificationTemplateFunnel({
  events,
  rule,
}: {
  events: IServiceEvent[];
  rule: INotificationRuleCached;
}): string {
  if (!rule.template) {
    return `Funnel "${rule.name}" completed`;
  }
  return fillTemplate({
    template: rule.template,
    eventName: events.map((event) => event.name).join(' -> '),
    ruleName: rule.name,
    event: events.at(-1),
  });
}

/** `Prisma.JsonNull`/`DbNull` don't narrow through `!==`; this predicate does. */
function isValidPayload<T>(
  value: T | Prisma.NullableJsonNullValueInput | null | undefined,
  jsonNull: unknown,
  dbNull: unknown
): value is T {
  return (
    value !== null &&
    value !== undefined &&
    value !== jsonNull &&
    value !== dbNull
  );
}

/** Where a notification email links when DASHBOARD_URL is not set. */
const DEFAULT_DASHBOARD_URL = 'https://dashboard.openpanel.dev';

export async function deliverNotification(
  deps: ServiceDeps,
  notification: Prisma.NotificationUncheckedCreateInput
): Promise<unknown> {
  const db = deps.db;

  // Lazy: a static @openpanel/redis import would force every core test's redis
  // mock to provide `publishEvent`.
  if (notification.sendToApp) {
    const { publishEvent } = await import('@openpanel/redis');
    publishEvent('notification', 'created', notification);
    return;
  }

  if (notification.sendToEmail) {
    const project = await db.project.findUniqueOrThrow({
      where: { id: notification.projectId },
      select: { name: true, organizationId: true },
    });
    const emails = await listProjectMemberEmails(db, {
      organizationId: project.organizationId,
      projectId: notification.projectId,
    });
    for (const to of emails) {
      await sendEmail('notification-rule', {
        to,
        data: {
          title: notification.title,
          message: notification.message,
          projectName: project.name,
          dashboardUrl: `${deps.config.dashboardUrl || DEFAULT_DASHBOARD_URL}/${project.organizationId}/${notification.projectId}`,
        },
      });
    }
    return;
  }

  if (!notification.integrationId) {
    throw new Error('No integrationId provided');
  }

  const integration = await db.integration.findUniqueOrThrow({
    where: { id: notification.integrationId },
  });

  const payload = notification.payload;
  // Returning (rather than throwing) completes the BullMQ job, so the delivery
  // is dropped silently instead of failing.
  if (
    !isValidPayload<INotificationPayload>(
      payload,
      deps.prisma.JsonNull,
      deps.prisma.DbNull
    )
  ) {
    return new Error('Invalid payload');
  }

  const config = integration.config as IIntegrationConfig | null;
  // An integration whose config is still empty (e.g. a Slack integration
  // before its OAuth callback fills the config) has no type yet — nothing
  // to deliver to.
  if (!config?.type) {
    return;
  }

  const plugin = getServerIntegration(config.type);
  if (!plugin.notification) {
    throw new Error(`Integration ${config.type} is not a notification sink`);
  }

  return plugin.notification.deliver({
    config,
    notification: {
      title: notification.title,
      message: notification.message,
    },
    payload,
  });
}

export function listNotifications(deps: ServiceDeps, projectId: string) {
  return Promise.resolve(deps.db).then((db) =>
    db.notification.findMany({
      where: { projectId },
      orderBy: { createdAt: 'desc' },
      include: {
        integration: { select: { name: true } },
        notificationRule: { select: { name: true } },
      },
      take: 5000,
    })
  );
}

export async function listNotificationRules(
  deps: ServiceDeps,
  projectId: string
) {
  const db = deps.db;
  const rules = await db.notificationRule.findMany({
    where: { projectId },
    include: { integrations: true },
    orderBy: { createdAt: 'desc' },
  });

  return rules.map((rule) => ({
    ...rule,
    integrations: [
      ...BASE_INTEGRATIONS.filter(
        (integration) =>
          (integration.id === APP_NOTIFICATION_INTEGRATION_ID &&
            rule.sendToApp) ||
          (integration.id === EMAIL_NOTIFICATION_INTEGRATION_ID &&
            rule.sendToEmail)
      ),
      // The attached rows carry the credentials the worker delivers with;
      // the dashboard only reads id, name and config.type.
      ...rule.integrations.map(redactIntegration),
    ],
  }));
}

export async function getNotificationRuleByIdOrThrow(
  deps: ServiceDeps,
  id: string
) {
  return await deps.db.notificationRule.findUniqueOrThrow({ where: { id } });
}

function assertRegexFiltersAreSafe(input: ICreateNotificationRule) {
  for (const event of input.config.events) {
    for (const filter of event.filters) {
      if (filter.operator !== 'regex') {
        continue;
      }
      for (const value of filter.value) {
        const error = validateFilterPattern(toFilterPattern(value));
        if (error) {
          throw new TRPCBadRequestError(error);
        }
      }
    }
  }
}

/**
 * Authorization (`requireProjectAccess`) is the caller's job. Validates that every
 * connected integration belongs to `input.projectId` or is a legacy org-wide one
 * in the same org and that regex filters compile under RE2 and run fast
 * enough, then writes the rule.
 */
export async function createOrUpdateNotificationRule(
  deps: ServiceDeps,
  input: ICreateNotificationRule
) {
  assertRegexFiltersAreSafe(input);

  const db = deps.db;
  const project = await db.project.findUniqueOrThrow({
    where: { id: input.projectId },
    select: { organizationId: true },
  });

  const integrationIds = input.integrations.filter(
    (id) => !isBaseIntegration(id)
  );
  if (integrationIds.length > 0) {
    const integrations = await db.integration.findMany({
      where: { id: { in: integrationIds } },
      select: {
        id: true,
        projectId: true,
        organizationId: true,
        config: true,
      },
    });
    if (integrations.length !== integrationIds.length) {
      throw new TRPCBadRequestError('One or more integrations were not found');
    }
    for (const integration of integrations) {
      const sameProject = integration.projectId === input.projectId;
      const orgWideSameOrg =
        integration.projectId === null &&
        integration.organizationId === project.organizationId;
      if (!(sameProject || orgWideSameOrg)) {
        throw new TRPCForbiddenError(
          'Integration does not belong to this project'
        );
      }
      // Export-only integrations (s3_export, gcs_export) have no
      // notification handler in the registry — attaching one to a rule
      // would only surface later as a throw in the notification worker.
      if (!isKind(integration.config, 'notification')) {
        throw new TRPCBadRequestError(
          'Integration cannot be used to deliver notifications'
        );
      }
    }
  }

  const data = {
    name: input.name,
    projectId: input.projectId,
    sendToApp: !!input.integrations.find(
      (id) => id === APP_NOTIFICATION_INTEGRATION_ID
    ),
    sendToEmail: !!input.integrations.find(
      (id) => id === EMAIL_NOTIFICATION_INTEGRATION_ID
    ),
    config: input.config,
    template: input.template || null,
  };

  if (input.id) {
    return db.notificationRule.update({
      where: { id: input.id },
      data: {
        ...data,
        integrations: {
          set: input.integrations
            .filter((id) => !isBaseIntegration(id))
            .map((id) => ({ id })),
        },
      },
    });
  }

  return db.notificationRule.create({
    data: {
      ...data,
      integrations: {
        connect: input.integrations
          .filter((id) => !isBaseIntegration(id))
          .map((id) => ({ id })),
      },
    },
  });
}

export async function deleteNotificationRule(deps: ServiceDeps, id: string) {
  return await deps.db.notificationRule.delete({ where: { id } });
}

// Only `dispatch` goes through ctx.services; everything else is called directly.
export function createNotificationService(
  deps: ServiceDeps,
  _services: () => Services
) {
  return {
    dispatch: (
      notification: Prisma.NotificationUncheckedCreateInput
    ): Promise<unknown> => deliverNotification(deps, notification),
  };
}
