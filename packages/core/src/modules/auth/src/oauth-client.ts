import type { OAuthClientConfig } from '../../../config';

/** A client missing any credential cannot complete a sign-in, so it counts as absent. */
export function isOAuthClientConfigured(client: OAuthClientConfig): boolean {
  return Boolean(client.clientId && client.clientSecret && client.redirectUri);
}
