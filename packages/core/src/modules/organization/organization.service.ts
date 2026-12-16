// `cacheable` keys on the call's arguments, so the caller's deps travel beside
// the key rather than inside it, or the Redis key would change per request.

import { randomUUID } from 'node:crypto';
import { sql } from '@openpanel/db/src/clickhouse/sql';
import type {
  AccessLevel,
  Invite,
  Prisma,
} from '@openpanel/db/src/prisma-client';
import { DateTime } from '@openpanel/shared';
import { APIError } from 'better-auth';
import {
  cacheablePerDb,
  cacheablePerDeps,
  type DbScope,
} from '../../cacheable-per-deps';
import { chQuery } from '../../ch-query';
import {
  TRPCBadRequestError,
  TRPCForbiddenError,
  TRPCNotFoundError,
} from '../../rpc/errors';
import type { ServiceDeps, Services } from '../../services';

type MembershipDeps = Pick<ServiceDeps, 'db'>;

import {
  getOrganizationAccess,
  getProjectAccess,
} from '../../shared/access-lookups';
import { formatClickhouseDate } from '../../shared/ch-dates';
import { replicatedTarget, TABLE_NAMES } from '../../shared/ch-tables';
import { PROJECT_TABLES } from '../../shared/project-tables';
import {
  DEFAULT_TIMEZONE,
  type InvitableRole,
  type IProjectAccessGrant,
  isValidTimezone,
  normalizeOrganizationRole,
  ORGANIZATION_ADMIN_ROLES,
  type OrganizationRole,
  type ProjectScope,
} from './organization.constants';

export type IServiceOrganization = Awaited<
  ReturnType<typeof getOrganizationById>
>;
export type IServiceInvite = Omit<Invite, 'role'> & { role: OrganizationRole };
export type IServiceMember = Omit<
  Prisma.MemberGetPayload<{ include: { user: true } }>,
  'role' | 'projectScope'
> & {
  role: OrganizationRole;
  projectScope: ProjectScope;
  projects: { projectId: string; level: AccessLevel | null }[];
};

// Session bookkeeping rows are worker-generated (the reaper can emit
// session_end long after tracking stopped), so they are not billable activity.
const NON_BILLABLE_EVENT_NAMES = ['session_start', 'session_end'];

const DELETE_GRACE_PERIOD_MS = 24 * 60 * 60 * 1000;
const PENDING_INVITE = 'pending';
const CANCELED_INVITE = 'canceled';
const MEMBER_REMOVAL_LOCK_MS = 10_000;
const RELEASE_OWN_LOCK =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end return 0";

export async function getOrganizations(
  deps: ServiceDeps,
  userId: string | null
) {
  if (!userId) {
    return [];
  }

  const db = deps.db;
  return db.organization.findMany({
    where: {
      members: {
        some: {
          userId,
        },
      },
    },
    orderBy: {
      createdAt: 'desc',
    },
  });
}

export async function getOrganizationById(
  deps: ServiceDeps,
  organizationId: string
) {
  const db = deps.db;
  return db.organization.findUniqueOrThrow({
    where: {
      id: organizationId,
    },
  });
}

export async function getOrganizationByProjectId(
  deps: DbScope,
  projectId: string
) {
  const db = deps.db;
  const project = await db.project.findUniqueOrThrow({
    where: {
      id: projectId,
    },
    include: {
      organization: true,
    },
  });

  if (!project.organization) {
    return null;
  }

  return project.organization;
}

const ORGANIZATION_BY_PROJECT_CACHE_TTL_SEC = 60 * 5;
// Per process, not per request: ingest reads it on every event.
export const getOrganizationByProjectIdCached = cacheablePerDb(
  'getOrganizationByProjectId',
  (deps: DbScope, projectId: string) =>
    getOrganizationByProjectId(deps, projectId),
  ORGANIZATION_BY_PROJECT_CACHE_TTL_SEC
);

export async function getInvites(
  deps: ServiceDeps,
  organizationId: string
): Promise<IServiceInvite[]> {
  const db = deps.db;
  const invites = await db.invite.findMany({
    where: {
      organizationId,
      status: PENDING_INVITE,
    },
    orderBy: {
      createdAt: 'desc',
    },
  });
  return invites.map((invite) => ({
    ...invite,
    role: normalizeOrganizationRole(invite.role),
  }));
}

export async function getInviteById(deps: ServiceDeps, inviteId: string) {
  const db = deps.db;
  const res = await db.invite.findUnique({
    where: {
      id: inviteId,
    },
    include: {
      organization: {
        select: {
          id: true,
          name: true,
        },
      },
    },
  });

  // Spreading a null result gave `{isExpired: undefined}`, a truthy object, so
  // the onboarding page showed an invitation banner for a bogus id. Accepted
  // and canceled invites stay as rows but are gone for the invitee.
  if (!res || res.status !== PENDING_INVITE) {
    throw new TRPCNotFoundError('Invite not found');
  }

  return {
    ...res,
    isExpired: res.expiresAt < new Date(),
  };
}

export async function getMembers(
  deps: ServiceDeps,
  organizationId: string
): Promise<IServiceMember[]> {
  const db = deps.db;
  const members = await db.member.findMany({
    where: {
      organizationId,
    },
    include: {
      user: true,
      projects: { select: { projectId: true, level: true } },
    },
  });
  return members.map((member) => ({
    ...member,
    role: normalizeOrganizationRole(member.role),
  }));
}

function writeMemberProjects(
  deps: MembershipDeps,
  memberId: string,
  projectScope: ProjectScope,
  grants: IProjectAccessGrant[]
) {
  const db = deps.db;
  const selected = projectScope === 'all' ? [] : grants;
  return [
    db.member.update({
      where: { id: memberId },
      data: { projectScope },
    }),
    db.memberProject.deleteMany({ where: { memberId } }),
    db.memberProject.createMany({
      data: selected.map((grant) => ({
        memberId,
        projectId: grant.projectId,
        // Write is what the role gives; only a restriction is worth storing.
        level: grant.level === 'read' ? 'read' : null,
      })),
    }),
  ];
}

/**
 * The access lookups cache a granted answer for minutes, so every change to a
 * membership or its project grants must drop that user's entries for every
 * project of the organization. A grant on one project also revokes the
 * implicit org-wide default on all the others. Call it after the write, or a
 * concurrent request can cache the old answer again.
 */
export async function clearMemberAccessCache(
  deps: MembershipDeps,
  { userId, organizationId }: { userId: string; organizationId: string }
): Promise<void> {
  const projects = await deps.db.project.findMany({
    where: { organizationId },
    select: { id: true },
  });
  await Promise.all([
    getOrganizationAccess.clear({ userId, organizationId }),
    ...projects.map((project) =>
      getProjectAccess.clear({ userId, projectId: project.id })
    ),
  ]);
}

/** better-auth created the membership; the invite's project scope is ours. */
export async function grantInvitedProjects(
  deps: MembershipDeps,
  {
    invitation,
    member,
  }: {
    invitation: { id: string };
    member: { id: string; userId: string; organizationId: string };
  }
): Promise<void> {
  const invite = await deps.db.invite.findUniqueOrThrow({
    where: { id: invitation.id },
    select: { createdById: true, projectScope: true, projectAccess: true },
  });
  // A project can be deleted while the invite is open.
  const projects = await deps.db.project.findMany({
    where: {
      id: { in: invite.projectAccess.map((grant) => grant.projectId) },
      organizationId: member.organizationId,
    },
    select: { id: true },
  });
  const existingIds = new Set(projects.map((project) => project.id));
  await deps.db.$transaction([
    deps.db.member.update({
      where: { id: member.id },
      data: { invitedById: invite.createdById },
    }),
    ...writeMemberProjects(
      deps,
      member.id,
      invite.projectScope,
      invite.projectAccess.filter((grant) => existingIds.has(grant.projectId))
    ),
  ]);
  await clearMemberAccessCache(deps, member);
}

export async function isOrganizationMember(
  deps: MembershipDeps,
  { organizationId, userId }: { organizationId: string; userId: string }
): Promise<boolean> {
  const member = await deps.db.member.findFirst({
    where: { organizationId, userId },
    select: { id: true },
  });
  return member !== null;
}

export async function retirePendingInvites(
  deps: MembershipDeps,
  { organizationId, email }: { organizationId: string; email: string }
): Promise<void> {
  await deps.db.invite.updateMany({
    where: {
      organizationId,
      email: { equals: email, mode: 'insensitive' },
      status: PENDING_INVITE,
    },
    data: { status: CANCELED_INVITE },
  });
}

/**
 * better-auth cancels whatever the status is. Moving it from pending here, in
 * one statement, means an invite accepted meanwhile stays accepted.
 */
export async function claimInviteCancellation(
  deps: MembershipDeps,
  inviteId: string
): Promise<boolean> {
  const claimed = await deps.db.invite.updateMany({
    where: { id: inviteId, status: PENDING_INVITE },
    data: { status: CANCELED_INVITE },
  });
  return claimed.count > 0;
}

/** better-auth's refusals ("already a member", "only owner") are for the user. */
async function asTrpcError<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (error) {
    if (!(error instanceof APIError)) {
      throw error;
    }
    if (error.status === 'FORBIDDEN') {
      throw new TRPCForbiddenError(error.message);
    }
    throw new TRPCBadRequestError(error.message);
  }
}

function requireAuth(deps: ServiceDeps) {
  if (!deps.auth) {
    throw new Error('better-auth is not configured in this process');
  }
  return deps.auth;
}

/**
 * Join an organization from an invite while signed in. better-auth accepts it
 * only for the session's own address, while it is pending and unexpired.
 */
export async function acceptInvite(
  deps: ServiceDeps,
  { inviteId, headers }: { inviteId: string; headers: Headers }
): Promise<{ organizationId: string }> {
  const { invitation } = await asTrpcError(
    requireAuth(deps).api.acceptInvitation({
      headers,
      body: { invitationId: inviteId },
    })
  );
  return { organizationId: invitation.organizationId };
}

export async function getOrganizationBillingEventsCount(
  deps: ServiceDeps,
  organization: IServiceOrganization & { projects: { id: string }[] }
): Promise<number | undefined> {
  // Trials have no Polar billing period; fall back to the trial window
  // (creation → trial end). Status stays 'trialing' even once expired.
  const isTrialStatus = organization.subscriptionStatus === 'trialing';
  const periodStart =
    organization.subscriptionCurrentPeriodStart ??
    (isTrialStatus ? organization.createdAt : null);
  const periodEnd =
    organization.subscriptionCurrentPeriodEnd ??
    (isTrialStatus ? organization.subscriptionEndsAt : null);

  if (!(periodStart && periodEnd) || organization.projects.length === 0) {
    return 0;
  }

  const statement = sql`
    SELECT COUNT(*) AS count
    FROM ${sql.id(TABLE_NAMES.events)} e
    WHERE project_id IN ${sql.array(
      'String',
      organization.projects.map((project) => project.id)
    )}
      AND created_at BETWEEN ${sql.string(formatClickhouseDate(periodStart))} AND ${sql.string(formatClickhouseDate(periodEnd))}
      AND name NOT IN ${sql.array('String', NON_BILLABLE_EVENT_NAMES)}
  `;

  const res = await chQuery<{ count: number }>(deps, statement);
  return res[0]?.count;
}

// Lifetime event count for a set of projects (excluding session bookkeeping
// events). The onboarding emails use this instead of subscriptionPeriodEventsCount,
// which only refreshes when sessions end.
export async function getOrganizationEventsCount(
  deps: ServiceDeps,
  projectIds: string[]
): Promise<number> {
  if (projectIds.length === 0) {
    return 0;
  }

  const statement = sql`
    SELECT COUNT(*) AS count
    FROM ${sql.id(TABLE_NAMES.events)} e
    WHERE project_id IN ${sql.array('String', projectIds)}
      AND name NOT IN ${sql.array('String', NON_BILLABLE_EVENT_NAMES)}
  `;

  const res = await chQuery<{ count: number }>(deps, statement);
  return res[0]?.count ?? 0;
}

// Events in a recent window, for organizations whose trial lapsed but whose
// SDKs never stopped. The lifetime count above says "you once used this"; this
// one says "you are using this right now", which is the only number that
// actually argues for a subscription.
export async function getOrganizationEventsCountSince(
  deps: ServiceDeps,
  projectIds: string[],
  since: Date
): Promise<number> {
  if (projectIds.length === 0) {
    return 0;
  }

  const statement = sql`
    SELECT COUNT(*) AS count
    FROM ${sql.id(TABLE_NAMES.events)} e
    WHERE project_id IN ${sql.array('String', projectIds)}
      AND name NOT IN ${sql.array('String', NON_BILLABLE_EVENT_NAMES)}
      AND created_at >= ${sql.string(formatClickhouseDate(since, true))}
  `;

  const res = await chQuery<{ count: number }>(deps, statement);
  return res[0]?.count ?? 0;
}

export interface IOrganizationBillingUsageInput {
  projectIds: string[];
  /** Inclusive UTC day, `YYYY-MM-DD`. */
  from: string;
  /** Inclusive UTC day, `YYYY-MM-DD`. */
  to: string;
  /** Exact lower bound within `from`, `YYYY-MM-DD HH:mm:ss` UTC, when the window starts mid-day. */
  since?: string;
}

export interface IOrganizationBillingUsage {
  from: string;
  to: string;
  /** One row per UTC day in the window, zero-filled; `counts` is keyed by project id. */
  days: { day: string; counts: Record<string, number> }[];
  /** Billable events per project over the window. */
  projectTotals: Record<string, number>;
  /** The most frequent billable event names over the window, descending. */
  eventNames: { name: string; count: number }[];
  /** The same per project, keyed by project id. */
  eventNamesByProject: Record<string, { name: string; count: number }[]>;
}

// Enough slices for a legible pie; the dashboard folds the rest into "Other".
export const BILLING_USAGE_EVENT_NAMES_LIMIT = 9;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

function listUtcDays(from: string, to: string): string[] {
  const days: string[] = [];
  const end = new Date(`${to}T00:00:00.000Z`).getTime();
  for (
    let cursor = new Date(`${from}T00:00:00.000Z`).getTime();
    cursor <= end;
    cursor += MS_PER_DAY
  ) {
    days.push(new Date(cursor).toISOString().slice(0, 10));
  }
  return days;
}

export async function getOrganizationBillingUsage(
  deps: ServiceDeps,
  { projectIds, from, to, since }: IOrganizationBillingUsageInput
): Promise<IOrganizationBillingUsage> {
  const empty: IOrganizationBillingUsage = {
    from,
    to,
    days: listUtcDays(from, to).map((day) => ({ day, counts: {} })),
    projectTotals: {},
    eventNames: [],
    eventNamesByProject: {},
  };
  if (projectIds.length === 0) {
    return empty;
  }

  // Both statements share the billable-event filter so the pie's "Other"
  // slice (total minus the named slices) adds up against the bars.
  const billable = sql`
    project_id IN ${sql.array('String', projectIds)}
      AND toDate(created_at) BETWEEN toDate(${sql.string(from)}) AND toDate(${sql.string(to)})
      ${since ? sql`AND created_at >= ${sql.string(since)}` : sql.empty}
      AND name NOT IN ${sql.array('String', NON_BILLABLE_EVENT_NAMES)}
  `;
  const [perProjectDay, perName, perProjectName] = await Promise.all([
    chQuery<{ project_id: string; day: string; count: number }>(
      deps,
      sql`
        SELECT project_id, toDate(created_at) AS day, COUNT(*) AS count
        FROM ${sql.id(TABLE_NAMES.events)}
        WHERE ${billable}
        GROUP BY project_id, day
      `
    ),
    chQuery<{ name: string; count: number }>(
      deps,
      sql`
        SELECT name, COUNT(*) AS count
        FROM ${sql.id(TABLE_NAMES.events)}
        WHERE ${billable}
        GROUP BY name
        ORDER BY count DESC
        LIMIT ${sql.uint64(BILLING_USAGE_EVENT_NAMES_LIMIT)}
      `
    ),
    chQuery<{ project_id: string; name: string; count: number }>(
      deps,
      sql`
        SELECT project_id, name, COUNT(*) AS count
        FROM ${sql.id(TABLE_NAMES.events)}
        WHERE ${billable}
        GROUP BY project_id, name
        ORDER BY project_id, count DESC
        LIMIT ${sql.uint64(BILLING_USAGE_EVENT_NAMES_LIMIT)} BY project_id
      `
    ),
  ]);

  const countsByDay = new Map(empty.days.map((row) => [row.day, row.counts]));
  for (const row of perProjectDay) {
    const count = Number(row.count);
    countsByDay.get(row.day)![row.project_id] = count;
    empty.projectTotals[row.project_id] =
      (empty.projectTotals[row.project_id] ?? 0) + count;
  }
  empty.eventNames = perName.map((row) => ({
    name: row.name,
    count: Number(row.count),
  }));
  for (const row of perProjectName) {
    const names = empty.eventNamesByProject[row.project_id] ?? [];
    names.push({ name: row.name, count: Number(row.count) });
    empty.eventNamesByProject[row.project_id] = names;
  }
  return empty;
}

const BILLING_USAGE_CACHE_TTL_SEC = 60 * 10;
export const getOrganizationBillingUsageCached = cacheablePerDeps(
  'getOrganizationBillingUsage',
  (deps: ServiceDeps, input: IOrganizationBillingUsageInput) =>
    getOrganizationBillingUsage(deps, input),
  BILLING_USAGE_CACHE_TTL_SEC
);

export async function getOrganizationSubscriptionChartEndDate(
  deps: ServiceDeps,
  projectId: string,
  endDate: string
): Promise<string | null> {
  const organization = await getOrganizationByProjectIdCached(deps, projectId);
  if (!organization) {
    return null;
  }
  if (
    organization.subscriptionChartEndDate &&
    new Date(endDate) > organization.subscriptionChartEndDate
  ) {
    return DateTime.fromJSDate(organization.subscriptionChartEndDate)
      .setZone(organization.timezone || DEFAULT_TIMEZONE)
      .toFormat('yyyy-MM-dd HH:mm:ss');
  }

  return endDate;
}

export async function getSettingsForOrganization(
  deps: ServiceDeps,
  organizationId: string
): Promise<{ timezone: string }> {
  const db = deps.db;
  const organization = await db.organization.findUniqueOrThrow({
    where: {
      id: organizationId,
    },
  });

  return {
    timezone: resolveTimezone(deps, organization.id, organization.timezone),
  };
}

// One bad stored zone must not take the whole organization down.
function resolveTimezone(
  deps: ServiceDeps,
  organizationId: string,
  stored: string | null
): string {
  if (!stored) {
    return DEFAULT_TIMEZONE;
  }
  if (isValidTimezone(stored)) {
    return stored;
  }
  deps.logger.warn(
    { organizationId, timezone: stored },
    'organization has an invalid timezone; using UTC'
  );
  return DEFAULT_TIMEZONE;
}

export async function getSettingsForProject(
  deps: ServiceDeps,
  projectId: string
): Promise<{ timezone: string }> {
  const db = deps.db;
  const project = await db.project.findUniqueOrThrow({
    where: {
      id: projectId,
    },
    include: {
      organization: true,
    },
  });

  return {
    timezone: resolveTimezone(
      deps,
      project.organization.id,
      project.organization.timezone
    ),
  };
}

export async function deleteOrganization(
  deps: ServiceDeps,
  organizationId: string
) {
  const db = deps.db;
  return db.organization.delete({
    where: {
      id: organizationId,
    },
  });
}

export async function deleteProjects(deps: ServiceDeps, projectIds: string[]) {
  const db = deps.db;
  const projects = await db.project.findMany({
    where: {
      id: {
        in: projectIds,
      },
    },
  });

  if (projects.length === 0) {
    return;
  }

  await db.project.deleteMany({
    where: {
      id: {
        in: projects.map((project) => project.id),
      },
    },
  });

  return projects;
}

/**
 * The api serves before ClickHouse migrations finish, so a table may be missing.
 * Asks every node: a table only some have must fail its delete and be retried,
 * not be skipped with rows left on the others.
 */
async function findExistingTables(
  deps: ServiceDeps,
  names: string[]
): Promise<Set<string>> {
  const source = deps.config.clickhouseClustered
    ? sql`clusterAllReplicas('{cluster}', system.tables)`
    : sql`system.tables`;
  const rows = await chQuery<{ name: string }>(
    deps,
    sql`SELECT DISTINCT name FROM ${source} WHERE database = currentDatabase() AND name IN ${sql.array('String', names)}`
  );
  return new Set(rows.map((row) => row.name));
}

export async function deleteFromClickhouse(
  deps: ServiceDeps,
  projectIds: string[]
) {
  const ch = deps.ch;
  const { clickhouseClustered } = deps.config;
  const where = sql`project_id IN ${sql.array('String', projectIds)}`;
  const storageName = (name: string) =>
    clickhouseClustered ? `${name}_replicated` : name;
  const existing = await findExistingTables(
    deps,
    PROJECT_TABLES.map((table) => storageName(table.name))
  );
  if (existing.size === 0) {
    // Going on would remove the project from Postgres and strand its rows.
    throw new Error(
      'No project tables found in ClickHouse: check CLICKHOUSE_CLUSTER and the database in CLICKHOUSE_URL'
    );
  }

  for (const { name, isMaterializedView } of PROJECT_TABLES) {
    if (!existing.has(storageName(name))) {
      deps.logger.info({ table: name }, 'Project deletion skips missing table');
      continue;
    }
    const target = replicatedTarget(clickhouseClustered, name);
    // If materialized view, use ALTER TABLE since DELETE is not supported
    const statement = isMaterializedView
      ? sql`ALTER TABLE ${target} DELETE WHERE ${where};`
      : sql`DELETE FROM ${target} WHERE ${where};`;

    const { query, query_params } = statement.toStatement();
    await ch.command({
      query,
      query_params,
      clickhouse_settings: {
        lightweight_deletes_sync: '0',
      },
    });
  }
}

export interface DeleteCronResult {
  organizations: number;
  projects: number;
}

/**
 * Finds organizations scheduled for deletion or orphaned (no admin member),
 * and projects individually scheduled for deletion, then sweeps both out of
 * ClickHouse and Postgres in one pass.
 */
export async function runDeleteCron(
  deps: ServiceDeps
): Promise<DeleteCronResult> {
  const db = deps.db;
  const now = new Date();

  const organizations = await db.organization.findMany({
    where: {
      OR: [
        { deleteAt: { lte: now } },
        { members: { none: { role: { in: [...ORGANIZATION_ADMIN_ROLES] } } } },
      ],
    },
    include: { projects: { select: { id: true } } },
  });

  // Skip paying organizations
  const deletableOrganizations = organizations.filter(
    (organization) =>
      !(organization.hasSubscription && !organization.isWillBeCanceled)
  );

  const scheduledProjects = await db.project.findMany({
    where: { deleteAt: { lte: now } },
    select: { id: true },
  });

  const projectIds = [
    ...new Set([
      ...deletableOrganizations.flatMap((organization) =>
        organization.projects.map((project) => project.id)
      ),
      ...scheduledProjects.map((project) => project.id),
    ]),
  ];

  if (projectIds.length > 0) {
    await deleteFromClickhouse(deps, projectIds);
    await deleteProjects(deps, projectIds);
  }

  for (const organization of deletableOrganizations) {
    await deleteOrganization(deps, organization.id);
  }

  return {
    organizations: deletableOrganizations.length,
    projects: projectIds.length,
  };
}

export async function updateOrganization(
  deps: ServiceDeps,
  input: {
    id: string;
    name: string;
    timezone: string;
  }
) {
  const db = deps.db;
  return db.organization.update({
    where: {
      id: input.id,
    },
    data: {
      name: input.name,
      timezone: input.timezone,
    },
  });
}

/**
 * Schedule the organization and all of its projects for deletion in 24
 * hours (cancelable until then). The hourly `delete` cron removes the
 * projects (and their ClickHouse events) and the organization in a single
 * pass once their `deleteAt` has passed.
 */
export async function scheduleOrganizationDeletion(
  deps: ServiceDeps,
  organizationId: string
): Promise<void> {
  const db = deps.db;
  const organization = await getOrganizationById(deps, organizationId);

  // Require billing to be cancelled first. We don't want to delete an
  // organization that still has a live paid subscription. Once the user has
  // cancelled (the subscription is scheduled to end), deletion is allowed.
  if (organization.hasSubscription && !organization.isWillBeCanceled) {
    throw new TRPCBadRequestError(
      'Please cancel your subscription before deleting this organization.'
    );
  }

  const deleteAt = new Date(Date.now() + DELETE_GRACE_PERIOD_MS);
  await db.$transaction([
    db.project.updateMany({
      where: {
        organizationId,
      },
      data: {
        deleteAt,
      },
    }),
    db.organization.update({
      where: {
        id: organizationId,
      },
      data: {
        deleteAt,
      },
    }),
  ]);
}

export async function cancelOrganizationDeletion(
  deps: ServiceDeps,
  organizationId: string
): Promise<void> {
  const db = deps.db;
  await db.$transaction([
    db.project.updateMany({
      where: {
        organizationId,
      },
      data: {
        deleteAt: null,
      },
    }),
    db.organization.update({
      where: {
        id: organizationId,
      },
      data: {
        deleteAt: null,
      },
    }),
  ]);
}

export type InviteUserResult =
  | { type: 'is_member' }
  | { type: 'is_invited'; invite: Invite };

/**
 * Someone with a verified account joins straight away; anyone else gets an
 * invitation email, which only that address can accept.
 */
export async function inviteUserToOrganization(
  deps: ServiceDeps,
  input: {
    organizationId: string;
    email: string;
    role: InvitableRole;
    projectScope: ProjectScope;
    access: IProjectAccessGrant[];
    invitedById: string;
    headers: Headers;
  }
): Promise<InviteUserResult> {
  const auth = requireAuth(deps);
  const email = input.email.toLowerCase();
  const access = input.projectScope === 'all' ? [] : input.access;
  await assertProjectsInOrganization(deps, input.organizationId, access);

  const existingUser = await deps.db.user.findFirst({
    where: { email: { equals: email, mode: 'insensitive' } },
    select: { id: true, emailVerified: true },
  });

  // Only a verified address may join without the link: anyone can register
  // an unverified account under someone else's email.
  if (existingUser?.emailVerified) {
    const member = await asTrpcError(
      auth.api.addMember({
        body: {
          userId: existingUser.id,
          organizationId: input.organizationId,
          role: input.role,
          projectScope: input.projectScope,
          invitedById: input.invitedById,
        },
      })
    );
    await deps.db.$transaction(
      writeMemberProjects(deps, member.id, input.projectScope, access)
    );
    await clearMemberAccessCache(deps, member);
    return { type: 'is_member' };
  }

  const invitation = await asTrpcError(
    auth.api.createInvitation({
      headers: input.headers,
      body: {
        email,
        organizationId: input.organizationId,
        role: input.role,
        projectScope: input.projectScope,
      },
    })
  );
  // better-auth would store the grants as a JSON string. Accepted before this
  // lands, the invite gives `selected` with no projects: nothing, not all.
  const invite = await deps.db.invite.update({
    where: { id: invitation.id },
    data: { projectAccess: access },
  });
  return { type: 'is_invited', invite };
}

export async function getInviteOrThrow(
  deps: ServiceDeps,
  inviteId: string
): Promise<Invite> {
  const db = deps.db;
  return db.invite.findUniqueOrThrow({
    where: {
      id: inviteId,
    },
  });
}

export async function revokeInvite(
  deps: ServiceDeps,
  input: { inviteId: string; headers: Headers }
): Promise<void> {
  await asTrpcError(
    requireAuth(deps).api.cancelInvitation({
      headers: input.headers,
      body: { invitationId: input.inviteId },
    })
  );
}

/**
 * better-auth counts the owners before it deletes, outside any transaction, so
 * two owners removing each other at once could leave none, and an organization
 * without an admin is deleted.
 */
async function withMemberRemovalLock(
  deps: ServiceDeps,
  organizationId: string,
  remove: () => Promise<void>
): Promise<void> {
  const key = `lock:remove-member:${organizationId}`;
  const token = randomUUID();
  const acquired = await deps.redis.set(
    key,
    token,
    'PX',
    MEMBER_REMOVAL_LOCK_MS,
    'NX'
  );
  if (acquired !== 'OK') {
    throw new TRPCBadRequestError(
      'Another member is being removed right now. Try again in a moment.'
    );
  }
  try {
    await remove();
  } finally {
    // The removal has already been decided; an unreleased lock expires by itself.
    await deps.redis
      .eval(RELEASE_OWN_LOCK, 1, key, token)
      .catch((error: unknown) => {
        deps.logger.warn(
          { err: error, organizationId },
          'Member removal lock not released'
        );
      });
  }
}

/** better-auth refuses to remove the last owner, and an owner unless by one. */
export async function removeOrganizationMember(
  deps: ServiceDeps,
  input: {
    organizationId: string;
    memberId: string;
    requestedByUserId: string;
    headers: Headers;
  }
): Promise<void> {
  const member = await deps.db.member.findFirst({
    where: { id: input.memberId, organizationId: input.organizationId },
    select: { userId: true },
  });
  if (!member) {
    throw new TRPCNotFoundError('Member not found');
  }
  if (member.userId === input.requestedByUserId) {
    throw new TRPCBadRequestError(
      'You cannot remove yourself from the organization'
    );
  }
  await withMemberRemovalLock(deps, input.organizationId, async () => {
    await asTrpcError(
      requireAuth(deps).api.removeMember({
        headers: input.headers,
        body: {
          organizationId: input.organizationId,
          memberIdOrEmail: input.memberId,
        },
      })
    );
  });
}

/**
 * A grant may only name a project inside the organization it is granted in.
 * Without this an admin of one organization could grant access to another
 * organization's projects.
 */
async function assertProjectsInOrganization(
  deps: ServiceDeps,
  organizationId: string,
  access: { projectId: string }[]
) {
  const projectIds = [...new Set(access.map((grant) => grant.projectId))];
  if (projectIds.length === 0) {
    return;
  }
  const found = await deps.db.project.findMany({
    where: { id: { in: projectIds }, organizationId },
    select: { id: true },
  });
  if (found.length !== projectIds.length) {
    const known = new Set(found.map((project) => project.id));
    const unknown = projectIds.filter((id) => !known.has(id));
    throw new TRPCBadRequestError(
      `Project not in this organization: ${unknown.join(', ')}`
    );
  }
}

export async function updateOrganizationMemberAccess(
  deps: ServiceDeps,
  input: {
    organizationId: string;
    targetUserId: string;
    projectScope: ProjectScope;
    access: IProjectAccessGrant[];
  }
): Promise<void> {
  const db = deps.db;

  // The rows below are keyed on a user this never confirmed was a member, so
  // an unknown id silently produced access rows for a non-member.
  const member = await db.member.findFirst({
    where: {
      userId: input.targetUserId,
      organizationId: input.organizationId,
    },
    select: { id: true, role: true },
  });
  if (!member) {
    throw new TRPCNotFoundError('User is not a member of this organization');
  }
  const isOwner = normalizeOrganizationRole(member.role) === 'owner';
  if (isOwner && input.projectScope === 'selected') {
    throw new TRPCBadRequestError(
      'An owner always has access to every project'
    );
  }
  const access = input.projectScope === 'all' ? [] : input.access;
  await assertProjectsInOrganization(deps, input.organizationId, access);

  await db.$transaction(
    writeMemberProjects(deps, member.id, input.projectScope, access)
  );
  await clearMemberAccessCache(deps, {
    userId: input.targetUserId,
    organizationId: input.organizationId,
  });
}

export function createOrganizationService(
  deps: ServiceDeps,
  _services: () => Services
) {
  return {
    get: (organizationId: string): ReturnType<typeof getOrganizationById> =>
      getOrganizationById(deps, organizationId),
    list: (userId: string | null): ReturnType<typeof getOrganizations> =>
      getOrganizations(deps, userId),
    update: (input: {
      id: string;
      name: string;
      timezone: string;
    }): ReturnType<typeof updateOrganization> =>
      updateOrganization(deps, input),
    scheduleDeletion: (organizationId: string): Promise<void> =>
      scheduleOrganizationDeletion(deps, organizationId),
    cancelDeletion: (organizationId: string): Promise<void> =>
      cancelOrganizationDeletion(deps, organizationId),
    inviteUser: (
      input: Parameters<typeof inviteUserToOrganization>[1]
    ): Promise<InviteUserResult> => inviteUserToOrganization(deps, input),
    getInviteOrThrow: (inviteId: string): Promise<Invite> =>
      getInviteOrThrow(deps, inviteId),
    revokeInvite: (input: Parameters<typeof revokeInvite>[1]): Promise<void> =>
      revokeInvite(deps, input),
    removeMember: (
      input: Parameters<typeof removeOrganizationMember>[1]
    ): Promise<void> => removeOrganizationMember(deps, input),
    updateMemberAccess: (
      input: Parameters<typeof updateOrganizationMemberAccess>[1]
    ): Promise<void> => updateOrganizationMemberAccess(deps, input),
    members: (organizationId: string): Promise<IServiceMember[]> =>
      getMembers(deps, organizationId),
    invitations: (organizationId: string): Promise<IServiceInvite[]> =>
      getInvites(deps, organizationId),
    getInvite: (inviteId: string): ReturnType<typeof getInviteById> =>
      getInviteById(deps, inviteId),
    acceptInvite: (input: {
      inviteId: string;
      headers: Headers;
    }): Promise<{ organizationId: string }> => acceptInvite(deps, input),
    runDeleteCron: (): Promise<DeleteCronResult> => runDeleteCron(deps),
  };
}
