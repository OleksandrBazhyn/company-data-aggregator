import { memo, type ReactNode } from 'react';

import {
  type BulkProblem,
  type BulkResult,
  type BulkSummary,
  CERTIFICATE_STATUSES,
} from './bulk.js';
import { CATEGORY, date, STATUS, STATUS_TONE } from './labels.js';
import { sourceReason } from './messages.js';
import { Badge, type Tone } from './ui.js';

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
  'Супровід',
];

function explain({
  source,
  problem,
  error,
  errorClass,
  unavailable,
}: BulkProblem): string {
  const what = PROBLEM[problem] ?? problem;
  const why =
    error || errorClass
      ? sourceReason(error, errorClass)
      : unavailable?.length
        ? `не отримано: ${unavailable.map((c) => CATEGORY[c] ?? c).join(', ')}`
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

/** What the trouble of auxiliary sources leaves a found company without. */
function Missing({
  problems,
  partner,
}: {
  problems: BulkProblem[];
  partner: string | null | undefined;
}) {
  const ofPartner = ({ unavailable }: BulkProblem) =>
    unavailable?.length === 1 && unavailable[0] === 'supportPartner';
  const what = [
    !problems.every(ofPartner) && 'контакти можуть бути неповними',
    !partner && problems.some(ofPartner) && 'партнер супроводу невідомий',
  ]
    .filter(Boolean)
    .join(', ');
  return (
    <div className="text-amber-800">
      {what && `${what[0]!.toUpperCase()}${what.slice(1)}:`}
      <Problems problems={problems} />
    </div>
  );
}

function Found({ summary }: { summary: BulkSummary }) {
  const { name, vatPayer, certificates, nearestExpiry } = summary;
  const counted = CERTIFICATE_STATUSES.filter((s) => certificates[s] > 0);
  return (
    <>
      <td role="cell" data-label="Назва">
        {name || 'Назва невідома'}
      </td>
      <td role="cell" data-label="ПДВ">
        {vatPayer == null
          ? 'Статус ПДВ невідомо'
          : vatPayer
            ? 'Платник ПДВ'
            : 'Не платник ПДВ'}
      </td>
      <td role="cell" data-label="Сертифікати">
        {counted.length === 0 ? (
          'Сертифікатів немає'
        ) : (
          <ul className="space-y-1">
            {counted.map((s) => (
              <li key={s}>
                <Badge tone={STATUS_TONE[s] ?? 'grey'}>
                  {STATUS[s]}: {certificates[s]}
                </Badge>
              </li>
            ))}
          </ul>
        )}
      </td>
      <td role="cell" data-label="Найближчий строк">
        {date(nearestExpiry)}
      </td>
      <td role="cell" data-label="Модулі">
        {summary.modules.length === 0 ? (
          'Модулів немає'
        ) : (
          <ul className="space-y-1">
            {summary.modules.map((m) => (
              <li key={m.name}>
                {m.name}: {date(m.expiresAt)},{' '}
                <Badge tone={STATUS_TONE[m.status] ?? 'grey'}>
                  {STATUS[m.status] ?? m.status}
                </Badge>
              </li>
            ))}
          </ul>
        )}
      </td>
      <td role="cell" data-label="Партнери">
        {summary.dealers.join(', ') || '—'}
      </td>
      <td role="cell" data-label="Супровід">
        {summary.supportPartner || '—'}
      </td>
    </>
  );
}

const OUTCOME: Record<BulkResult['outcome'], [string, Tone, string]> = {
  ok: ['Знайдено', 'green', ''],
  not_found: ['Не знайдено', 'grey', 'bg-slate-50'],
  failed: ['Не вдалося', 'red', 'bg-red-50'],
};

// Memoized: a poll keeps the objects of the rows which did not change.
const Row = memo(function Row({
  result: { code, outcome, summary, problems },
  onOpen,
}: {
  result: BulkResult;
  onOpen: (code: string) => void;
}) {
  const [label, tone, background] = OUTCOME[outcome];
  let cells: ReactNode;
  if (outcome === 'ok') cells = <Found summary={summary!} />;
  else {
    cells = (
      <td role="cell" data-label="Пояснення" colSpan={HEAD.length - 2}>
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
    <tr role="row" className={background}>
      <td role="cell" data-label="Код">
        <button
          type="button"
          className="cursor-pointer font-mono text-blue-700 underline"
          onClick={() => onOpen(code)}
        >
          {code}
        </button>
      </td>
      <td role="cell" data-label="Результат">
        <Badge tone={tone}>{label}</Badge>
        {outcome === 'ok' && problems?.length ? (
          <Missing problems={problems} partner={summary!.supportPartner} />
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
    <div className="mt-4 overflow-x-auto">
      <table role="table" className="data-table">
        <thead role="rowgroup">
          <tr role="row">
            {HEAD.map((title) => (
              <th role="columnheader" key={title} scope="col">
                {title}
              </th>
            ))}
          </tr>
        </thead>
        <tbody role="rowgroup">
          {results.map((result) => (
            <Row key={result.code} result={result} onOpen={onOpen} />
          ))}
        </tbody>
      </table>
    </div>
  );
});
