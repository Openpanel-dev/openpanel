-- Code migrations run after this file. An install upgrading from before code
-- migration 29 would find the columns below already gone, so the data steps
-- that read them run here first. Each one only touches rows still in the old
-- shape, so it is a no-op where 29 and 30 have run.

-- Duplicate accounts for the same user, provider and IdP id: keep the copy
-- with an email, else the oldest (code migration 29).
DELETE FROM "public"."accounts" a
USING "public"."accounts" b
WHERE a."providerId" IS NOT NULL
  AND b."userId" = a."userId"
  AND b.provider = a.provider
  AND b."providerId" = a."providerId"
  AND (b.email IS NULL, b."createdAt", b.id) < (a.email IS NULL, a."createdAt", a.id);

UPDATE "public"."accounts"
SET "accountId" = "providerId"
WHERE provider IN ('google', 'github')
  AND "providerId" IS NOT NULL
  AND "accountId" IS NULL;

-- Roles under their new names before the API boots: its crons count only
-- `owner`/`admin` as admins, and an organization without one is deleted.
UPDATE "public"."members"
SET role = CASE role WHEN 'org:admin' THEN 'admin' ELSE 'member' END
WHERE role IN ('org:admin', 'org:member');

UPDATE "public"."invites"
SET role = CASE role WHEN 'org:admin' THEN 'admin' ELSE 'member' END
WHERE role IN ('org:admin', 'org:member');

UPDATE "public"."members" m
SET role = 'owner'
FROM "public"."organizations" o
WHERE o.id = m."organizationId"
  AND m."userId" = o."createdByUserId"
  AND m.role = 'admin';

UPDATE "public"."organizations" SET slug = id WHERE slug IS NULL;

-- Members invited by email under the old flow who never signed up. Access is
-- looked up by user, so these rows never granted anything.
DELETE FROM "public"."members" WHERE "userId" IS NULL;

-- Sessions from before better-auth: their users sign in once more.
DELETE FROM "public"."sessions" WHERE token IS NULL;

-- DropForeignKey
ALTER TABLE "public"."reset_password" DROP CONSTRAINT "reset_password_accountId_fkey";

-- DropForeignKey
ALTER TABLE "public"."two_factor_challenges" DROP CONSTRAINT "two_factor_challenges_userId_fkey";

-- DropForeignKey
ALTER TABLE "public"."user_totp" DROP CONSTRAINT "user_totp_userId_fkey";

-- AlterTable
ALTER TABLE "public"."accounts" DROP COLUMN "providerId";

-- AlterTable
ALTER TABLE "public"."invites" ADD COLUMN "status" TEXT NOT NULL DEFAULT 'pending';

-- AlterTable
ALTER TABLE "public"."members" DROP COLUMN "email",
ALTER COLUMN "userId" SET NOT NULL;

-- AlterTable
ALTER TABLE "public"."organizations" ADD COLUMN "logo" TEXT,
ADD COLUMN "metadata" TEXT,
ALTER COLUMN "slug" SET NOT NULL;

-- AlterTable
ALTER TABLE "public"."sessions" ADD COLUMN "activeOrganizationId" TEXT,
ALTER COLUMN "token" SET NOT NULL;

-- DropTable
DROP TABLE "public"."reset_password";

-- DropTable
DROP TABLE "public"."two_factor_challenges";

-- DropTable
DROP TABLE "public"."user_totp";
