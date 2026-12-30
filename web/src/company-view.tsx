import { type ReactNode, useId } from 'react';

import type { Category, Company, SourceState } from './company.js';
import { CATEGORY, date, STATUS, STATUS_TONE } from './labels.js';
import { sourceReason } from './messages.js';
import { Badge, Card, type Tone } from './ui.js';

const LICENSE_TYPE: Record<string, string> = {
  LOCAL: 'Локальна',
  NETWORK: 'Мережева',
  OTHER: 'Інша',
};

const KEY_PURPOSE: Record<string, string> = {
  SIGN: 'Підпис',
  ENCRYPT: 'Шифрування',
  UNKNOWN: 'Невідомо',
};

const SOURCE_STATUS: Record<string, string> = {
  found: 'Є дані',
  not_found: 'Компанії не знайдено',
  unknown: 'Невідомо',
  failed: 'Не відповіло',
};

const ORIGIN: Record<string, string> = {
  live: 'Щойно з джерела',
  cache: 'З кешу',
  stale: 'Застарілі',
  partial: 'Неповні',
};

function time(value: string | undefined): string {
  const at = new Date(value ?? '');
  if (Number.isNaN(at.getTime())) return '—';
  return at.toLocaleString('uk-UA', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** What keeps the data of a source from being complete and fresh, if anything. */
function problem({ status, origin }: SourceState): string | undefined {
  if (status === 'not_found') return;
  if (status === 'failed') return 'джерело не відповіло';
  if (status === 'found') {
    if (origin === 'live' || origin === 'cache') return;
    if (origin === 'stale') return 'застарілі дані';
    if (origin === 'partial') return 'неповні дані';
  }
  return 'стан даних невідомий';
}

const DOT: Record<Tone, string> = {
  green: 'bg-green-600',
  blue: 'bg-blue-600',
  amber: 'bg-amber-500',
  orange: 'bg-orange-500',
  red: 'bg-red-600',
  grey: 'bg-slate-400',
};

const ORIGIN_TONE: Record<string, Tone> = {
  live: 'green',
  cache: 'blue',
  stale: 'amber',
  partial: 'orange',
};

function tone(state: SourceState): Tone {
  if (state.status === 'failed') return 'red';
  if (state.status === 'found') {
    return ORIGIN_TONE[state.origin ?? ''] ?? 'amber';
  }
  return 'grey';
}

function SourceCard({ name, state }: { name: string; state: SourceState }) {
  const why = explanation(state);
  return (
    <li
      className={`flex min-w-0 flex-col items-start gap-2 rounded-lg border bg-white p-3 text-sm ${problem(state) && !partnerUnknown(state) ? 'border-amber-300' : 'border-slate-200'}`}
    >
      <p className="flex items-center gap-2 font-semibold break-all">
        <span
          aria-hidden="true"
          className={`size-2.5 shrink-0 rounded-full ${DOT[tone(state)]}`}
        />
        {name}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <span>{SOURCE_STATUS[state.status] ?? state.status}</span>
        {state.origin && (
          <Badge tone={tone(state)}>
            {ORIGIN[state.origin] ?? state.origin}
          </Badge>
        )}
      </div>
      <p className="text-slate-500">Отримано: {time(state.fetchedAt)}</p>
      {why && <p className="text-slate-700">{why}</p>}
    </li>
  );
}

function Status({ value }: { value: string }) {
  return (
    <Badge tone={STATUS_TONE[value] ?? 'grey'}>{STATUS[value] ?? value}</Badge>
  );
}

/**
 * A source which does not say what it is without puts every category in doubt:
 * the API does not tell what a failed one would have given.
 */
function doubtful({ sources }: Company, category: Category): boolean {
  return Object.values(sources).some(
    (state) =>
      problem(state) !== undefined &&
      (state.unavailable?.includes(category) ?? true),
  );
}

/** Not knowing the support partner is nothing to warn about: the page says it. */
function partnerUnknown({ status, unavailable }: SourceState): boolean {
  return (
    status === 'unknown' &&
    unavailable?.length === 1 &&
    unavailable[0] === 'supportPartner'
  );
}

function explanation({ unavailable, error, errorClass }: SourceState): string {
  if (error || errorClass) return sourceReason(error, errorClass);
  return unavailable?.length
    ? `Немає: ${unavailable.map((c) => CATEGORY[c] ?? c).join(', ')}`
    : '';
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="mt-4">
      <Card>
        <h3 id={id} className="mb-3 font-semibold">
          {title}
        </h3>
        {children}
      </Card>
    </section>
  );
}

function Table({ head, children }: { head: string[]; children: ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table role="table" className="data-table">
        <thead role="rowgroup">
          <tr role="row">
            {head.map((title) => (
              <th role="columnheader" key={title} scope="col">
                {title}
              </th>
            ))}
          </tr>
        </thead>
        <tbody role="rowgroup">{children}</tbody>
      </table>
    </div>
  );
}

function Doubt({ what = 'Дані' }: { what?: string }) {
  return (
    <p className="mb-2 text-sm text-amber-800">
      {what} можуть бути неповними або застарілими.
    </p>
  );
}

function ListSection({
  title,
  none,
  count,
  doubt,
  children,
}: {
  title: string;
  none: string;
  count: number;
  doubt: boolean;
  children: ReactNode;
}) {
  return (
    <Section title={title}>
      {count === 0 ? (
        <p>{doubt ? 'Невідомо: не всі дані отримано з джерел.' : none}</p>
      ) : (
        <>
          {doubt && <Doubt />}
          {children}
        </>
      )}
    </Section>
  );
}

function SourceList({ sources }: { sources: [string, SourceState][] }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="mt-4">
      <h3 id={id} className="font-semibold">
        Джерела
      </h3>
      <p className="mb-2 text-sm text-slate-600">
        Кожне відповідає окремо: звідки дані й наскільки вони свіжі.
      </p>
      <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {sources.map(([name, state]) => (
          <SourceCard key={name} name={name} state={state} />
        ))}
      </ul>
    </section>
  );
}

export function CompanyView({ company }: { company: Company }) {
  const { vat, licenses, modules, certificates } = company;
  const sources = Object.entries(company.sources);
  const problems = sources.flatMap(([name, state]) => {
    const found = partnerUnknown(state) ? undefined : problem(state);
    return found ? [`${name}: ${found}`] : [];
  });

  const vatId = useId();

  return (
    <article className="mt-4">
      {problems.length > 0 && (
        <div
          role="alert"
          className="mb-4 rounded-lg border border-amber-400 bg-amber-50 px-4 py-3 text-sm text-amber-900"
        >
          <p className="font-semibold">
            Увага: відповідь може бути неповною або застарілою.
          </p>
          <ul>
            {problems.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>
      )}
      <Card className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h2 className="text-2xl font-semibold break-words">
            {company.name || 'Назва невідома'}
          </h2>
          <p className="text-slate-600">
            Код: <span className="font-mono">{company.edrpou}</span>
          </p>
          <p className="text-slate-600">
            Партнер супроводу: {company.supportPartner || 'невідомо'}
          </p>
          {company.supportPartner && doubtful(company, 'supportPartner') && (
            <Doubt what="Дані про партнера" />
          )}
        </div>
        <section aria-labelledby={vatId} className="text-sm sm:text-right">
          <h3 id={vatId} className="mb-1 text-xs font-medium text-slate-500">
            ПДВ
          </h3>
          {vat ? (
            <>
              {doubtful(company, 'vat') && <Doubt />}
              <Badge tone={vat.isPayer ? 'green' : 'grey'}>
                {vat.isPayer ? 'Платник ПДВ' : 'Не платник ПДВ'}
              </Badge>
              {vat.vatNumber && <p className="mt-1">номер {vat.vatNumber}</p>}
              {vat.registrationDate && (
                <p className="text-slate-500">
                  зареєстрований {date(vat.registrationDate)}
                </p>
              )}
            </>
          ) : (
            <p>
              {doubtful(company, 'vat')
                ? 'Невідомо: не всі дані отримано з джерел.'
                : 'Джерела не повідомили статус ПДВ.'}
            </p>
          )}
        </section>
      </Card>

      <SourceList sources={sources} />

      <ListSection
        title="Модулі"
        none="Модулів немає."
        count={modules.length}
        doubt={doubtful(company, 'licenses')}
      >
        <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {modules.map((m) => (
            <li
              key={m.name}
              className="flex flex-col items-start gap-1 rounded-md border border-slate-200 p-3 text-sm"
            >
              <span className="font-medium break-all">{m.name}</span>
              <Status value={m.status} />
              <span className="text-slate-500">до {date(m.expiresAt)}</span>
            </li>
          ))}
        </ul>
      </ListSection>

      <ListSection
        title="Ліцензії"
        none="Ліцензій немає."
        count={licenses.length}
        doubt={doubtful(company, 'licenses')}
      >
        <Table
          head={['Ліцензія', 'Тип', 'Партнер', 'Видана', 'Модулі (діють до)']}
        >
          {licenses.map((license, index) => (
            <tr role="row" key={index}>
              <td
                role="cell"
                data-label="Ліцензія"
                className="font-mono break-all"
              >
                {license.externalId}
              </td>
              <td role="cell" data-label="Тип">
                {LICENSE_TYPE[license.type] ?? license.type}
              </td>
              <td role="cell" data-label="Партнер">
                {license.dealerName || '—'}
              </td>
              <td role="cell" data-label="Видана">
                {date(license.issuedAt)}
              </td>
              <td role="cell" data-label="Модулі (діють до)">
                {license.modules
                  .map((m) => `${m.name} (${date(m.expiresAt)})`)
                  .join(', ')}
              </td>
            </tr>
          ))}
        </Table>
      </ListSection>

      <ListSection
        title="Сертифікати"
        none="Сертифікатів немає."
        count={certificates.length}
        doubt={doubtful(company, 'certificates')}
      >
        {doubtful(company, 'certificateRequests') && <Doubt what="Контакти" />}
        <Table
          head={[
            'Статус',
            'Власник',
            'Тип і призначення',
            'Строк дії',
            'Носій і серійний номер',
            'Контакти',
          ]}
        >
          {certificates.map((c, index) => (
            <tr role="row" key={index}>
              <td role="cell" data-label="Статус">
                <Status value={c.status} />
              </td>
              <td role="cell" data-label="Власник" className="font-medium">
                {c.name}
              </td>
              <td role="cell" data-label="Тип і призначення">
                <div>{c.type}</div>
                <div className="text-slate-500">
                  {KEY_PURPOSE[c.crypt] ?? c.crypt}
                </div>
              </td>
              <td
                role="cell"
                data-label="Строк дії"
                className="lg:whitespace-nowrap"
              >
                <div>з {date(c.startDate)}</div>
                <div>до {date(c.endDate)}</div>
              </td>
              <td role="cell" data-label="Носій і серійний номер">
                <div>{c.storageType || '—'}</div>
                <div className="font-mono text-xs break-all text-slate-500 lg:min-w-40">
                  {c.serial}
                </div>
              </td>
              <td role="cell" data-label="Контакти" className="lg:min-w-48">
                {[c.phone, c.email, c.city, c.address]
                  .filter(Boolean)
                  .join(', ') || '—'}
              </td>
            </tr>
          ))}
        </Table>
      </ListSection>
    </article>
  );
}
