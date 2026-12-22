import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { db } from '../prisma-client';
import { up } from './31-owner-project-scope';

const PREFIX = 'm31';
const ORG_ID = `${PREFIX}-org`;
const PROJECT_ID = `${PREFIX}-project`;

const id = (name: string) => `${PREFIX}-${name}`;

async function cleanUp() {
  await db.organization.deleteMany({ where: { id: ORG_ID } });
  await db.user.deleteMany({ where: { id: { startsWith: `${PREFIX}-` } } });
}

async function seed() {
  await db.user.createMany({
    data: [
      { id: id('owner'), email: 'm31-owner@test' },
      { id: id('admin'), email: 'm31-admin@test' },
    ],
  });
  await db.organization.create({
    data: {
      id: ORG_ID,
      name: 'M31',
      slug: ORG_ID,
      createdByUserId: id('owner'),
    },
  });
  await db.project.create({
    data: { id: PROJECT_ID, name: 'M31', organizationId: ORG_ID },
  });
  for (const [name, role] of [
    ['owner', 'owner'],
    ['admin', 'admin'],
  ] as const) {
    await db.member.create({
      data: {
        organizationId: ORG_ID,
        userId: id(name),
        role,
        projectScope: 'selected',
        projects: { create: { projectId: PROJECT_ID } },
      },
    });
  }
}

function snapshot() {
  return db.member.findMany({
    where: { organizationId: ORG_ID },
    select: {
      role: true,
      projectScope: true,
      projects: { select: { projectId: true } },
    },
    orderBy: { role: 'asc' },
  });
}

describe('31-owner-project-scope', () => {
  beforeAll(async () => {
    await cleanUp();
    await seed();
  });

  afterAll(cleanUp);

  it('gives owners every project and leaves restricted admins alone', async () => {
    await up();
    expect(await snapshot()).toEqual([
      {
        role: 'admin',
        projectScope: 'selected',
        projects: [{ projectId: PROJECT_ID }],
      },
      { role: 'owner', projectScope: 'all', projects: [] },
    ]);
  });

  it('is a no-op on a second run', async () => {
    const before = await snapshot();
    await up();
    expect(await snapshot()).toEqual(before);
  });
});
