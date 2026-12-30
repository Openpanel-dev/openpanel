import type { OrganizationSso } from '@openpanel/db/src/prisma-client';
import {
  decrypt,
  type SafeFetchOptions,
  safeFetch,
} from '@openpanel/shared/server';
import type { JSONWebKeySet } from 'better-auth';
import {
  authorizationCodeRequest,
  createAuthorizationURL,
  getOAuth2Tokens,
  type OAuthProvider,
  verifyJwsAccessToken,
} from 'better-auth/oauth2';
import { z } from 'zod';
import { isAuthEndpoint, isAuthIssuer } from '../auth.constants';

const endpoint = z.string().refine(isAuthEndpoint);
const metadata = z.object({
  issuer: z.string(),
  authorization_endpoint: endpoint,
  token_endpoint: endpoint,
  jwks_uri: endpoint,
  userinfo_endpoint: z.string().optional(),
});
const DISCOVERY_TIMEOUT_MS = 8000;
const CLOCK_TOLERANCE_SECONDS = 30;
const MAX_BYTES = 256 * 1024;
const TRAILING_SLASH = /\/$/;

const claims = z.object({
  sub: z.string().refine((subject) => subject.trim().length > 0),
  email: z.string().email(),
  email_verified: z.literal(true),
});

export type WorkspaceProvider = Pick<
  OAuthProvider,
  'createAuthorizationURL' | 'validateAuthorizationCode' | 'getUserInfo'
>;

// Each sign-in request discovers the provider once. A workspace controls all
// the endpoints, so the same transport policy applies to tokens and keys.
export async function createOidcProvider(
  { target: issuer, clientId, encryptedSecret, privateIssuer }: OrganizationSso,
  key: string | undefined,
  redirectURI: string
): Promise<WorkspaceProvider> {
  if (!(clientId && encryptedSecret && key && isAuthIssuer(issuer))) {
    throw new Error('Invalid OIDC configuration');
  }
  const options = {
    clientId,
    clientSecret: decrypt(key, encryptedSecret),
    redirectURI,
  };
  const origin = new URL(issuer).origin;
  async function request(url: string, init: SafeFetchOptions = {}) {
    if (privateIssuer) {
      if (new URL(url).origin !== origin) {
        throw new Error('Invalid private issuer endpoint');
      }
      const res = await fetch(url, {
        ...init,
        redirect: 'error',
        signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      });
      if (!res.ok) {
        throw new Error('OIDC request failed');
      }
      return res.json() as Promise<Record<string, unknown>>;
    }
    const res = await safeFetch(url, {
      ...init,
      followRedirects: false,
      timeoutMs: DISCOVERY_TIMEOUT_MS,
      maxBytes: MAX_BYTES,
    });
    if (res.status !== 200) {
      throw new Error('OIDC request failed');
    }
    return JSON.parse(res.body.toString()) as Record<string, unknown>;
  }
  const discovery = `${issuer.replace(TRAILING_SLASH, '')}/.well-known/openid-configuration`;
  const doc = metadata.parse(await request(discovery));
  if (
    doc.issuer !== issuer ||
    (privateIssuer && new URL(doc.authorization_endpoint).origin !== origin)
  ) {
    throw new Error('Issuer mismatch');
  }

  return {
    createAuthorizationURL({ state, codeVerifier, idTokenNonce }) {
      return createAuthorizationURL({
        id: 'oidc',
        options,
        state,
        codeVerifier,
        redirectURI,
        authorizationEndpoint: doc.authorization_endpoint,
        scopes: ['openid', 'email'],
        nonce: idTokenNonce,
      });
    },
    async validateAuthorizationCode(data) {
      const { body, headers } = await authorizationCodeRequest({
        ...data,
        options,
        tokenEndpoint: doc.token_endpoint,
      });
      return getOAuth2Tokens(
        await request(doc.token_endpoint, {
          method: 'POST',
          headers,
          body: body.toString(),
        })
      );
    },
    async getUserInfo({ idToken, accessToken, expectedIdTokenNonce }) {
      if (!(idToken && expectedIdTokenNonce)) {
        return null;
      }
      const payload = await verifyJwsAccessToken(idToken, {
        jwksFetch: async () => {
          const { keys } = await request(doc.jwks_uri);
          if (!Array.isArray(keys)) {
            throw new Error('Invalid issuer keys');
          }
          return { keys } as JSONWebKeySet;
        },
        verifyOptions: {
          issuer,
          audience: clientId,
          requiredClaims: ['exp', 'iat', 'sub', 'nonce'],
          clockTolerance: CLOCK_TOLERANCE_SECONDS,
        },
      });
      if (!payload || payload.nonce !== expectedIdTokenNonce) {
        return null;
      }
      const multiple = Array.isArray(payload.aud) && payload.aud.length > 1;
      if ((multiple || payload.azp !== undefined) && payload.azp !== clientId) {
        return null;
      }
      // Okta may only send email_verified via UserInfo. Never override false
      // or send an access token outside the issuer's origin.
      let profile: unknown = payload;
      if (
        payload.email_verified !== undefined &&
        payload.email_verified !== true
      ) {
        return null;
      }
      if (payload.email === undefined || payload.email_verified === undefined) {
        const url = doc.userinfo_endpoint;
        if (
          !(accessToken && url && isAuthEndpoint(url)) ||
          new URL(url).origin !== origin
        ) {
          return null;
        }
        profile = await request(url, {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
      }
      const data = claims.parse(profile);
      if (
        data.sub !== payload.sub ||
        (payload.email !== undefined && data.email !== payload.email)
      ) {
        return null;
      }
      return { user: { email: data.email, emailVerified: true }, data };
    },
  };
}
