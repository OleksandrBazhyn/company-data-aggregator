import { memo, type ReactNode } from 'react';

import {
  type BulkProblem,
  type BulkResult,
  type BulkSummary,
  CERTIFICATE_STATUSES,
} from './bulk.js';
import { CATEGORY, date, STATUS, STATUS_COLOR } from './labels.js';
import { sourceReason } from './messages.js';

const PROBLEM: Record<string, string> = {
  stale: 'застарілі дані',
  partial: 'неповні дані',
  unknown: 'стан даних невідомий',
  failed: 'джерело не відповіло',
  internal: 'Збій самого сервісу',
};

const HEAD = [
  'Код',
  'Результат',
  'Назва',
  'ПДВ',
  'Сертифікати',
  'Найближчий строк',
  'Модулі',
  'Партнери',
];

function explain({
  source,
  problem,
  error,
  errorClass,
  unavailable,
}: BulkProblem): string {
  const what = PROBLEM[problem] ?? problem;
  const why = unavailable?.length
    ? `не отримано: ${unavailable.map((c) => CATEGORY[c] ?? c).join(', ')}`
    : error || errorClass
      ? sourceReason(error, errorClass)
      : '';
  return `${source ? `${source}: ` : ''}${what}${why && ` (${why})`}`;
}

function Problems({ problems }: { problems: BulkProblem[] }) {
  return (
    <ul>
      {problems.map((problem, index) => (
        <li key={index}>{explain(problem)}</li>
      ))}
    </ul>
  );
}

function Found({ summary }: { summary: BulkSummary }) {
  const { name, vatPayer, certificates, nearestExpiry } = summary;
  const counted = CERTIFICATE_STATUSES.filter((s) => certificates[s] > 0);
  return (
    <>
      <td>{name || 'Назва невідома'}</td>
      <td>
        {vatPayer == null
          ? 'Статус ПДВ невідомо'
          : vatPayer
            ? 'Платник ПДВ'
            : 'Не платник ПДВ'}
      </td>
      <td>
        {counted.length === 0 ? (
          'Сертифікатів немає'
        ) : (
          <ul>
            {counted.map((s) => (
              <li key={s} className={STATUS_COLOR[s]}>
                {STATUS[s]}: {certificates[s]}
              </li>
            ))}
          </ul>
        )}
      </td>
      <td>{date(nearestExpiry)}</td>
      <td>
        {summary.modules.length === 0 ? (
          'Модулів немає'
        ) : (
          <ul>
            {summary.modules.map((m) => (
              <li key={m.name} className={STATUS_COLOR[m.status]}>
                {m.name}: {date(m.expiresAt)}, {STATUS[m.status] ?? m.status}
              </li>
            ))}
          </ul>
        )}
      </td>
      <td>{summary.dealers.join(', ') || '—'}</td>
    </>
  );
}

const OUTCOME: Record<BulkResult['outcome'], [string, string, string]> = {
  ok: ['Знайдено', 'text-green-700', ''],
  not_found: ['Не знайдено', 'text-slate-500', 'bg-slate-50'],
  failed: ['Не вдалося', 'font-semibold text-red-700', 'bg-red-50'],
};

// Memoized: a poll keeps the objects of the rows which did not change.
const Row = memo(function Row({
  result: { code, outcome, summary, problems },
  onOpen,
}: {
  result: BulkResult;
  onOpen: (code: string) => void;
}) {
  const [label, color, background] = OUTCOME[outcome];
  let cells: ReactNode;
  if (outcome === 'ok') cells = <Found summary={summary!} />;
  else {
    cells = (
      <td colSpan={HEAD.length - 2}>
        {outcome === 'not_found' ? (
          'Компанію з таким кодом не знайдено'
        ) : problems?.length ? (
          <Problems problems={problems} />
        ) : (
          'Причина невідома'
        )}
      </td>
    );
  }
  return (
    <tr className={background}>
      <td>
        <button
          type="button"
          className="cursor-pointer text-blue-700 underline"
          onClick={() => onOpen(code)}
        >
          {code}
        </button>
      </td>
      <td>
        <span className={color}>{label}</span>
        {outcome === 'ok' && problems?.length ? (
          <div className="text-amber-800">
            Контакти можуть бути неповними:
            <Problems problems={problems} />
          </div>
        ) : null}
      </td>
      {cells}
    </tr>
  );
});

export const BulkResults = memo(function BulkResults({
  results,
  onOpen,
}: {
  results: BulkResult[];
  onOpen: (code: string) => void;
}) {
  return (
    <div className="mt-2 overflow-x-auto">
      <table className="w-full text-left text-sm [&_td]:border-t [&_td]:border-slate-200 [&_td]:py-1 [&_td]:pr-3 [&_td]:align-top [&_th]:pr-3 [&_th]:font-normal [&_th]:text-slate-500">
        <thead>
          <tr>
            {HEAD.map((title) => (
              <th key={title} scope="col">
                {title}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {results.map((result) => (
            <Row key={result.code} result={result} onOpen={onOpen} />
          ))}
        </tbody>
      </table>
    </div>
  );
});
