// Both buffers are this module's domain: the profile buffer (Redis -> ClickHouse
// `profiles`) and the profile-backfill buffer, which patches a session's `profile_id`
// once a device is identified after the session row was written.

import { z } from 'zod';
import { defineJob } from '../../jobs/define';

const FLUSH_PROFILES_INTERVAL_MS = 10_000;
const FLUSH_PROFILE_BACKFILL_INTERVAL_MS = 30_000;
// A delete visits every part of a table, so requests are collected first.
const PROFILE_DELETION_CRON = '15 */6 * * *';
// The first of the month, well between two deletion runs.
const DELETED_ROWS_PURGE_CRON = '0 2 1 * *';

/** This module's fragment of the `cron` queue's jobs. */
export const profileCronJobs = {
  flushProfiles: defineJob({
    payload: z.null(),
    cron: { every: FLUSH_PROFILES_INTERVAL_MS },
    handler: async ({ ctx }) => {
      await ctx.buffers.profile.tryFlush({ trigger: 'cron' });
    },
  }),
  flushProfileBackfill: defineJob({
    payload: z.null(),
    cron: { every: FLUSH_PROFILE_BACKFILL_INTERVAL_MS },
    handler: async ({ ctx }) => {
      await ctx.buffers.profileBackfill.tryFlush({ trigger: 'cron' });
    },
  }),
  profileDeletion: defineJob({
    payload: z.null(),
    cron: { pattern: PROFILE_DELETION_CRON },
    handler: async ({ ctx }) => {
      await ctx.services.profileDeletion.runDue();
    },
  }),
  deletedRowsPurge: defineJob({
    payload: z.null(),
    cron: { pattern: DELETED_ROWS_PURGE_CRON },
    handler: async ({ ctx }) => {
      await ctx.services.profileDeletion.purgeDeletedRows();
    },
  }),
};
