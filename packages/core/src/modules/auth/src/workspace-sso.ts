import type { OrganizationSso } from '@openpanel/db/src/prisma-client';
import {
  APIError,
  type BetterAuthPlugin,
  generateGenericState,
  parseGenericState,
} from 'better-auth';
import { createAuthEndpoint, getSessionFromCtx } from 'better-auth/api';
import { generateRandomString } from 'better-auth/crypto';
import { github, google } from 'better-auth/social-providers';
import { z } from 'zod';
import { sendEmail } from '../../../clients/email';
import type { ServiceDeps } from '../../../services';
import { workspacePath, zCompleteSso, zStartSso } from '../auth.constants';
import { isOAuthClientConfigured } from './oauth';
import { createOidcProvider, type WorkspaceProvider } from './oidc';
import { getIsRegistrationAllowed } from './registration';
import {
  challengeSecondFactor,
  SSO_FLOW_SECONDS,
  verifySso,
} from './sso-verification';
import { hashSessionToken } from './token';
import {
  enrollWorkspaceIdentity,
  proof,
  workspaceEmailFilter,
} from './workspace-enrollment';
import { isWorkspaceOwner, workspaceCallback } from './workspace-settings';

type Deps = Pick<ServiceDeps, 'db' | 'config' | 'logger'>;
const { inviteId } = zStartSso.shape;
const proofOptions = { cookieName: 'workspace_proof' };
const stateOptions = { cookieName: 'workspace_state' };
export const WORKSPACE_STATE = 'workspace.';
const flow = z.object({
  connectionId: z.string(),
  sessionId: z.string().nullable(),
  returnTo: z.string().optional(),
  inviteId,
});

async function connectionProvider(
  { config }: Deps,
  row: OrganizationSso
): Promise<WorkspaceProvider> {
  const { provider, target } = row;
  const redirectURI = workspaceCallback(config, provider);
  if (provider === 'oidc') {
    return createOidcProvider(row, config.encryptionKey, redirectURI);
  }
  const { google: workspace, github: org } = config.auth;
  if (provider === 'google' && isOAuthClientConfigured(workspace)) {
    return google({ ...workspace, redirectURI, hd: target });
  }
  if (provider === 'github' && isOAuthClientConfigured(org)) {
    return github({
      ...org,
      redirectURI,
      disableDefaultScope: true,
      scope: ['user:email', 'read:org'],
    });
  }
  throw new APIError('BAD_REQUEST');
}

async function githubMember(org: string, token: string) {
  const result = await fetch(
    `https://api.github.com/user/memberships/orgs/${encodeURIComponent(org)}`,
    {
      headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'OpenPanel' },
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    }
  );
  if (!result.ok) {
    return null;
  }
  const membership = z
    .object({
      state: z.literal('active'),
      organization: z.object({ id: z.number().int().positive() }),
    })
    .parse(await result.json());
  return String(membership.organization.id);
}

async function verifiedIdentity(
  deps: Deps,
  row: OrganizationSso,
  code: string,
  state: { codeVerifier: string; idTokenNonce?: string }
) {
  const provider = await connectionProvider(deps, row);
  const redirectURI = workspaceCallback(deps.config, row.provider);
  const tokens = await provider.validateAuthorizationCode({
    code,
    codeVerifier: state.codeVerifier,
    redirectURI,
  });
  if (!tokens) {
    return null;
  }
  const info = await provider.getUserInfo({
    ...tokens,
    expectedIdTokenNonce: state.idTokenNonce,
  });
  if (!info?.user.email || info.user.emailVerified !== true) {
    return null;
  }
  const email = info.user.email.toLowerCase();
  if (row.provider !== 'github') {
    return {
      email,
      subject: z.object({ sub: z.string().min(1) }).parse(info.data).sub,
    };
  }
  const githubOrgId =
    tokens.accessToken && (await githubMember(row.target, tokens.accessToken));
  if (!githubOrgId || (row.enabled && row.githubOrgId !== githubOrgId)) {
    return null;
  }
  return {
    email,
    subject: String(z.object({ id: z.number().int() }).parse(info.data).id),
    githubOrgId,
  };
}
const callbackQuery = z.object({
  state: z.string().startsWith(WORKSPACE_STATE),
  code: z.string().optional(),
  iss: z.string().optional(),
  error: z.string().optional(),
});
const expiresAt = () => Date.now() + SSO_FLOW_SECONDS * 1000;

export function workspaceSsoPlugin(deps: Deps): BetterAuthPlugin {
  const { db, config } = deps;
  const { dashboardUrl } = config;
  const connections = db.organizationSso;
  const startWorkspaceSso = createAuthEndpoint(
    '/sign-in/workspace',
    { method: 'POST', body: zStartSso },
    async (ctx) => {
      const { organizationId, inviteId, returnTo } = ctx.body;
      const current = await getSessionFromCtx(ctx);
      const row = await connections.findUnique({ where: { organizationId } });
      const userId = current?.user.id;
      const owner =
        !row?.enabled &&
        userId &&
        (await isWorkspaceOwner(db, organizationId, userId));
      if (!(row && (row.enabled || owner))) {
        throw new APIError('NOT_FOUND');
      }
      const provider = await connectionProvider(deps, row).catch(() => {
        deps.logger.warn('SSO provider unavailable');
        throw new APIError('SERVICE_UNAVAILABLE');
      });
      const idTokenNonce = generateRandomString(32);
      const callbackURL = new URL('/login', dashboardUrl);
      callbackURL.searchParams.set('workspace', organizationId);
      const serverContext = {
        connectionId: row.id,
        sessionId: current?.session.id ?? null,
        inviteId,
        returnTo:
          returnTo && workspacePath(dashboardUrl, organizationId, returnTo),
      };
      const { state, codeVerifier } = await generateGenericState(
        ctx,
        {
          codeVerifier: generateRandomString(96),
          idTokenNonce,
          expiresAt: expiresAt(),
          callbackURL: callbackURL.href,
          serverContext,
        },
        stateOptions
      );
      const url = await provider.createAuthorizationURL({
        state: WORKSPACE_STATE + state,
        codeVerifier,
        idTokenNonce,
        redirectURI: workspaceCallback(config, row.provider),
      });
      return ctx.json({ url: url.href });
    }
  );
  const workspaceCallbackEndpoint = createAuthEndpoint(
    '/workspace-sso/:provider',
    { method: 'GET', query: callbackQuery },
    async (ctx) => {
      const { code, iss, error } = ctx.query;
      const key = ctx.query.state.slice(WORKSPACE_STATE.length);
      const state = await parseGenericState(ctx, key, stateOptions).catch(
        () => null
      );
      const parsed = flow.safeParse(state?.serverContext);
      if (!(state?.idTokenNonce && parsed.success)) {
        throw ctx.redirect(
          new URL('/login?error=state_mismatch', dashboardUrl).href
        );
      }
      const { connectionId, sessionId, inviteId, returnTo } = parsed.data;
      const next = new URL(state.callbackURL);
      if (returnTo) {
        next.searchParams.set('returnTo', returnTo);
      }
      function fail(reason: string) {
        next.searchParams.set('error', reason);
        return ctx.redirect(next.href);
      }
      const row = await connections.findUnique({ where: { id: connectionId } });
      const current = await getSessionFromCtx(ctx);
      if (
        !(row && code) ||
        error ||
        row.provider !== ctx.params.provider ||
        !(row.enabled || current) ||
        (row.provider === 'oidc' && iss && iss !== row.target) ||
        (current?.session.id ?? null) !== sessionId
      ) {
        throw fail('rejected');
      }
      const identity = await verifiedIdentity(deps, row, code, state).catch(
        () => null
      );
      if (!identity) {
        deps.logger.warn('SSO identity rejected');
        throw fail('rejected');
      }
      const { organizationId } = row;
      const { email, subject } = identity;
      const destination = new URL(
        workspacePath(dashboardUrl, organizationId, returnTo),
        dashboardUrl
      ).href;
      const linked = await db.organizationSsoIdentity.findUnique({
        where: { connectionId_subject: { connectionId, subject } },
        include: { member: true },
      });
      const providers = (['google', 'github'] as const).filter((p) =>
        isOAuthClientConfigured(config.auth[p])
      );
      const accounts = {
        where: {
          OR: [{ password: { not: null } }, { provider: { in: providers } }],
        },
        take: 1,
        select: { id: true },
      };
      // An email can change after linking. Never reassign a subject by email.
      const linkedId = linked?.member.userId;
      if (
        linked &&
        (!linkedId || linked.member.organizationId !== organizationId)
      ) {
        throw fail('mismatch');
      }
      const where = linkedId
        ? { id: linkedId }
        : { id: current?.user.id, email: workspaceEmailFilter(email) };
      const user = await db.user.findFirst({ where, include: { accounts } });
      if (
        user?.deletedAt ||
        (current && current.user.id !== user?.id) ||
        (linked && !user)
      ) {
        throw fail('mismatch');
      }
      const account = {
        connectionId,
        ...identity,
        userId: user?.id ?? null,
        inviteId,
      };
      if (user && (current || (linked && !user.twoFactorEnabled))) {
        const enrollment =
          linked && row.enabled
            ? { identityId: linked.id, userId: user.id }
            : await enrollWorkspaceIdentity(deps, row, account).catch(() => {
                throw fail('mismatch');
              });
        await verifySso(ctx, db, enrollment, current?.session.id);
        throw ctx.redirect(destination);
      }
      if (!(user || (await getIsRegistrationAllowed(deps, inviteId)))) {
        throw fail('registration');
      }

      let codeHash: string | undefined;
      if (
        user
          ? !(linked || user.twoFactorEnabled || user.accounts.length)
          : row.provider === 'oidc'
      ) {
        const code = generateRandomString(8, '0-9');
        const sent = await sendEmail('sso-verification', {
          to: user?.email ?? email,
          data: { code, organizationId },
        });
        if (sent === null) {
          throw fail('email_failed');
        }
        codeHash = hashSessionToken(code);
      }
      // The browser gets a single-use handle. Claims stay on the server.
      const serverContext = { ...account, identityId: linked?.id, codeHash };
      const pending = await generateGenericState(
        ctx,
        {
          codeVerifier: generateRandomString(32),
          expiresAt: expiresAt(),
          callbackURL: destination,
          serverContext,
        },
        proofOptions
      );
      next.searchParams.set(user ? 'resume' : 'join', pending.state);
      if (linked && user?.twoFactorEnabled) {
        await challengeSecondFactor(ctx, user.id);
        next.searchParams.delete('returnTo');
        const verify = new URL('/verify', dashboardUrl);
        verify.searchParams.set('returnTo', next.pathname + next.search);
        throw ctx.redirect(verify.href);
      }
      if (codeHash) {
        next.searchParams.set('confirmEmail', 'true');
      }
      throw ctx.redirect(next.href);
    }
  );
  const completeWorkspaceSso = createAuthEndpoint(
    '/workspace-sso/complete',
    { method: 'POST', body: zCompleteSso },
    async (ctx) => {
      const { organizationId, state, code, signup } = ctx.body;
      const pending = await parseGenericState(ctx, state, proofOptions).catch(
        () => null
      );
      const result = proof.safeParse(pending?.serverContext);
      if (!(pending && result.success)) {
        throw new APIError('BAD_REQUEST');
      }
      const { connectionId, userId, identityId, subject, codeHash } =
        result.data;
      const current = await getSessionFromCtx(ctx);
      const confirmed = !!(
        !current &&
        codeHash &&
        code &&
        hashSessionToken(code) === codeHash
      );
      if (
        signup !== (userId === null) ||
        (!confirmed && (current?.user.id ?? null) !== userId)
      ) {
        throw new APIError('FORBIDDEN');
      }
      // An MFA continuation must never recreate a revoked identity.
      const match = {
        id: identityId,
        subject,
        member: { userId, organizationId },
      };
      const identities = identityId ? { some: match } : undefined;
      const row = await connections.findFirst({
        where: { id: connectionId, enabled: true, organizationId, identities },
      });
      if (!row) {
        throw new APIError('FORBIDDEN');
      }
      const enrollment =
        identityId && current
          ? { identityId, userId: current.user.id }
          : await enrollWorkspaceIdentity(
              deps,
              row,
              result.data,
              confirmed
            ).catch(() => {
              throw new APIError('FORBIDDEN');
            });
      await verifySso(ctx, db, enrollment, current?.session.id);
      return ctx.json({ url: pending.callbackURL });
    }
  );
  return {
    id: 'openpanel-workspace-sso',
    endpoints: {
      startWorkspaceSso,
      workspaceCallback: workspaceCallbackEndpoint,
      completeWorkspaceSso,
    },
  };
}
