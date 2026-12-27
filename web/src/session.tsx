import { useQueryClient } from '@tanstack/react-query';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useRef,
  useState,
} from 'react';

import { ApiError, request, type Session, signInWithGoogle } from './api.js';
import { SESSION_ENDED } from './messages.js';

interface State {
  session?: Session;
  /** Why the last session ended, unless the user ended it. */
  notice?: string;
  /** Only until a session ends: a new one must be the user's own choice. */
  automatic: boolean;
}

interface SessionContext extends State {
  signIn: (idToken: string) => Promise<void>;
  /** Does nothing unless the token is of the current session. */
  end: (accessToken: string, notice?: string) => void;
  /** A request as the signed-in user; a rejected token ends the session. */
  api: <T>(path: string) => Promise<T>;
  /** Keeps the searched code over a new sign-in of the same user. */
  remember: (code?: string) => void;
  recall: () => string | undefined;
}

const Context = createContext<SessionContext | undefined>(undefined);

/** The session lives in memory only: a reload forgets the token. */
export function SessionProvider({ children }: { children: ReactNode }) {
  const queries = useQueryClient();
  const [state, setState] = useState<State>({ automatic: true });
  const token = state.session?.accessToken;
  // Read by answers which may come long after the render that asked.
  const current = useRef<string>(undefined);
  const ended = useRef(0);
  // A tax number is personal data: in memory only, and only for who typed it.
  const searched = useRef<{ userId?: string; code?: string }>({});

  // The first answer wins, and none which was asked for before a session ended.
  const signIn = useCallback(async (idToken: string) => {
    const endedBefore = ended.current;
    const session = await signInWithGoogle(idToken);
    if (current.current || ended.current !== endedBefore) return;
    current.current = session.accessToken;
    if (searched.current.userId !== session.user.id) {
      searched.current = { userId: session.user.id };
    }
    setState({ session, automatic: false });
  }, []);

  const end = useCallback(
    (accessToken: string, notice?: string) => {
      if (current.current !== accessToken) return;
      current.current = undefined;
      ended.current += 1;
      queries.clear();
      setState({ notice, automatic: false });
    },
    [queries],
  );

  const api = useCallback(
    async <T,>(path: string) => {
      try {
        return await request<T>(path, {
          headers: { Authorization: `Bearer ${token}` },
        });
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) {
          end(token!, SESSION_ENDED);
        }
        throw error;
      }
    },
    [token, end],
  );

  const remember = useCallback((code?: string) => {
    searched.current.code = code;
  }, []);
  const recall = useCallback(() => searched.current.code, []);

  return (
    <Context value={{ ...state, signIn, end, api, remember, recall }}>
      {children}
    </Context>
  );
}

export function useSession(): SessionContext {
  const context = useContext(Context);
  if (!context) throw new Error('No SessionProvider');
  return context;
}
