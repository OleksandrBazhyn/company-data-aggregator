import { useQuery } from '@tanstack/react-query';
import { type SubmitEvent, useRef, useState } from 'react';

import { ApiError } from './api.js';
import { asCompany, isCompanyCode } from './company.js';
import { CompanyView } from './company-view.js';
import { useSignInOptions } from './demo.js';
import { INVALID_CODE, searchFailure } from './messages.js';
import { useSession } from './session.js';
import { useUserId } from './shell.js';
import { Button, Card, Spinner } from './ui.js';

/** Made-up codes which the mock sources know; `99999999` would break them. */
const EXAMPLES = ['12345678', '11111111'];

export function CompanySearch() {
  const userId = useUserId();
  const demo = useSignInOptions().data?.demo;
  const { api, recall, remember } = useSession();
  const [code, setCode] = useState(recall);
  const [input, setInput] = useState(code ?? '');
  const [invalid, setInvalid] = useState(false);
  // For the next request only.
  const refresh = useRef(false);

  const lookup = useQuery({
    queryKey: ['company', userId, code],
    enabled: code !== undefined,
    // Asked only by the user, and nothing is kept of a company left behind.
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    gcTime: 0,
    queryFn: async () => {
      const query = refresh.current ? '?refresh=true' : '';
      refresh.current = false;
      try {
        return asCompany(
          await api<unknown>(`/companies/${code}${query}`),
          code!,
        );
      } catch (error) {
        // An answer, not a failure: it replaces the company shown before.
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
      }
    },
  });

  const search = (typed: string) => {
    const valid = isCompanyCode(typed);
    setInvalid(!valid);
    if (!valid) return;
    remember(typed);
    // A request under way, a forced refresh included, is left to finish.
    if (typed === code) void lookup.refetch({ cancelRefetch: false });
    else setCode(typed);
  };

  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    search(input.trim());
  };

  const askSources = () => {
    refresh.current = true;
    void lookup.refetch();
  };

  const company = lookup.data;
  const notFound = company === null ? new ApiError(404) : null;
  const error = lookup.isFetching ? null : (lookup.error ?? notFound);

  return (
    <>
      <Card>
        <form className="flex flex-wrap items-end gap-3" onSubmit={submit}>
          <label className="flex min-w-0 grow basis-64 flex-col gap-1 text-sm font-medium">
            Код компанії
            {/* Autocomplete would keep tax numbers in the browser. */}
            <input
              className="w-full rounded-md border border-slate-300 px-3 py-2 text-xl font-normal tracking-wide"
              inputMode="numeric"
              autoComplete="off"
              value={input}
              onChange={(event) => setInput(event.target.value)}
            />
          </label>
          <Button type="submit" variant="primary" className="py-3">
            Шукати
          </Button>
          {code !== undefined && (
            <Button
              type="button"
              className="py-3"
              disabled={lookup.isFetching}
              onClick={askSources}
            >
              Оновити з джерел
            </Button>
          )}
        </form>
        {demo && (
          <div className="mt-3 flex flex-wrap items-center gap-2 text-sm text-slate-600">
            <span>Приклади:</span>
            {EXAMPLES.map((example) => (
              <Button
                key={example}
                type="button"
                onClick={() => {
                  setInput(example);
                  search(example);
                }}
              >
                {example}
              </Button>
            ))}
          </div>
        )}
        {invalid && (
          <p role="alert" className="mt-2 text-red-700">
            {INVALID_CODE}
          </p>
        )}
      </Card>

      {code === undefined && (
        <p className="px-4 py-12 text-center text-slate-600">
          Введіть код компанії: 8 цифр (ЄДРПОУ) або 10 (РНОКПП). Покажемо, що
          відповіло кожне джерело і наскільки свіжі ці дані.
        </p>
      )}
      {lookup.isFetching && (
        <p role="status" className="mt-4 text-slate-600">
          <Spinner />
          {company ? 'Оновлюємо…' : 'Шукаємо…'}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-4 text-red-700">
          {searchFailure(error)}
          {company &&
            ' Показано попередню відповідь: час отримання — у картках джерел.'}
        </p>
      )}
      {company && <CompanyView company={company} />}
    </>
  );
}
