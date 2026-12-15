import { z } from 'zod';

// Ids travel to ClickHouse as a URL parameter, which it caps at 128 KB.
const MAX_PROFILE_ID_LENGTH = 1000;

export const zProfileDeletionParams = z.object({
  id: z.string(),
  profileId: z.string().min(1).max(MAX_PROFILE_ID_LENGTH),
});

export const zProfileDeletionStatusParams = z.object({
  id: z.string(),
  requestId: z.uuid(),
});
