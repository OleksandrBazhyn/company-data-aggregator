import { useQueryClient } from '@tanstack/react-query';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';

import {
  ApiError,
  logout,
  refreshSession,
  request,
  type Session,
  signInDemo,
  signInWithGoogle,
  TIMEOUT_MS,
  type User,
} from './api.js';
import { SIGN_IN_OPTIONS } from './demo.js';
import { ACCESS_DENIED, restoreFailure, SESSION_ENDED } from './messages.js';
import { withSessionLock } from './session-lock.js';

/** How a session ends. */
const ENDINGS = {
  'signed-out': undefined,
  ended: SESSION_ENDED,
  denied: ACCESS_DENIED,
};

type Ending = keyof typeof ENDINGS;

type ApiInit = Omit<RequestInit, 'headers'> & {
  headers?: Record<string, string>;
};

/** All that one tab tells the others. */
interface Told {
  ending: Ending;
  /** Whose session ended; absent on signing out, which concerns every tab. */
  userId?: string;
}

// A failure which does not say whether the token was used: the API answers it
// again for a short while, so the lost answer is asked for at once.
async function refreshTwice(): Promise<Session> {
  try {
    return await refreshSession();
  } catch (error) {
    if (error instanceof ApiError && error.status < 500) throw error;
    // Whoever has already waited for a silent server is not kept as long again.
    const silent = (error as Error | undefined)?.name === 'TimeoutError';
    return refreshSession(silent ? TIMEOUT_MS : undefined);
  }
}

interface State {
  user?: User;
  /** The first answer about the session is awaited. */
  restoring?: boolean;
  /** Why there is no session, unless the user ended it. */
  notice?: string;
  /** The API did not say whether there is a session: it can be asked again. */
  unknown?: boolean;
  /** Only until a session ends: a new one must be the user's own choice. */
  automatic: boolean;
}

interface SessionContext extends State {
  signIn: (idToken: string) => Promise<void>;
  signInToDemo: () => Promise<void>;
  /** Fails while the session is still open. */
  signOut: () => Promise<void>;
  restore: () => void;
  /** A request as the signed-in user; an expired token is renewed. */
  api: <T>(path: string, init?: ApiInit) => Promise<T>;
  /** Keeps the searched code over a new sign-in of the same user. */
  remember: (code?: string) => void;
  recall: () => string | undefined;
}

const Context = createContext<SessionContext | undefined>(undefined);

/** The access token lives in memory only, the refresh token in a cookie. */
export function SessionProvider({ children }: { children: ReactNode }) {
  const queries = useQueryClient();
  const [state, setState] = useState<State>({
    restoring: true,
    automatic: true,
  });
  // Read by answers which may come long after the render that asked.
  const current = useRef<{ accessToken: string; userId: string }>(undefined);
  // Grows when a session starts or ends, not when its token is renewed.
  const generation = useRef(0);
  const renewal = useRef<Promise<void>>(undefined);
  const tabs = useRef<BroadcastChannel>(undefined);
  // A tax number is personal data: in memory only, and only for who typed it.
  const searched = useRef<{ userId?: string; code?: string }>({});

  // What was read for the user; how to sign in is the same for everybody.
  const forget = useCallback(() => {
    queries.removeQueries({
      predicate: ({ queryKey }) => queryKey[0] !== SIGN_IN_OPTIONS,
    });
    queries.getMutationCache().clear();
  }, [queries]);

  const start = useCallback(
    ({ accessToken, user }: Session) => {
      generation.current += 1;
      current.current = { accessToken, userId: user.id };
      if (searched.current.userId !== user.id) {
        searched.current = { userId: user.id };
      }
      // Nothing of a previous user is left to the next one.
      forget();
      setState({ user, automatic: false });
    },
    [forget],
  );

  const end = useCallback(
    (ending: Ending) => {
      generation.current += 1;
      current.current = undefined;
      if (ending === 'signed-out') searched.current = {};
      forget();
      setState({ notice: ENDINGS[ending], automatic: false });
    },
    [forget],
  );

  /** The cookie is shared, so the other tabs of the user have no session. */
  const endEverywhere = useCallback(
    (ending: Ending) => {
      const userId =
        ending === 'signed-out' ? undefined : current.current?.userId;
      tabs.current?.postMessage({ ending, userId } satisfies Told);
      end(ending);
    },
    [end],
  );

  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    const channel = new BroadcastChannel('session');
    channel.onmessage = ({ data }: MessageEvent<Told>) => {
      const userId = current.current?.userId;
      // A tab may still show a user whom the others have left for another.
      if (!userId || (data.userId && data.userId !== userId)) return;
      end(data.ending);
    };
    tabs.current = channel;
    return () => {
      channel.close();
      tabs.current = undefined;
    };
  }, [end]);

  /** One refresh at a time, shared by everybody who waits for it. */
  const renew = useCallback(() => {
    renewal.current ??= (async () => {
      const asked = generation.current;
      try {
        const session = await withSessionLock(refreshTwice);
        if (generation.current !== asked) return;
        if (current.current?.userId === session.user.id) {
          current.current.accessToken = session.accessToken;
        } else {
          // Restored, or another tab has signed in as somebody else.
          start(session);
        }
      } catch (error) {
        if (generation.current === asked && current.current) {
          if (error instanceof ApiError && error.status === 401) {
            endEverywhere('ended');
          }
          if (error instanceof ApiError && error.status === 403) {
            endEverywhere('denied');
          }
        }
        throw error;
      }
    })().finally(() => {
      renewal.current = undefined;
    });
    return renewal.current;
  }, [start, endEverywhere]);

  const load = useCallback(() => {
    renew().catch((error: Error) => {
      if (current.current) return;
      const status = error instanceof ApiError ? error.status : undefined;
      if (status === 401) setState({ automatic: true });
      else if (status === 403) {
        setState({ notice: ACCESS_DENIED, automatic: false });
      } else {
        setState({
          notice: restoreFailure(error),
          unknown: true,
          automatic: false,
        });
      }
    });
  }, [renew]);

  useEffect(load, [load]);

  const restore = useCallback(() => {
    setState({ restoring: true, automatic: false });
    load();
  }, [load]);

  // The first answer wins, and none which was asked for before a session ended.
  const enter = useCallback(
    async (ask: () => Promise<Session>) => {
      const asked = generation.current;
      const session = await withSessionLock(ask);
      if (current.current || generation.current !== asked) return;
      start(session);
    },
    [start],
  );
  const signIn = useCallback(
    (idToken: string) => enter(() => signInWithGoogle(idToken)),
    [enter],
  );
  const signInToDemo = useCallback(() => enter(signInDemo), [enter]);

  const signOut = useCallback(async () => {
    window.google?.accounts.id.disableAutoSelect();
    await withSessionLock(logout);
    // Also if a refresh ahead of the logout brought another user meanwhile.
    endEverywhere('signed-out');
  }, [endEverywhere]);

  const api = useCallback(
    async <T,>(path: string, init?: ApiInit) => {
      const asked = generation.current;
      const send = (accessToken?: string) =>
        request<T>(path, {
          ...init,
          headers: {
            ...init?.headers,
            Authorization: `Bearer ${accessToken}`,
          },
        });
      try {
        const used = current.current?.accessToken;
        try {
          return await send(used);
        } catch (error) {
          const expired = error instanceof ApiError && error.status === 401;
          if (!expired || generation.current !== asked) throw error;
          // Another request may have renewed the token already.
          if (current.current?.accessToken === used) await renew();
          // Signed out or in as another: the question is not to be asked again.
          if (generation.current !== asked) throw error;
          return await send(current.current?.accessToken);
        }
      } catch (error) {
        const refused = error instanceof ApiError && error.status === 403;
        if (refused && generation.current === asked) {
          // The cookie may be of another user by now: a refresh tells, moves
          // the tab to that user, and ends the sessions of a disabled one.
          const failure = await renew().then(
            () => undefined,
            (reason: unknown) => reason,
          );
          if (generation.current !== asked) {
            // The refresh ended the session: the refusal says why.
            if (failure && !current.current) end('denied');
          } else if (failure) {
            // Whose cookie it is stays unknown: only this tab is left.
            end('denied');
          } else {
            endEverywhere('denied');
            // Or the user would be back, unasked, at the next load.
            withSessionLock(logout).catch(() => {});
          }
        }
        throw error;
      }
    },
    [renew, end, endEverywhere],
  );

  const remember = useCallback((code?: string) => {
    searched.current.code = code;
  }, []);
  const recall = useCallback(() => searched.current.code, []);

  return (
    <Context
      value={{
        ...state,
        signIn,
        signInToDemo,
        signOut,
        restore,
        api,
        remember,
        recall,
      }}
    >
      {children}
    </Context>
  );
}

export function useSession(): SessionContext {
  const context = useContext(Context);
  if (!context) throw new Error('No SessionProvider');
  return context;
}
