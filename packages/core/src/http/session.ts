// `HttpCtx.session` memoizes this call: the demo user, else better-auth's
// cookie.
//
// `null` means "nobody is signed in", NOT `EMPTY_SESSION`: the `session` macro,
// the bull-board guard and the `/live` handlers treat the resolved value as
// truthy-means-authenticated. `makeTrpcContext` maps `null` to `EMPTY_SESSION`.

import type { Ctx, Session } from '../context';
import { runWithAlsSession } from '../shared/als-session';
import type { ISetCookie } from '../shared/cookie';

/** ALS scope for the demo branch. */
const DEMO_ALS_SESSION_ID = '1';

export interface SessionRequest {
  headers: Headers;
  setCookie: ISetCookie;
}

export function resolveSession(
  ctx: Ctx,
  { headers, setCookie }: SessionRequest
): Promise<Session | null> {
  const auth = ctx.services.auth;
  const demoUserId = ctx.config.demoUserId;

  // No catch: only the database throws, and answering `null` would be a 401
  // that signs every user out during a blip; a 500 makes the client retry.
  if (demoUserId) {
    return runWithAlsSession(DEMO_ALS_SESSION_ID, () =>
      auth.getDemoSession(demoUserId)
    );
  }
  return auth.getAuthSession(headers, setCookie);
}
