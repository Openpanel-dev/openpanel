import type { Db } from '../context';
import { als } from './als-session';

export const SSO_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

// Keep an unlinked owner able to repair SSO until an active owner is linked.
// A linked owner must always present fresh proof, even if they are the only one.
async function pendingSso(db: Db, userId: string, sessionId: string) {
  const cutoff = new Date(Date.now() - SSO_MAX_AGE_MS);
  const rows = await db.$queryRaw<{ organizationId: string }[]>`
    SELECT c."organizationId"
    FROM organization_sso c
    JOIN members m ON m."organizationId" = c."organizationId"
    LEFT JOIN organization_sso_identities i
      ON i."memberId" = m.id AND i."connectionId" = c.id
    WHERE m."userId" = ${userId} AND c."requireSso"
      AND (m.role <> 'owner' OR i.id IS NOT NULL OR EXISTS (
        SELECT 1 FROM organization_sso_identities other
        JOIN members owner ON owner.id = other."memberId"
        JOIN users u ON u.id = owner."userId"
        WHERE other."connectionId" = c.id AND owner.role = 'owner'
          AND owner."organizationId" = c."organizationId" AND u."deletedAt" IS NULL
      ))
      AND NOT EXISTS (
        SELECT 1 FROM organization_sso_verifications v
        JOIN sessions s ON s.id = v."sessionId"
        WHERE v."identityId" = i.id AND s.id = ${sessionId}
          AND s."userId" = m."userId" AND s."expiresAt" > NOW()
          AND v."verifiedAt" > ${cutoff}
      )
  `;
  return new Set(rows.map((row) => row.organizationId));
}

// Memoize only inside this request. Redis membership grants are shared by devices.
export async function ssoChallenges(userId: string) {
  const scope = als.getStore();
  if (!scope?.sessionId) {
    return new Set<string>();
  }
  if (scope.sso?.userId !== userId) {
    const { sessionId } = scope;
    scope.sso = {
      userId,
      pending: import('../context').then(async ({ unscopedDb }) =>
        pendingSso(await unscopedDb(), userId, sessionId)
      ),
    };
  }
  return scope.sso.pending;
}
