import { useMutation, useQuery } from '@tanstack/react-query';
import { Navigate, NavLink, Outlet, useOutletContext } from 'react-router';

import { asUser, type User } from './api.js';
import { DemoWarning, useSignInOptions } from './demo.js';
import { requestFailure, SIGN_OUT_FAILED } from './messages.js';
import { useSession } from './session.js';
import { Button, Mark } from './ui.js';

const tab = ({ isActive }: { isActive: boolean }) =>
  `rounded-md px-3 py-1.5 ${isActive ? 'bg-blue-50 font-semibold text-blue-800' : 'text-slate-600 hover:bg-slate-100'}`;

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
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3">
          <h1 className="flex items-center gap-2 font-semibold">
            <Mark />
            Company Data Aggregator
          </h1>
          <nav aria-label="Розділи" className="flex gap-1 text-sm">
            <NavLink to="/" end className={tab}>
              Пошук компанії
            </NavLink>
            <NavLink to="/bulk" className={tab}>
              Масовий пошук
            </NavLink>
          </nav>
          <div className="ml-auto flex min-w-0 items-center gap-3 text-sm">
            <span
              className="min-w-0 truncate text-slate-600"
              title={user.name ?? user.email}
            >
              {user.name ?? user.email}
            </span>
            <Button
              type="button"
              disabled={leaving.isPending}
              onClick={() => leaving.mutate()}
            >
              Вийти
            </Button>
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-6xl px-4 py-6">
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
