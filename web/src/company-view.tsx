import { type ReactNode, useId } from 'react';

import type { Category, Company, SourceState } from './company.js';
import { sourceReason } from './messages.js';

const STATUS: Record<string, string> = {
  active: 'Чинний',
  expiring: 'Закінчується',
  expired: 'Прострочений',
  revoked: 'Скасований',
  blocked: 'Заблокований',
  unknown: 'Невідомо',
};

const STATUS_COLOR: Record<string, string> = {
  active: 'text-green-700',
  expiring: 'text-amber-700',
  expired: 'text-red-700',
  revoked: 'text-red-700',
  blocked: 'text-red-700',
};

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

const CATEGORY: Record<Category, string> = {
  name: 'назва',
  licenses: 'ліцензії',
  certificates: 'сертифікати',
  certificateRequests: 'контакти з заявок',
  vat: 'статус ПДВ',
};

/** A date of the API is a calendar day: no `Date`, which would shift it. */
function date(value: string | null | undefined): string {
  if (!value) return '—';
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return match ? `${match[3]}.${match[2]}.${match[1]}` : value;
}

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

/**
 * The API does not say what a failed source would have given, so any of them
 * puts every category in doubt.
 */
function doubtful({ sources }: Company, category: Category): boolean {
  return Object.values(sources).some(
    (state) =>
      problem(state) !== undefined &&
      (state.origin !== 'partial' ||
        (state.unavailable?.includes(category) ?? true)),
  );
}

function explanation({ unavailable, error, errorClass }: SourceState): string {
  if (unavailable?.length) {
    return `Немає: ${unavailable.map((c) => CATEGORY[c] ?? c).join(', ')}`;
  }
  return error || errorClass ? sourceReason(error, errorClass) : '';
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="mt-5">
      <h3 id={id} className="mb-1 font-semibold">
        {title}
      </h3>
      {children}
    </section>
  );
}

function Table({ head, children }: { head: string[]; children: ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm [&_td]:border-t [&_td]:border-slate-200 [&_td]:py-1 [&_td]:pr-3 [&_td]:align-top [&_th]:pr-3 [&_th]:font-normal [&_th]:text-slate-500">
        <thead>
          <tr>
            {head.map((title) => (
              <th key={title} scope="col">
                {title}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

function Doubt({ what = 'Дані' }: { what?: string }) {
  return (
    <p className="text-sm text-amber-800">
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

export function CompanyView({ company }: { company: Company }) {
  const { vat, licenses, modules, certificates } = company;
  const sources = Object.entries(company.sources);
  const problems = sources.flatMap(([name, state]) => {
    const found = problem(state);
    return found ? [`${name}: ${found}`] : [];
  });

  return (
    <article className="mt-4">
      {problems.length > 0 && (
        <div
          role="alert"
          className="mb-3 rounded border border-amber-400 bg-amber-50 px-3 py-2 text-amber-900"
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
      <h2 className="text-xl font-semibold">
        {company.name || 'Назва невідома'}
      </h2>
      <p>
        Код: <span>{company.edrpou}</span>
      </p>

      <Section title="Джерела">
        <Table
          head={['Джерело', 'Стан', 'Походження', 'Отримано', 'Пояснення']}
        >
          {sources.map(([name, state]) => (
            <tr key={name} className={problem(state) && 'bg-amber-50'}>
              <td>{name}</td>
              <td>{SOURCE_STATUS[state.status] ?? state.status}</td>
              <td>
                {state.origin ? (ORIGIN[state.origin] ?? state.origin) : '—'}
              </td>
              <td>{time(state.fetchedAt)}</td>
              <td>{explanation(state)}</td>
            </tr>
          ))}
        </Table>
      </Section>

      <Section title="ПДВ">
        {vat ? (
          <>
            {doubtful(company, 'vat') && <Doubt />}
            <p>
              {vat.isPayer ? 'Платник ПДВ' : 'Не платник ПДВ'}
              {vat.vatNumber && `, номер ${vat.vatNumber}`}
              {vat.registrationDate &&
                `, зареєстрований ${date(vat.registrationDate)}`}
            </p>
          </>
        ) : (
          <p>
            {doubtful(company, 'vat')
              ? 'Невідомо: не всі дані отримано з джерел.'
              : 'Джерела не повідомили статус ПДВ.'}
          </p>
        )}
      </Section>

      <ListSection
        title="Модулі"
        none="Модулів немає."
        count={modules.length}
        doubt={doubtful(company, 'licenses')}
      >
        <Table head={['Модуль', 'Статус', 'Діє до']}>
          {modules.map((m) => (
            <tr key={m.name}>
              <td>{m.name}</td>
              <td className={STATUS_COLOR[m.status]}>
                {STATUS[m.status] ?? m.status}
              </td>
              <td>{date(m.expiresAt)}</td>
            </tr>
          ))}
        </Table>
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
            <tr key={index}>
              <td>{license.externalId}</td>
              <td>{LICENSE_TYPE[license.type] ?? license.type}</td>
              <td>{license.dealerName || '—'}</td>
              <td>{date(license.issuedAt)}</td>
              <td>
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
            'Тип',
            'Призначення',
            'Діє з',
            'Діє до',
            'Носій',
            'Контакти',
            'Серійний номер',
          ]}
        >
          {certificates.map((c, index) => (
            <tr key={index}>
              <td className={STATUS_COLOR[c.status]}>
                {STATUS[c.status] ?? c.status}
              </td>
              <td>{c.name}</td>
              <td>{c.type}</td>
              <td>{KEY_PURPOSE[c.crypt] ?? c.crypt}</td>
              <td>{date(c.startDate)}</td>
              <td>{date(c.endDate)}</td>
              <td>{c.storageType || '—'}</td>
              <td>
                {[c.phone, c.email, c.city, c.address]
                  .filter(Boolean)
                  .join(', ') || '—'}
              </td>
              <td className="break-all">{c.serial}</td>
            </tr>
          ))}
        </Table>
      </ListSection>
    </article>
  );
}
