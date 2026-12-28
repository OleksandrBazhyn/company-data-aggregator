import { useMutation, useQuery } from '@tanstack/react-query';
import { Navigate, NavLink, Outlet, useOutletContext } from 'react-router';

import { asUser, type User } from './api.js';
import { DemoWarning, useSignInOptions } from './demo.js';
import { requestFailure, SIGN_OUT_FAILED } from './messages.js';
import { useSession } from './session.js';

const tab = ({ isActive }: { isActive: boolean }) =>
  isActive ? 'font-semibold underline' : 'text-slate-600 hover:underline';

/** The id by which the pages inside the shell key their data. */
export const useUserId = () => useOutletContext<string>();

/** The signed-in user's header around the pages which need a session. */
export function Shell() {
  const { user } = useSession();
  // Keyed: nothing on the screen passes from one user to another.
  return user ? (
    <Frame key={user.id} signedIn={user} />
  ) : (
    <Navigate to="/login" replace />
  );
}

function Frame({ signedIn }: { signedIn: User }) {
  const { api, signOut } = useSession();
  // As stored now: the user may have been disabled or renamed since sign-in.
  const profile = useQuery({
    queryKey: ['me', signedIn.id],
    queryFn: async () => asUser(await api<unknown>('/auth/me')),
  });
  const user = profile.data ?? signedIn;
  const options = useSignInOptions();
  const leaving = useMutation({ mutationFn: signOut });

  return (
    <>
      <header className="flex items-center justify-between gap-4 border-b border-slate-200 px-4 py-3">
        <div className="flex flex-wrap items-center gap-x-6 gap-y-1">
          <h1 className="font-semibold">Company Data Aggregator</h1>
          <nav aria-label="Розділи" className="flex gap-4">
            <NavLink to="/" end className={tab}>
              Пошук компанії
            </NavLink>
            <NavLink to="/bulk" className={tab}>
              Масовий пошук
            </NavLink>
          </nav>
        </div>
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
        {options.data?.demo && (
          <div className="mb-4">
            <DemoWarning />
          </div>
        )}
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
        <Outlet context={signedIn.id} />
      </main>
    </>
  );
}
