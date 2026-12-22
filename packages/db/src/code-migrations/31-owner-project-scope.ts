import { db } from '../prisma-client';
import { getIsDry, printBoxMessage } from './helpers';

/**
 * Owners see every project. Migration 26 copied `project_access` rows onto
 * owners too, and the members page let an admin narrow an owner, so a few
 * owners ended up locked out of projects in their own organization, with no
 * one left who could grant them back.
 *
 * Idempotent: only owners still on `selected` are touched.
 */

interface Count {
  count: bigint;
}

async function countRestrictedOwners(): Promise<number> {
  const rows = await db.$queryRaw<Count[]>`
    SELECT COUNT(*) AS count FROM members
    WHERE role = 'owner' AND "projectScope" = 'selected'
  `;
  return Number(rows[0]?.count ?? 0);
}

function dropOwnerSelections() {
  return db.$executeRaw`
    DELETE FROM member_projects mp
    USING members m
    WHERE m.id = mp."memberId"
      AND m.role = 'owner'
      AND m."projectScope" = 'selected'
  `;
}

function widenOwners() {
  return db.$executeRaw`
    UPDATE members SET "projectScope" = 'all'
    WHERE role = 'owner' AND "projectScope" = 'selected'
  `;
}

export async function up() {
  if (getIsDry()) {
    printBoxMessage('🧪 Dry run: owner project scope', [
      `Owners to give every project: ${await countRestrictedOwners()}`,
    ]);
    return;
  }

  const [rowsDropped, owners] = await db.$transaction([
    dropOwnerSelections(),
    widenOwners(),
  ]);

  printBoxMessage('✅ Owner project scope', [
    `Owners given every project: ${owners}`,
    `member_projects rows removed: ${rowsDropped}`,
  ]);
}
