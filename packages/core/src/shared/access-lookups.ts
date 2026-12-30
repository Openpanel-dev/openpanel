// The Prisma-backed access lookups, a sibling of `modules/auth/src/access.ts`
// so that ladder stays importable with no database. Two lookups are `cacheable`
// on their ARGUMENTS and so cannot take a `ServiceDeps` parameter; Postgres
// comes from `context.ts`'s `unscopedDb` (the same client as `ctx.db`).
//
// `getProjectById` is spelled here because `shared/` sits below `modules/`.

import type {
  AccessLevel,
  Member,
  ProjectScope,
} from '@openpanel/db/src/prisma-client';
import { cacheable } from '@openpanel/redis';
import type { Db } from '../context';
import { ssoChallenges } from './sso-access';

// Lazy: `context.ts` value-imports `services.ts`, and a static import would
// drag the whole services graph into everything that reaches this file.
function unscopedDb() {
  return import('../context').then((m) => m.unscopedDb());
}

/** The project row the access ladder reads. */
export async function getProjectById(
  projectId: string
): Promise<{ organizationId: string | null } | null> {
  const db = await unscopedDb();
  return db.project.findUnique({ where: { id: projectId } });
}

/**
 * Removing a member or narrowing their grants must take effect on every api
 * process at once, so access answers live in Redis only.
 */
const REVOCABLE_CACHE_OPTIONS = { localCache: false } as const;

export interface IProjectAccess {
  level: AccessLevel;
}

/** Access levels that may mutate. `admin` is a superset of `write`. */
const WRITE_LEVELS: ReadonlySet<AccessLevel> = new Set<AccessLevel>([
  'write',
  'admin',
]);

export function canWriteProject(access: IProjectAccess | null): boolean {
  return !!access && WRITE_LEVELS.has(access.level);
}

/** The one role that only reads. Spelled here so `shared/` carries no other role vocabulary. */
const READ_ONLY_ROLE = 'viewer';

/**
 * The project access rule, pure so tests and the access snapshot can run it
 * without a database. `all` follows every project of the organization;
 * `selected` means the member's rows and nothing else. A row's `level` only
 * ever restricts below what the role gives.
 */
export function resolveProjectAccess(member: {
  role: string;
  projectScope: ProjectScope;
  grant: { level: AccessLevel | null } | null;
}): IProjectAccess | null {
  const roleLevel: AccessLevel =
    member.role === READ_ONLY_ROLE ? 'read' : 'write';
  if (member.projectScope === 'all') {
    return { level: roleLevel };
  }
  if (!member.grant) {
    return null;
  }
  if (roleLevel === 'read') {
    return { level: 'read' };
  }
  return { level: member.grant.level ?? roleLevel };
}

interface MemberGrant {
  projectId: string;
  level: AccessLevel | null;
}

/** One membership's role, scope and selected projects, or null when there is none. */
export function getMemberProjectGrants(
  db: Db,
  { userId, organizationId }: { userId: string; organizationId: string }
): Promise<{
  role: string;
  projectScope: ProjectScope;
  projects: MemberGrant[];
} | null> {
  return db.member.findFirst({
    where: { organizationId, userId },
    select: {
      role: true,
      projectScope: true,
      projects: { select: { projectId: true, level: true } },
    },
  });
}

/**
 * A `selected`-scope member who creates a project gets it in their selection,
 * or they cannot open what they just made. Run it in the creating transaction.
 */
export async function grantProjectToCreator(
  db: Pick<Db, 'member' | 'memberProject'>,
  {
    userId,
    organizationId,
    projectId,
  }: { userId: string; organizationId: string; projectId: string }
): Promise<void> {
  const member = await db.member.findFirst({
    where: { organizationId, userId, projectScope: 'selected' },
    select: { id: true },
  });
  if (!member) {
    return;
  }
  await db.memberProject.create({
    data: { memberId: member.id, projectId },
  });
}

/**
 * Emails of the members who can open one project, by the same rule as
 * `getProjectAccess`. Per-project mail (weekly digests, notification rules)
 * goes through this: mailing every member of the organization sends a
 * `selected`-scope member reports for projects they cannot see.
 */
export async function listProjectMemberEmails(
  db: Db,
  { organizationId, projectId }: { organizationId: string; projectId: string }
): Promise<string[]> {
  const members = await db.member.findMany({
    where: { organizationId, user: { deletedAt: null } },
    select: {
      role: true,
      projectScope: true,
      projects: { select: { projectId: true, level: true } },
      user: { select: { email: true } },
    },
  });

  const emails = new Set<string>();
  for (const member of members) {
    const email = member.user?.email;
    if (!email) {
      continue;
    }
    const access = resolveProjectAccess({
      role: member.role,
      projectScope: member.projectScope,
      grant: member.projects.find((row) => row.projectId === projectId) ?? null,
    });
    if (access) {
      emails.add(email);
    }
  }
  return [...emails];
}

/**
 * Resolve a user's access to one project.
 *
 * Returns a single shape, `{ level }` or `null`, on purpose: returning `true`
 * for some members forced callers into a `typeof access !== 'boolean'` dance
 * and 26 of 29 mutating procedures skipped the level check (GHSA-f9rx-pxgw-c6rg).
 * With one shape, omitting the check is a type error.
 *
 * The cache key is versioned: changing the rule or the return shape without
 * renaming it would serve old entries for up to 5 minutes across a rolling
 * deploy.
 */
const cachedProjectAccess = cacheable(
  'getProjectAccessV3',
  async ({
    userId,
    projectId,
  }: {
    userId: string;
    projectId: string;
  }): Promise<IProjectAccess | null> => {
    try {
      const project = await getProjectById(projectId);
      if (!project?.organizationId) {
        return null;
      }

      const member = await getMemberProjectGrants(await unscopedDb(), {
        userId,
        organizationId: project.organizationId,
      });

      if (!member) {
        return null;
      }

      return resolveProjectAccess({
        role: member.role,
        projectScope: member.projectScope,
        grant:
          member.projects.find((row) => row.projectId === projectId) ?? null,
      });
    } catch (_err) {
      return null;
    }
  },
  60 * 5,
  REVOCABLE_CACHE_OPTIONS
);

// Check the workspace *before* the shared user cache, including for
// procedures that only learn the project from a report or client id.
export const getProjectAccess = Object.assign(
  async (args: Parameters<typeof cachedProjectAccess>[0]) => {
    const pending = await ssoChallenges(await unscopedDb(), args.userId);
    if (
      pending.size > 0 &&
      pending.has((await getProjectById(args.projectId))?.organizationId ?? '')
    ) {
      return null;
    }
    return cachedProjectAccess(args);
  },
  { clear: cachedProjectAccess.clear }
);

export type IOrganizationAccess = Member;

// V3: roles are stored under their new names, and V2 entries carry the old ones.
const cachedOrganizationAccess = cacheable(
  'getOrganizationAccessV3',
  async ({
    userId,
    organizationId,
  }: {
    userId: string;
    organizationId: string;
  }): Promise<IOrganizationAccess | null> => {
    const db = await unscopedDb();
    return db.member.findFirst({
      where: {
        userId,
        organizationId,
      },
    });
  },
  60 * 5,
  REVOCABLE_CACHE_OPTIONS
);

export const getOrganizationAccess = Object.assign(
  async (args: Parameters<typeof cachedOrganizationAccess>[0]) => {
    const pending = await ssoChallenges(await unscopedDb(), args.userId);
    if (pending.has(args.organizationId)) {
      return null;
    }
    return cachedOrganizationAccess(args);
  },
  { clear: cachedOrganizationAccess.clear }
);

export async function getClientAccess({
  userId,
  clientId,
}: {
  userId: string;
  clientId: string;
}) {
  const db = await unscopedDb();
  const client = await db.client.findFirst({
    where: {
      id: clientId,
    },
  });

  if (!client) {
    return false;
  }

  if (client.projectId) {
    return getProjectAccess({ userId, projectId: client.projectId });
  }

  if (client.organizationId) {
    return getOrganizationAccess({
      userId,
      organizationId: client.organizationId,
    });
  }

  return false;
}
