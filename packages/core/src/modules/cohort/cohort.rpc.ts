// `protectedProcedure` runs `enforceAccess` BEFORE the input parser, and it only
// sees a TOP-LEVEL `projectId` / `organizationId`, so handlers that resolve a
// project from another id keep their own explicit check.

import { z } from 'zod';
import { createTRPCRouter, protectedProcedure } from '../../rpc/base';
import { TRPCBadRequestError, TRPCNotFoundError } from '../../rpc/errors';
import { getSettingsForProject } from '../organization/organization.service';
import { zChartEventFilter, zRange } from '../report/report.constants';
import { getChartStartEndDate } from '../report/src/chart-dates';
import {
  zCohortDefinition,
  zCohortInput,
  zCohortUpdate,
} from './cohort.constants';
import {
  assertCohortDefinitionSupported,
  cohortMaterializeLimit,
  computeCohort,
  countCohort,
  deleteCohortMembership,
  getCohortCount,
  getCohortEventsPerDay,
  getCohortMemberEvents,
  getCohortMemberRoutes,
  getCohortMembers,
  listCohortMemberProfiles,
  UnsupportedCohortFilterError,
} from './cohort.service';

/**
 * Bounds the event scan behind `mostEvents` and `popularRoutes`. The cohort page
 * passes no range, so this is what it shows.
 */
const COHORT_ACTIVITY_DEFAULT_RANGE = '3m';

/**
 * The lowest cap on an explicit `exportProfiles` limit. Lowering
 * COHORT_MATERIALIZE_LIMIT below this must not shrink what a paging caller may
 * ask for in one request.
 */
const EXPORT_PROFILES_LIMIT_FLOOR = 10_000;

// Refused on save and preview, so the builder shows why instead of the refresh
// job failing later or, worse, the cohort matching everyone.
function requireSupportedDefinition(
  projectId: string,
  definition: Parameters<typeof assertCohortDefinitionSupported>[1]
): void {
  try {
    assertCohortDefinitionSupported(projectId, definition);
  } catch (error) {
    if (error instanceof UnsupportedCohortFilterError) {
      throw new TRPCBadRequestError(error.message);
    }
    throw error;
  }
}

const zCohortActivityInput = z.object({
  projectId: z.string(),
  cohortId: z.string(),
  range: zRange.default(COHORT_ACTIVITY_DEFAULT_RANGE),
  startDate: z.string().nullish(),
  endDate: z.string().nullish(),
});

export const cohortRouter = createTRPCRouter({
  list: protectedProcedure
    .input(
      z.object({
        projectId: z.string(),
        includeCount: z.boolean().optional().default(false),
      })
    )
    .query(async ({ input, ctx }) => {
      const userId = ctx.session.userId;
      await ctx.services.auth.requireProjectAccess({
        userId,
        projectId: input.projectId,
        level: 'read',
      });

      const db = ctx.db;
      const cohorts = await db.cohort.findMany({
        where: { projectId: input.projectId },
        orderBy: { createdAt: 'desc' },
      });

      if (input.includeCount) {
        return cohorts.map((cohort) => ({
          ...cohort,
          currentCount: cohort.profileCount ?? 0,
        }));
      }

      return cohorts;
    }),

  get: protectedProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ input, ctx }) => {
      const userId = ctx.session.userId;
      const db = ctx.db;
      const cohort = await db.cohort.findUnique({
        where: { id: input.id },
      });

      if (!cohort) {
        throw new TRPCNotFoundError('Cohort not found');
      }

      await ctx.services.auth.requireProjectAccess({
        userId,
        projectId: cohort.projectId,
        level: 'read',
      });

      return cohort;
    }),

  create: protectedProcedure
    .input(zCohortInput)
    .mutation(async ({ input, ctx }) => {
      const userId = ctx.session.userId;
      await ctx.services.auth.requireProjectAccess({
        userId,
        projectId: input.projectId,
        level: 'write',
      });
      requireSupportedDefinition(input.projectId, input.definition);

      const db = ctx.db;
      const cohort = await db.cohort.create({
        data: {
          name: input.name,
          description: input.description,
          projectId: input.projectId,
          definition: input.definition,
          isStatic: input.isStatic,
        },
      });

      await ctx.services.cohort.enqueueCompute(cohort.id);

      return cohort;
    }),

  update: protectedProcedure
    .input(zCohortUpdate)
    .mutation(async ({ input, ctx }) => {
      const userId = ctx.session.userId;
      const { id, ...data } = input;

      const db = ctx.db;
      const existingCohort = await db.cohort.findUnique({ where: { id } });

      if (!existingCohort) {
        throw new TRPCNotFoundError('Cohort not found');
      }

      await ctx.services.auth.requireProjectAccess({
        userId,
        projectId: existingCohort.projectId,
        level: 'write',
      });
      if (data.definition) {
        requireSupportedDefinition(existingCohort.projectId, data.definition);
      }

      const cohort = await db.cohort.update({
        where: { id },
        data: {
          ...(data.name && { name: data.name }),
          ...(data.description !== undefined && {
            description: data.description,
          }),
          ...(data.definition && { definition: data.definition }),
          ...(data.isStatic !== undefined && { isStatic: data.isStatic }),
        },
      });

      if (data.definition) {
        await ctx.services.cohort.enqueueCompute(cohort.id);
      }

      return cohort;
    }),

  delete: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ input, ctx }) => {
      const userId = ctx.session.userId;
      const db = ctx.db;
      const cohort = await db.cohort.findUnique({
        where: { id: input.id },
      });

      if (!cohort) {
        throw new TRPCNotFoundError('Cohort not found');
      }

      await ctx.services.auth.requireProjectAccess({
        userId,
        projectId: cohort.projectId,
        level: 'write',
      });

      await db.cohort.delete({ where: { id: input.id } });

      deleteCohortMembership(ctx, input.id, cohort.projectId).catch((err) => {
        ctx.logger.error({ err }, 'Failed to cleanup cohort CH data');
      });

      return { success: true };
    }),

  duplicate: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ input, ctx }) => {
      const cohort = await ctx.db.cohort.findUnique({
        where: { id: input.id },
      });

      if (!cohort) {
        throw new TRPCNotFoundError('Cohort not found');
      }

      await ctx.services.auth.requireProjectAccess({
        userId: ctx.session.userId,
        projectId: cohort.projectId,
        level: 'write',
      });

      requireSupportedDefinition(cohort.projectId, cohort.definition);

      return ctx.services.cohort.duplicate(cohort);
    }),

  listProfiles: protectedProcedure
    .input(
      z.object({
        projectId: z.string(),
        cohortId: z.string(),
        cursor: z.number().optional(),
        take: z.number().default(50),
        search: z.string().optional(),
        filters: z.array(zChartEventFilter).default([]),
      })
    )
    .query(async ({ input, ctx }) => {
      const userId = ctx.session.userId;
      await ctx.services.auth.requireProjectAccess({
        userId,
        projectId: input.projectId,
        level: 'read',
      });

      const { data, count } = await listCohortMemberProfiles(ctx, input);
      return {
        data,
        meta: { count, pageCount: input.take },
      };
    }),

  mostEvents: protectedProcedure
    .input(zCohortActivityInput)
    .query(async ({ input, ctx }) => {
      const userId = ctx.session.userId;
      await ctx.services.auth.requireProjectAccess({
        userId,
        projectId: input.projectId,
        level: 'read',
      });

      const { timezone } = await getSettingsForProject(ctx, input.projectId);
      return getCohortMemberEvents(
        ctx,
        input.projectId,
        input.cohortId,
        getChartStartEndDate(input, timezone)
      );
    }),

  eventsPerDay: protectedProcedure
    .input(z.object({ projectId: z.string(), cohortId: z.string() }))
    .query(async ({ input, ctx }) => {
      const userId = ctx.session.userId;
      await ctx.services.auth.requireProjectAccess({
        userId,
        projectId: input.projectId,
        level: 'read',
      });

      return getCohortEventsPerDay(ctx, input.projectId, input.cohortId);
    }),

  popularRoutes: protectedProcedure
    .input(zCohortActivityInput)
    .query(async ({ input, ctx }) => {
      const userId = ctx.session.userId;
      await ctx.services.auth.requireProjectAccess({
        userId,
        projectId: input.projectId,
        level: 'read',
      });

      const { timezone } = await getSettingsForProject(ctx, input.projectId);
      return getCohortMemberRoutes(
        ctx,
        input.projectId,
        input.cohortId,
        getChartStartEndDate(input, timezone)
      );
    }),

  getCount: protectedProcedure
    .input(z.object({ cohortId: z.string() }))
    .query(async ({ input, ctx }) => {
      const userId = ctx.session.userId;
      const db = ctx.db;
      const cohort = await db.cohort.findUnique({
        where: { id: input.cohortId },
      });

      if (!cohort) {
        throw new TRPCNotFoundError('Cohort not found');
      }

      await ctx.services.auth.requireProjectAccess({
        userId,
        projectId: cohort.projectId,
        level: 'read',
      });

      const count = await getCohortCount(ctx, input.cohortId, cohort.projectId);
      return { count };
    }),

  preview: protectedProcedure
    .input(
      z.object({
        projectId: z.string(),
        definition: zCohortDefinition,
      })
    )
    .query(async ({ input, ctx }) => {
      const userId = ctx.session.userId;
      await ctx.services.auth.requireProjectAccess({
        userId,
        projectId: input.projectId,
        level: 'read',
      });
      requireSupportedDefinition(input.projectId, input.definition);

      const count = await countCohort(ctx, input.projectId, input.definition);
      const sampleProfiles = await computeCohort(
        ctx,
        input.projectId,
        input.definition,
        10
      );
      return { count, sampleProfiles };
    }),

  exportProfiles: protectedProcedure
    .input(
      z.object({
        cohortId: z.string(),
        limit: z.number().int().min(1).optional(),
        offset: z.number().int().min(0).default(0),
      })
    )
    .query(async ({ input, ctx }) => {
      // With no limit the query has no LIMIT, so the file holds every stored
      // member. COHORT_MATERIALIZE_LIMIT cannot bound that: it only caps what a
      // compute stores, and a static cohort is never recomputed, so it keeps the
      // members stored under a higher setting. An explicit limit is capped at the
      // larger of that setting and the old fixed 10,000. A larger one is refused,
      // not clamped: clamping would bring back a silently short file. The cap
      // depends on config, which the zod schema cannot see.
      const maxLimit = Math.max(
        cohortMaterializeLimit(ctx.config),
        EXPORT_PROFILES_LIMIT_FLOOR
      );
      if (input.limit !== undefined && input.limit > maxLimit) {
        throw new TRPCBadRequestError(`limit must be at most ${maxLimit}`);
      }

      const userId = ctx.session.userId;
      const db = ctx.db;
      const cohort = await db.cohort.findUnique({
        where: { id: input.cohortId },
      });

      if (!cohort) {
        throw new TRPCNotFoundError('Cohort not found');
      }

      await ctx.services.auth.requireProjectAccess({
        userId,
        projectId: cohort.projectId,
        level: 'read',
      });

      const result = await getCohortMembers(
        ctx,
        input.cohortId,
        cohort.projectId,
        {
          limit: input.limit,
          offset: input.offset,
        }
      );

      return {
        profileIds: result.profileIds,
        total: result.total,
        cohortName: cohort.name,
      };
    }),

  refresh: protectedProcedure
    .input(z.object({ cohortId: z.string() }))
    .mutation(async ({ input, ctx }) => {
      const userId = ctx.session.userId;
      const db = ctx.db;
      const cohort = await db.cohort.findUnique({
        where: { id: input.cohortId },
      });

      if (!cohort) {
        throw new TRPCNotFoundError('Cohort not found');
      }

      await ctx.services.auth.requireProjectAccess({
        userId,
        projectId: cohort.projectId,
        level: 'write',
      });

      if (cohort.isStatic) {
        throw new Error(
          'Cannot refresh static cohorts — they are one-time snapshots'
        );
      }

      await ctx.services.cohort.enqueueCompute(input.cohortId);

      return { success: true };
    }),
});
