import { z } from 'zod';

// Postgres refuses an index entry over about 2700 bytes, project id included.
const MAX_PROFILE_ID_BYTES = 2000;
const utf8 = new TextEncoder();

export const zDeletableProfileId = z
  .string()
  .min(1)
  .refine((id) => utf8.encode(id).length <= MAX_PROFILE_ID_BYTES, {
    error: `must be at most ${MAX_PROFILE_ID_BYTES} bytes`,
  });

export const zProfileDeletionParams = z.object({
  id: z.string(),
  profileId: zDeletableProfileId,
});

export const zProfileDeletionRef = z.object({
  projectId: z.string(),
  profileId: zDeletableProfileId,
});

export const zProfileDeletionStatusParams = z.object({
  id: z.string(),
  requestId: z.uuid(),
});
