import { useMutation } from '@tanstack/react-query';
import { useCallback } from 'react';
import { Navigate } from 'react-router';

import { DemoWarning, useSignInOptions } from './demo.js';
import { GoogleButton } from './google-button.js';
import { signInFailure } from './messages.js';
import { useSession } from './session.js';
import { SlowHint } from './slow-hint.js';

export function LoginPage({ googleClientId }: { googleClientId?: string }) {
  const { user, notice, unknown, automatic, signIn, signInToDemo, restore } =
    useSession();
  const options = useSignInOptions();
  const attempt = useMutation({
    mutationFn: (enter: () => Promise<void>) => enter(),
  });
  const { mutate } = attempt;
  // The same function over renders: the Google button is set up again otherwise.
  const onCredential = useCallback(
    (credential: string) => mutate(() => signIn(credential)),
    [mutate, signIn],
  );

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
      {options.data?.demo && (
        <>
          <DemoWarning />
          <button
            type="button"
            className="cursor-pointer rounded border border-slate-300 px-3 py-1 hover:bg-slate-100 disabled:cursor-default disabled:opacity-50"
            disabled={attempt.isPending}
            onClick={() => mutate(signInToDemo)}
          >
            Увійти в демо без реєстрації
          </button>
        </>
      )}
      {googleClientId && (
        <GoogleButton
          clientId={googleClientId}
          automatic={automatic}
          onCredential={onCredential}
        />
      )}
      {options.isError && (
        <>
          <p role="alert" className="text-red-700">
            Не вдалося перевірити, які способи входу доступні.
          </p>
          <button
            type="button"
            className="cursor-pointer rounded border border-slate-300 px-3 py-1 hover:bg-slate-100"
            onClick={() => void options.refetch()}
          >
            Перевірити ще раз
          </button>
        </>
      )}
      {!googleClientId && options.data?.demo === false && (
        <p role="alert">
          Вхід не налаштований: задайте VITE_GOOGLE_CLIENT_ID у web/.env і
          перезапустіть web.
        </p>
      )}
      {attempt.isPending && (
        <p role="status">
          Входимо…
          <SlowHint />
        </p>
      )}
    </main>
  );
}
