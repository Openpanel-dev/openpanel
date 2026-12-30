CREATE TABLE "organization_sso" (
    "id" TEXT PRIMARY KEY DEFAULT gen_random_uuid(),
    "organizationId" TEXT NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "provider" TEXT NOT NULL,
    "target" TEXT NOT NULL,
    "clientId" TEXT,
    "encryptedSecret" TEXT,
    "autoRedirect" BOOLEAN NOT NULL DEFAULT false,
    "privateIssuer" BOOLEAN NOT NULL DEFAULT false,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "requireSso" BOOLEAN NOT NULL DEFAULT false,
    "githubOrgId" TEXT
);

CREATE TABLE "organization_sso_identities" (
    "id" TEXT PRIMARY KEY DEFAULT gen_random_uuid(),
    "connectionId" TEXT NOT NULL REFERENCES "organization_sso"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "memberId" UUID NOT NULL REFERENCES "members"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "subject" TEXT NOT NULL
);

CREATE TABLE "organization_sso_verifications" (
    "sessionId" TEXT NOT NULL REFERENCES "sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "identityId" TEXT NOT NULL REFERENCES "organization_sso_identities"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "verifiedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY ("sessionId", "identityId")
);

-- All four indexes target tables created empty above.
CREATE UNIQUE INDEX "organization_sso_organizationId_key" ON "organization_sso"("organizationId");
CREATE UNIQUE INDEX "organization_sso_identities_memberId_key" ON "organization_sso_identities"("memberId");
CREATE UNIQUE INDEX "organization_sso_identities_connectionId_subject_key" ON "organization_sso_identities"("connectionId", "subject");
CREATE INDEX "organization_sso_verifications_identityId_idx" ON "organization_sso_verifications"("identityId");
