import { useMutation } from '@tanstack/react-query';
import { useCallback } from 'react';
import { Navigate } from 'react-router';

import { MAX_BULK_CODES } from './bulk.js';
import { DemoWarning, useSignInOptions } from './demo.js';
import { GoogleButton } from './google-button.js';
import { signInFailure } from './messages.js';
import { useSession } from './session.js';
import { SlowHint } from './slow-hint.js';
import { Button, Card, Mark, Spinner } from './ui.js';

const REPOSITORY = 'https://github.com/OleksandrBazhyn/company-data-aggregator';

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
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center px-4 py-8 text-center">
      <Card className="flex flex-col items-center gap-4">
        <p className="flex items-center gap-2 text-lg font-semibold">
          <Mark />
          Company Data Aggregator
        </p>
        <p className="text-sm text-slate-600">
          Збирає сертифікати, ліцензії та статуси компанії з кількох ненадійних
          джерел і показує, наскільки свіжа відповідь кожного.
        </p>
        <h1 className="w-full border-t border-slate-200 pt-4 text-xl font-semibold">
          Вхід
        </h1>
        {message && (
          <p role="alert" className="text-red-700">
            {message}
          </p>
        )}
        {unknown && (
          <Button type="button" onClick={restore}>
            Спробувати ще раз
          </Button>
        )}
        {options.data?.demo && (
          <>
            <Button
              type="button"
              variant="primary"
              className="w-full"
              disabled={attempt.isPending}
              onClick={() => mutate(signInToDemo)}
            >
              Увійти в демо без реєстрації
            </Button>
            <DemoWarning />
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
            <Button type="button" onClick={() => void options.refetch()}>
              Перевірити ще раз
            </Button>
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
            <Spinner />
            Входимо…
            <SlowHint />
          </p>
        )}
        {options.data?.demo && (
          <div className="w-full text-left text-sm">
            <h2 className="font-semibold">Що подивитися</h2>
            <ul className="mt-1 list-disc space-y-1 pl-5 text-slate-600">
              <li>
                Свіжість кожного джерела: щойно отримано, з кешу, застаріле
              </li>
              <li>«Оновити з джерел»: запитати джерела заново, повз кеш</li>
              <li>
                Масовий пошук: до {options.data.maxBulkCodes ?? MAX_BULK_CODES}{' '}
                кодів за раз
              </li>
            </ul>
            <p className="mt-4 text-center">
              <a
                href={REPOSITORY}
                target="_blank"
                rel="noreferrer"
                className="text-blue-700 underline"
              >
                Код на GitHub
              </a>
            </p>
          </div>
        )}
      </Card>
    </main>
  );
}
