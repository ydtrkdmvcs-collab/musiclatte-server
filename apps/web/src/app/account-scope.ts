import { useRef } from 'react';
import type { SessionState } from '../auth/session-store';

/**
 * The one definition of "the same account": the signed-in session on one server instance.
 * Screens, drafts and account data are bound to this value, so it must not contain anything that
 * changes while the account stays the same, such as the capabilities revision.
 */
export function useAccountScope({
  session,
  capabilities,
}: Pick<SessionState, 'session' | 'capabilities'>): string {
  const account = JSON.stringify([session?.username, session?.csrfToken]);
  const seen = useRef({ account, instance: undefined as string | undefined, replaced: 0 });
  if (seen.current.account !== account)
    seen.current = { ...seen.current, account, instance: undefined };
  const instance = capabilities?.instanceId;
  if (instance && instance !== seen.current.instance) {
    // Learning the instance for the first time must not restart an otherwise unchanged player.
    if (seen.current.instance !== undefined) seen.current.replaced++;
    seen.current.instance = instance;
  }
  return JSON.stringify([account, seen.current.replaced]);
}
