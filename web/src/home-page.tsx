import { useMutation, useQuery } from '@tanstack/react-query';
import { Navigate } from 'react-router';

import { asUser, type User } from './api.js';
import { CompanySearch } from './company-search.js';
import { requestFailure, SIGN_OUT_FAILED } from './messages.js';
import { useSession } from './session.js';

export function HomePage() {
  const { user } = useSession();
  // Keyed: nothing on the screen passes from one user to another.
  return user ? (
    <Shell key={user.id} signedIn={user} />
  ) : (
    <Navigate to="/login" replace />
  );
}

function Shell({ signedIn }: { signedIn: User }) {
  const { api, signOut } = useSession();
  // As stored now: the user may have been disabled or renamed since sign-in.
  const profile = useQuery({
    queryKey: ['me', signedIn.id],
    queryFn: async () => asUser(await api<unknown>('/auth/me')),
  });
  const user = profile.data ?? signedIn;
  const leaving = useMutation({ mutationFn: signOut });

  return (
    <>
      <header className="flex items-center justify-between gap-4 border-b border-slate-200 px-4 py-3">
        <h1 className="font-semibold">Company Data Aggregator</h1>
        <div className="flex items-center gap-3">
          <span>{user.name ?? user.email}</span>
          <button
            type="button"
            className="cursor-pointer rounded border border-slate-300 px-3 py-1 hover:bg-slate-100 disabled:cursor-default disabled:opacity-50"
            disabled={leaving.isPending}
            onClick={() => leaving.mutate()}
          >
            Вийти
          </button>
        </div>
      </header>
      <main className="mx-auto max-w-7xl px-4 py-6">
        {leaving.error && (
          <p role="alert" className="mb-4 text-red-700">
            {SIGN_OUT_FAILED}
          </p>
        )}
        {profile.error && (
          <p role="alert" className="mb-4 text-red-700">
            {requestFailure(profile.error)}
          </p>
        )}
        <CompanySearch userId={signedIn.id} />
      </main>
    </>
  );
}
