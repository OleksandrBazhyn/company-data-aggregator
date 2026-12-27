import { useMutation } from '@tanstack/react-query';
import { Navigate } from 'react-router';

import { GoogleButton } from './google-button.js';
import { signInFailure } from './messages.js';
import { useSession } from './session.js';

export function LoginPage({ googleClientId }: { googleClientId?: string }) {
  const { user, notice, unknown, automatic, signIn, restore } = useSession();
  const attempt = useMutation({ mutationFn: signIn });

  if (user) return <Navigate to="/" replace />;

  const message = attempt.error
    ? signInFailure(attempt.error)
    : attempt.isPending
      ? undefined
      : notice;

  return (
    <main className="mx-auto flex max-w-sm flex-col items-center gap-4 px-4 py-24 text-center">
      <p className="text-slate-500">Company Data Aggregator</p>
      <h1 className="text-2xl font-semibold">Вхід</h1>
      {message && (
        <p role="alert" className="text-red-700">
          {message}
        </p>
      )}
      {unknown && (
        <button
          type="button"
          className="cursor-pointer rounded border border-slate-300 px-3 py-1 hover:bg-slate-100"
          onClick={restore}
        >
          Спробувати ще раз
        </button>
      )}
      {googleClientId ? (
        <GoogleButton
          clientId={googleClientId}
          automatic={automatic}
          onCredential={attempt.mutate}
        />
      ) : (
        <p role="alert">
          Вхід не налаштований: задайте VITE_GOOGLE_CLIENT_ID у web/.env і
          перезапустіть web.
        </p>
      )}
      {attempt.isPending && <p role="status">Входимо…</p>}
    </main>
  );
}
