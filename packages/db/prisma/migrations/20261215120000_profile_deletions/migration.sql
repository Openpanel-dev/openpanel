-- CreateEnum
CREATE TYPE "ProfileDeletionStatus" AS ENUM ('pending', 'hidden', 'done');

-- CreateTable
CREATE TABLE "profile_deletions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "projectId" TEXT NOT NULL,
    "profileId" TEXT,
    "status" "ProfileDeletionStatus" NOT NULL DEFAULT 'pending',
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sessionIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3),
    "hiddenAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "profile_deletions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "profile_deletions_projectId_profileId_idx" ON "profile_deletions"("projectId", "profileId");

-- CreateIndex
CREATE INDEX "profile_deletions_status_requestedAt_idx" ON "profile_deletions"("status", "requestedAt");

-- AddForeignKey
ALTER TABLE "profile_deletions" ADD CONSTRAINT "profile_deletions_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;
