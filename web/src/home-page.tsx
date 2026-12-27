import { useQuery } from '@tanstack/react-query';
import { Navigate } from 'react-router';

import { ApiError, asUser, type Session } from './api.js';
import { CompanySearch } from './company-search.js';
import { ACCESS_DENIED, requestFailure } from './messages.js';
import { useSession } from './session.js';

export function HomePage() {
  const { session } = useSession();
  return session ? (
    <Shell session={session} />
  ) : (
    <Navigate to="/login" replace />
  );
}

function Shell({ session }: { session: Session }) {
  const { api, end, remember } = useSession();
  // As stored now: the user may have been disabled or renamed since sign-in.
  const profile = useQuery({
    queryKey: ['me', session.accessToken],
    queryFn: async () => {
      try {
        return asUser(await api<unknown>('/auth/me'));
      } catch (error) {
        if (error instanceof ApiError && error.status === 403) {
          end(session.accessToken, ACCESS_DENIED);
        }
        throw error;
      }
    },
  });
  const user = profile.data ?? session.user;

  const signOut = () => {
    window.google?.accounts.id.disableAutoSelect();
    remember(undefined);
    end(session.accessToken);
  };

  return (
    <>
      <header className="flex items-center justify-between gap-4 border-b border-slate-200 px-4 py-3">
        <h1 className="font-semibold">Company Data Aggregator</h1>
        <div className="flex items-center gap-3">
          <span>{user.name ?? user.email}</span>
          <button
            type="button"
            className="cursor-pointer rounded border border-slate-300 px-3 py-1 hover:bg-slate-100"
            onClick={signOut}
          >
            Вийти
          </button>
        </div>
      </header>
      <main className="mx-auto max-w-7xl px-4 py-6">
        {profile.error && (
          <p role="alert" className="mb-4 text-red-700">
            {requestFailure(profile.error)}
          </p>
        )}
        <CompanySearch session={session} />
      </main>
    </>
  );
}
