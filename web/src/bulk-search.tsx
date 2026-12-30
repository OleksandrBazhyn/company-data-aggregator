import { useMutation, useQuery } from '@tanstack/react-query';
import {
  type SubmitEvent,
  useCallback,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useNavigate } from 'react-router';

import { ApiError } from './api.js';
import { BulkResults } from './bulk-results.js';
import { useSignInOptions } from './demo.js';
import { asJobs, asProgress, MAX_BULK_CODES, parseCodes } from './bulk.js';
import {
  BULK_ALREADY_RUNNING,
  BULK_ANSWER_LOST,
  BULK_CANCEL_FAILED,
  BULK_GONE,
  bulkPollFailure,
  bulkStartFailure,
  requestFailure,
} from './messages.js';
import { useSession } from './session.js';
import { useUserId } from './shell.js';
import { Badge, Button, Card, Spinner } from './ui.js';

const POLL_MS = 2000;

/** How many wrong items are named at once. */
const NAMED = 20;

const status = (error: unknown) =>
  error instanceof ApiError ? error.status : undefined;

function inputProblem(
  codes: string[],
  invalid: string[],
  max: number,
): string | undefined {
  if (invalid.length) {
    const more = invalid.length - NAMED;
    return `Це не коди компаній (код — це 8 або 10 цифр): ${invalid.slice(0, NAMED).join(', ')}${more > 0 ? ` та ще ${more}` : ''}.`;
  }
  if (codes.length === 0) return 'Введіть хоча б один код.';
  if (codes.length > max) {
    return `Кодів забагато: ${codes.length}, а за раз можна не більше ${max}.`;
  }
}

export function BulkSearch() {
  const userId = useUserId();
  const { api, remember } = useSession();
  const navigate = useNavigate();
  const max = useSignInOptions().data?.maxBulkCodes ?? MAX_BULK_CODES;
  const [input, setInput] = useState('');
  const [invalid, setInvalid] = useState<string>();
  // The job started here, or `null` once removed; else the newest one kept.
  const [picked, setPicked] = useState<string | null>();
  const [onlyFailed, setOnlyFailed] = useState(false);
  // Since the last start: the form does not fold while codes are being typed.
  const [typed, setTyped] = useState(false);
  // Jobs started here, which the list got on opening may not hold.
  const started = useRef<string[]>([]);

  const kept = useQuery({
    queryKey: ['bulk', userId],
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    gcTime: 0,
    queryFn: async () => asJobs(await api<unknown>('/bulk')),
  });
  const newest = kept.data?.[0];
  const id = picked === undefined ? newest?.id : (picked ?? undefined);

  const remove = useMutation({
    mutationFn: async (jobId: string) => {
      try {
        await api(`/bulk/${jobId}`, { method: 'DELETE' });
      } catch (error) {
        if (status(error) !== 404) throw error;
      }
    },
    // The answer may come when another job is already shown.
    onSuccess: (_, jobId) =>
      setPicked((current) =>
        (current === undefined ? kept.data?.[0]?.id : current) === jobId
          ? null
          : current,
      ),
  });

  const progress = useQuery({
    queryKey: ['bulk', userId, id],
    enabled: id !== undefined,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    gcTime: 0,
    queryFn: async () =>
      asProgress(await api<unknown>(`/bulk/${id}`), id as string),
    // The next request waits for the answer to the one under way.
    refetchInterval: ({ state: { data, error } }) => {
      if (data?.state === 'finished' || status(error) === 404) return false;
      const wait = error instanceof ApiError ? error.retryAfterSec : undefined;
      return wait ? wait * 1000 : POLL_MS;
    },
  });

  /** The kept job which explains why a start got no id, if there is one. */
  const jobInstead = async (error: unknown) => {
    const refused = status(error) === 409;
    if (!refused && error instanceof ApiError) return;
    const known = [
      id,
      ...started.current,
      ...(kept.data ?? []).map((job) => job.id),
    ];
    // Asked past the cache: what is shown stays unless a job is found.
    const jobs = await api<unknown>('/bulk').then(asJobs, () => []);
    if (refused) return jobs.find((job) => job.state === 'running');
    const [newest] = jobs;
    if (!newest || known.includes(newest.id)) return;
    // Without the list an older job looks new: only a running one explains.
    return kept.data || newest.state === 'running' ? newest : undefined;
  };

  const start = useMutation({
    mutationFn: async ({
      codes,
    }: {
      codes: string[];
      fromForm?: boolean;
    }): Promise<{ id: string; instead?: 'refused' | 'lost' }> => {
      try {
        const answer = await api<{ id?: unknown }>('/bulk', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ codes }),
        });
        if (typeof answer.id !== 'string') {
          throw new Error('The API gave no bulk job');
        }
        return { id: answer.id };
      } catch (error) {
        const job = await jobInstead(error);
        if (!job) throw error;
        return {
          id: job.id,
          instead: status(error) === 409 ? 'refused' : 'lost',
        };
      }
    },
    onSuccess: ({ id: jobId, instead }, { fromForm }) => {
      started.current.push(jobId);
      setPicked(jobId);
      setOnlyFailed(false);
      setInvalid(undefined);
      remove.reset();
      // Another job than the one asked for: the codes may still be needed.
      if (fromForm && !instead) {
        setInput('');
        setTyped(false);
      }
    },
  });

  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    if (start.isPending) return;
    const { codes, invalid } = parseCodes(input);
    const problem = inputProblem(codes, invalid, max);
    setInvalid(problem);
    if (!problem) start.mutate({ codes, fromForm: true });
  };

  const open = useCallback(
    (code: string) => {
      remember(code);
      void navigate('/');
    },
    [remember, navigate],
  );

  const job = progress.data;
  const gone = status(progress.error) === 404;
  const state =
    job?.state ?? (picked === undefined ? newest?.state : 'running');
  const running = id !== undefined && !gone && state === 'running';
  const results = job?.results;
  // The same array while the codes are typed: the table is not drawn again.
  const failed = useMemo(
    () => (results ?? []).filter((r) => r.outcome === 'failed'),
    [results],
  );
  const count = (outcome: string) =>
    job?.results.filter((r) => r.outcome === outcome).length;
  const instead = start.data?.id === id ? start.data?.instead : undefined;
  const removal = id !== undefined && !gone && (running || job) && (
    <Button
      type="button"
      disabled={remove.isPending}
      onClick={() => remove.mutate(id)}
    >
      {running ? 'Скасувати' : 'Прибрати результати'}
    </Button>
  );

  return (
    <>
      <h2 className="text-xl font-semibold">Масовий пошук</h2>

      {!running && (
        <Card className="mt-3">
          <details open={id === undefined || gone || typed}>
            <summary className="cursor-pointer font-medium">
              Новий пошук
            </summary>
            <form
              className="mt-3 flex flex-col items-start gap-2"
              onSubmit={submit}
            >
              <label className="flex w-full max-w-md flex-col gap-1 text-sm font-medium">
                Коди компаній
                {/* Autocomplete would keep tax numbers in the browser. */}
                <textarea
                  className="rounded-md border border-slate-300 px-3 py-2 font-mono text-base font-normal"
                  rows={8}
                  autoComplete="off"
                  spellCheck={false}
                  value={input}
                  onChange={(event) => {
                    setInput(event.target.value);
                    setTyped(true);
                  }}
                />
              </label>
              <p className="text-sm text-slate-500">
                До {max} кодів: з нового рядка, через пробіл, кому чи крапку з
                комою.
              </p>
              <Button
                type="submit"
                variant="primary"
                disabled={start.isPending}
              >
                Шукати всі
              </Button>
            </form>
          </details>
        </Card>
      )}

      {invalid && (
        <p role="alert" className="mt-2 break-words text-red-700">
          {invalid}
        </p>
      )}
      {start.error && (
        <p role="alert" className="mt-2 text-red-700">
          {bulkStartFailure(start.error)}
        </p>
      )}
      {instead === 'refused' && running && (
        <p role="alert" className="mt-2 text-red-700">
          {BULK_ALREADY_RUNNING}
        </p>
      )}
      {instead === 'lost' && (
        <p role="status" className="mt-2">
          {BULK_ANSWER_LOST}
        </p>
      )}
      {kept.error && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <p role="alert" className="text-red-700">
            {requestFailure(kept.error)}
          </p>
          <Button type="button" onClick={() => void kept.refetch()}>
            Повторити запит
          </Button>
        </div>
      )}
      {(kept.isLoading || (id !== undefined && progress.isLoading)) && (
        <p role="status" className="mt-2 text-slate-600">
          <Spinner />
          Завантажуємо…
        </p>
      )}
      {progress.error && (
        <p role="alert" className="mt-2 text-red-700">
          {gone ? BULK_GONE : bulkPollFailure(progress.error)}
          {job && ' Показано вже отримане.'}
        </p>
      )}
      {remove.error && (
        <p role="alert" className="mt-2 text-red-700">
          {BULK_CANCEL_FAILED}
        </p>
      )}

      {!job && removal && <div className="mt-2">{removal}</div>}

      {job && (
        <section aria-label="Результати" className="mt-4">
          <Card>
            <div className="flex flex-wrap items-center gap-3">
              <p role="status" className="font-medium">
                {running && <Spinner />}
                {running
                  ? 'Шукаємо'
                  : job.state === 'finished'
                    ? 'Пошук завершено'
                    : 'Пошук перервано'}
                : {job.done} / {job.total}
              </p>
              <progress
                aria-label="Перевірено кодів"
                value={job.done}
                max={job.total}
                className="h-2 grow basis-40 appearance-none forced-colors:appearance-auto overflow-hidden rounded-full bg-slate-200 [&::-moz-progress-bar]:bg-blue-700 [&::-webkit-progress-bar]:bg-slate-200 [&::-webkit-progress-value]:bg-blue-700"
              />
              {removal}
              {job.state === 'finished' && failed.length > 0 && (
                <Button
                  type="button"
                  disabled={start.isPending}
                  onClick={() =>
                    start.mutate({ codes: failed.map((r) => r.code) })
                  }
                >
                  Повторити невдалі ({failed.length})
                </Button>
              )}
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
              <Badge tone="green">Знайдено: {count('ok')}</Badge>
              <Badge tone="grey">Не знайдено: {count('not_found')}</Badge>
              <Badge tone={failed.length ? 'red' : 'grey'}>
                Невдалі: {failed.length}
              </Badge>
              <label className="flex items-center gap-1">
                <input
                  type="checkbox"
                  checked={onlyFailed}
                  onChange={(event) => setOnlyFailed(event.target.checked)}
                />
                Лише невдалі
              </label>
            </div>
            {onlyFailed && failed.length === 0 ? (
              <p className="mt-2">Серед отриманих відповідей невдалих немає.</p>
            ) : (
              <BulkResults
                results={onlyFailed ? failed : job.results}
                onOpen={open}
              />
            )}
          </Card>
        </section>
      )}
    </>
  );
}
