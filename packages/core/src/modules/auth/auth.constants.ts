import { z } from 'zod';
import {
  MAX_EMAIL,
  MAX_ID,
  MAX_NAME,
  MAX_PASSWORD,
  MAX_TOKEN,
} from '../../shared/limits.constants';

export const zProvider = z.enum(['email', 'google', 'github']);

/** A password hash we no longer verify (Clerk's bcrypt); only a reset fixes it. */
export const PASSWORD_RESET_REQUIRED = 'PASSWORD_RESET_REQUIRED';

/** Carries an invite through an email sign-in or sign-up to `/api/auth`. */
export const INVITE_HEADER = 'x-openpanel-invite';

/**
 * `hashPassword` hands this straight to argon2, so the ceiling is what stops a
 * caller choosing how much work the server does. 128 is far above any password
 * a person types; anyone who set a longer one before this existed resets by
 * email, which asks only for an address.
 */
export const zPassword = z
  .string()
  .min(8, 'Use at least 8 characters')
  .max(MAX_PASSWORD);

/** Length first, so a huge string fails before the address is parsed. */
const zEmail = z.string().max(MAX_EMAIL).email();

/** An id we generated or a provider handed back. `inviteId` reaches a cookie. */
const zShortId = z.string().max(MAX_ID);

/** Trimmed first, so a whitespace-only name fails `min(1)` rather than storing. */
const zPersonName = z.string().trim().min(1).max(MAX_NAME);

export const zSignInEmail = z.object({
  email: zEmail.min(1),
  password: zPassword,
});
export type ISignInEmail = z.infer<typeof zSignInEmail>;

export const zSignInDev = z.object({ inviteId: zShortId.nullish() });

/** Unbounded: a mangled invite link is a "no", it must not break the login page. */
export const zRegistrationAllowed = z.object({
  inviteId: z.string().optional(),
});

export const zSignUpEmail = z.object({
  firstName: zPersonName,
  lastName: zPersonName,
  email: zEmail,
  password: zPassword,
});
export type ISignUpEmail = z.infer<typeof zSignUpEmail>;

export const zResetPassword = z.object({
  token: z.string().max(MAX_TOKEN),
  password: zPassword,
});
export type IResetPassword = z.infer<typeof zResetPassword>;

export const zRequestResetPassword = z.object({
  email: zEmail,
});
export type IRequestResetPassword = z.infer<typeof zRequestResetPassword>;

export const zTotpCode = z
  .string()
  .max(MAX_TOKEN)
  .transform((v) => v.replace(/\s+/g, ''))
  .refine((v) => /^\d{6}$/.test(v), { message: 'Enter a 6-digit code' });
export type ITotpCode = z.infer<typeof zTotpCode>;

export const zSignInShare = z.object({
  password: z.string().min(1).max(MAX_PASSWORD),
  shareId: zShortId.min(1),
  shareType: z
    .enum(['overview', 'dashboard', 'report'])
    .optional()
    .default('overview'),
});
export type ISignInShare = z.infer<typeof zSignInShare>;

export const zWorkspace = z.object({ organizationId: zShortId.min(1) });

export function dashboardPath(base: string, path?: string) {
  if (!path?.startsWith('/') || path.startsWith('//') || path.includes('\\')) {
    return;
  }
  const url = URL.parse(path, base);
  return url?.origin === new URL(base).origin ? url : undefined;
}

export const zStartSso = zWorkspace.extend({
  inviteId: zShortId.min(1).optional(),
  returnTo: z.string().max(8192).optional(),
});
export const zCompleteSso = zWorkspace.extend({
  state: z.string().length(32),
  signup: z.boolean(),
  code: z
    .string()
    .regex(/^\d{8}$/)
    .optional(),
});

// Validate the normalized path on both sides of the sign-in round trip.
// A workspace provider may return only to that workspace on this dashboard.
export function workspacePath(
  dashboardUrl: string,
  organizationId: string,
  returnTo?: string
) {
  const root = `/${encodeURIComponent(organizationId)}`;
  const url = dashboardPath(dashboardUrl, returnTo);
  return url && (url.pathname === root || url.pathname.startsWith(`${root}/`))
    ? url.pathname + url.search + url.hash
    : root;
}

const policy = z.strictObject({
  autoRedirect: z.boolean().optional(),
  requireSso: z.boolean().optional(),
  clientSecret: z.string().trim().min(1).max(4096).optional(),
});

export function isAuthIssuer(value: string) {
  return !value.includes('?') && isAuthEndpoint(value);
}

export function isAuthEndpoint(value: string) {
  const url = URL.parse(value);
  if (url?.protocol !== 'https:' || url.username || url.password) {
    return false;
  }
  return !value.includes('#');
}

const domain = z.string().trim().toLowerCase();
const provider = z.discriminatedUnion('provider', [
  z.object({
    provider: z.literal('google'),
    target: domain
      .pipe(z.hostname())
      .refine((value) => value.includes('.'), 'Enter a Workspace domain'),
  }),
  z.object({
    provider: z.literal('github'),
    target: domain.regex(
      /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/,
      'Enter a GitHub organization name'
    ),
  }),
  z.object({
    provider: z.literal('oidc'),
    target: z
      .string()
      .trim()
      .max(2048)
      .refine(
        isAuthIssuer,
        'Enter an HTTPS issuer without credentials, query or fragment'
      ),
    clientId: z.string().trim().min(1).max(512),
    clientSecret: z.string().min(1).max(4096),
  }),
]);
export const zWorkspaceSso = zWorkspace.extend({
  change: z.union([provider, policy, z.enum(['disconnect', 'unlink'])]),
});
