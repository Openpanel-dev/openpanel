import type { Db, Session } from '../../../context';

const DEMO_SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 30 * 365;
const DEMO_SESSION_ID = '1';

/** The demo deployment signs every visitor in as one user, with no cookie. */
export async function createDemoSession(
  db: Db,
  userId: string
): Promise<Session> {
  const user = await db.user.findUniqueOrThrow({ where: { id: userId } });
  const now = new Date();
  return {
    user,
    userId: user.id,
    session: {
      id: DEMO_SESSION_ID,
      token: DEMO_SESSION_ID,
      userId: user.id,
      expiresAt: new Date(now.getTime() + DEMO_SESSION_TTL_MS),
      ipAddress: null,
      userAgent: null,
      activeOrganizationId: null,
      createdAt: now,
      updatedAt: now,
    },
  };
}
