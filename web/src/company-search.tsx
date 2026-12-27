import { useQuery } from '@tanstack/react-query';
import { type SubmitEvent, useRef, useState } from 'react';

import { ApiError, type Session } from './api.js';
import { asCompany } from './company.js';
import { CompanyView } from './company-view.js';
import { ACCESS_DENIED, INVALID_CODE, searchFailure } from './messages.js';
import { useSession } from './session.js';

const BUTTON =
  'cursor-pointer rounded border border-slate-300 px-3 py-1 hover:bg-slate-100 disabled:cursor-default disabled:opacity-50';

export function CompanySearch({ session }: { session: Session }) {
  const { api, end, recall, remember } = useSession();
  const [code, setCode] = useState(recall);
  const [input, setInput] = useState(code ?? '');
  const [invalid, setInvalid] = useState(false);
  // For the next request only.
  const refresh = useRef(false);

  const lookup = useQuery({
    queryKey: ['company', session.accessToken, code],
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
        if (error instanceof ApiError && error.status === 403) {
          end(session.accessToken, ACCESS_DENIED);
        }
        throw error;
      }
    },
  });

  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    const typed = input.trim();
    const valid = /^(\d{8}|\d{10})$/.test(typed);
    setInvalid(!valid);
    if (!valid) return;
    remember(typed);
    // A request under way, a forced refresh included, is left to finish.
    if (typed === code) void lookup.refetch({ cancelRefetch: false });
    else setCode(typed);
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
      <form className="flex flex-wrap items-end gap-2" onSubmit={submit}>
        <label className="flex flex-col text-sm">
          Код компанії
          {/* Autocomplete would keep tax numbers in the browser. */}
          <input
            className="rounded border border-slate-300 px-2 py-1 text-base"
            inputMode="numeric"
            autoComplete="off"
            value={input}
            onChange={(event) => setInput(event.target.value)}
          />
        </label>
        <button type="submit" className={BUTTON}>
          Шукати
        </button>
        {code !== undefined && (
          <button
            type="button"
            className={BUTTON}
            disabled={lookup.isFetching}
            onClick={askSources}
          >
            Оновити з джерел
          </button>
        )}
      </form>

      {invalid && (
        <p role="alert" className="mt-2 text-red-700">
          {INVALID_CODE}
        </p>
      )}
      {lookup.isFetching && (
        <p role="status" className="mt-2">
          {company ? 'Оновлюємо…' : 'Шукаємо…'}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-2 text-red-700">
          {searchFailure(error)}
          {company &&
            ' Показано попередню відповідь: час отримання — у таблиці джерел.'}
        </p>
      )}
      {company && <CompanyView company={company} />}
    </>
  );
}
