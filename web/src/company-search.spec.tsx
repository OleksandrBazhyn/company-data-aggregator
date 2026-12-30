import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { App } from './app.js';
import type { GoogleId } from './google.js';

const fetchedAt = '2026-12-23T11:10:00.000Z';

const live = { status: 'found', origin: 'live', fetchedAt };

const company = (changes: object = {}) => ({
  edrpou: '12345678',
  name: 'Demo-company',
  vat: {
    isPayer: true,
    vatNumber: '000000000000',
    registrationDate: '2020-01-01',
  },
  licenses: [
    {
      externalId: 'L-1',
      type: 'NETWORK',
      dealerName: 'Demo-partner',
      issuedAt: '2026-03-01',
      modules: [{ name: 'reports', expiresAt: '2027-01-31' }],
    },
  ],
  modules: [{ name: 'reports', expiresAt: '2027-01-31', status: 'expiring' }],
  certificates: [
    certificate('active'),
    certificate('expiring'),
    certificate('expired'),
    certificate('revoked'),
    certificate('blocked'),
    certificate('unknown', { endDate: null }),
  ],
  sources: { registry: live },
  ...changes,
});

function certificate(status: string, changes: object = {}) {
  return {
    serial: `SERIAL-${status}`,
    name: 'Тестовий Підписант',
    type: 'Печатка',
    storageType: 'Захищений носій',
    crypt: 'SIGN',
    status,
    startDate: '2026-01-01',
    endDate: '2026-12-31',
    email: 'signer@example.com',
    phone: '+380000000000',
    city: 'Демо-місто',
    address: 'вул. Вигадана, 1',
    ...changes,
  };
}

const empty = { licenses: [], modules: [], certificates: [], vat: null };

const json = (body: unknown, status = 200, headers?: HeadersInit) =>
  new Response(JSON.stringify(body), { status, headers });

type Answer = (path: string) => Response | Promise<Response>;

const found: Answer = () => json(company());

function held() {
  let give!: (response: Response) => void;
  const promise = new Promise<Response>((resolve) => {
    give = resolve;
  });
  const answer = async (response: Response) => {
    await act(async () => give(response));
  };
  return { promise, answer };
}

let credential: () => Promise<void>;
let users: string[];
let asked: ReturnType<typeof vi.fn<(path: string, init?: RequestInit) => void>>;
let companies: Answer;

beforeEach(() => {
  let callback: ((response: { credential: string }) => void) | undefined;
  const id: Partial<GoogleId> = {
    initialize: (config) => {
      callback = config.callback;
    },
    renderButton: (parent) => {
      parent.textContent = 'кнопка Google';
    },
    prompt: () => {},
    cancel: () => {},
    disableAutoSelect: () => {},
  };
  vi.stubGlobal('google', { accounts: { id } });
  credential = async () => {
    await screen.findByText('кнопка Google');
    await act(async () => callback!({ credential: 'id-token' }));
  };
  users = [];
  asked = vi.fn<(path: string, init?: RequestInit) => void>();
  companies = found;
  let sessions = 0;
  let user = 'first';
  const profile = () => ({
    id: user,
    email: `${user}@example.com`,
    name: null,
    role: 'USER',
  });
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    if (path === '/api/auth/google') {
      user = users.shift() ?? user;
      sessions += 1;
      return json({ accessToken: `token-${sessions}`, user: profile() });
    }
    if (path === '/api/auth/me') return json(profile());
    if (path === '/api/auth/methods') return json({ demo: false });
    if (path === '/api/auth/refresh') return json({}, 401);
    if (path === '/api/auth/logout') return new Response(null, { status: 204 });
    asked(path, init);
    return companies(path);
  });
  window.history.pushState(null, '', '/');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function signIn() {
  await credential();
  return screen.findByRole('textbox', { name: 'Код компанії' });
}

async function open() {
  render(
    <StrictMode>
      <App googleClientId="client-id" />
    </StrictMode>,
  );
  return signIn();
}

function search(code: string) {
  fireEvent.change(screen.getByRole('textbox', { name: 'Код компанії' }), {
    target: { value: code },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Шукати' }));
}

async function show(changes: object = {}) {
  companies = () => json(company(changes));
  await open();
  search('12345678');
  await screen.findByRole('heading', { name: /Demo-company|Назва невідома/ });
}

const paths = () => asked.mock.calls.map(([path]) => path);
const section = (name: string) => screen.getByRole('region', { name });
const text = (name: string) => section(name).textContent;
const warning = () => screen.queryByRole('alert')?.textContent;
const refresh = () =>
  fireEvent.click(screen.getByRole('button', { name: 'Оновити з джерел' }));
const signOut = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Вийти' }));
  await screen.findByText('кнопка Google');
};
const input = () =>
  screen.getByRole<HTMLInputElement>('textbox', { name: 'Код компанії' });

test.each(['', '1234567', '123456789', '12345678901', '1234567a', '1234 5678'])(
  'does not ask for the code "%s"',
  async (code) => {
    await open();

    search(code);

    expect(warning()).toContain('8 або 10 цифр');
    expect(asked).not.toHaveBeenCalled();
  },
);

test.each([
  ['  00012345 ', '00012345'],
  ['0000123456', '0000123456'],
])('asks for "%s" as %s', async (typed, code) => {
  companies = () => json(company({ edrpou: code }));
  await open();

  search(typed);

  await screen.findByRole('heading', { name: 'Demo-company' });
  expect(paths()).toEqual([`/api/companies/${code}`]);
});

test('keeps the code out of the address and the storage', async () => {
  await show();

  expect(window.location.href).not.toContain('12345678');
  expect(window.localStorage.length).toBe(0);
  expect(window.sessionStorage.length).toBe(0);
  expect(input().getAttribute('autocomplete')).toBe('off');
});

test('shows the company, its licenses and certificates', async () => {
  await show();

  expect(screen.getByText('12345678')).toBeDefined();
  expect(text('ПДВ')).toContain('Платник');
  expect(text('ПДВ')).toContain('000000000000');
  expect(text('ПДВ')).toContain('01.01.2020');
  for (const part of ['Demo-partner', 'Мережева', '01.03.2026', '31.01.2027']) {
    expect(text('Ліцензії')).toContain(part);
  }
  expect(text('Модулі')).toContain('reports');
  expect(text('Модулі')).toContain('Закінчується');
  const rows = within(section('Сертифікати')).getAllByRole('row').slice(1);
  expect(rows.map((row) => row.firstElementChild?.textContent)).toEqual([
    'Чинний',
    'Закінчується',
    'Прострочений',
    'Скасований',
    'Заблокований',
    'Невідомо',
  ]);
  for (const part of [
    '01.01.2026',
    '31.12.2026',
    'Печатка',
    'Підпис',
    'Захищений носій',
    'signer@example.com',
    '+380000000000',
    'Демо-місто',
    'вул. Вигадана, 1',
    'SERIAL-active',
  ]) {
    expect(rows[0]!.textContent).toContain(part);
  }
});

test.each<[string, string]>([
  ['live', 'Щойно з джерела'],
  ['cache', 'З кешу'],
])('shows a %s answer without a warning', async (origin, label) => {
  await show({ sources: { registry: { ...live, origin } } });

  for (const part of ['registry', 'Є дані', label, '23.12.2026', ':10']) {
    expect(text('Джерела')).toContain(part);
  }
  expect(warning()).toBeUndefined();
});

test('says that a source has no such company', async () => {
  await show({
    sources: {
      registry: live,
      second: { status: 'not_found', origin: 'live', fetchedAt },
    },
  });

  expect(text('Джерела')).toContain('Компанії не знайдено');
  expect(warning()).toBeUndefined();
});

test('warns of stale data and says why it is old', async () => {
  await show({
    ...empty,
    sources: {
      registry: {
        ...live,
        origin: 'stale',
        errorClass: 'transient',
        error: 'timeout',
      },
    },
  });

  expect(warning()).toContain('registry: застарілі дані');
  expect(text('Джерела')).toContain('не відповіло вчасно');
  expect(text('Джерела')).toContain('23.12.2026');
  expect(text('Сертифікати')).toContain('Невідомо');
  expect(text('Сертифікати')).not.toContain('Сертифікатів немає');
});

test('warns of partial data and names the missing categories', async () => {
  await show({
    ...empty,
    sources: {
      registry: {
        ...live,
        origin: 'partial',
        unavailable: ['certificates', 'vat'],
      },
    },
  });

  expect(warning()).toContain('registry: неповні дані');
  expect(text('Джерела')).toContain('Немає: сертифікати, статус ПДВ');
  expect(text('Сертифікати')).toContain('Невідомо');
  expect(text('ПДВ')).toContain('Невідомо');
  expect(text('Ліцензії')).toContain('Ліцензій немає');
});

test.each([
  [{ status: 'failed', errorClass: 'blocked', error: 'http' }, 'помилку'],
  [
    { status: 'failed', errorClass: 'our_fault', error: 'auth' },
    'адміністратор',
  ],
  [{ status: 'unknown' }, 'Невідомо'],
])('does not take %o for an empty answer', async (state, explanation) => {
  await show({ ...empty, sources: { registry: live, second: state } });

  expect(warning()).toContain('second');
  expect(text('Джерела')).toContain(explanation);
  for (const name of ['ПДВ', 'Ліцензії', 'Модулі', 'Сертифікати']) {
    expect(text(name)).toContain('Невідомо');
    expect(text(name)).not.toContain('немає');
  }
});

test('warns that a list from an incomplete answer may be incomplete', async () => {
  await show({ sources: { registry: live, second: { status: 'failed' } } });

  expect(warning()).toContain('second: джерело не відповіло');
  expect(text('Сертифікати')).toContain('можуть бути неповними');
});

test('says that there is nothing only on a complete answer', async () => {
  await show({ ...empty, name: null });

  expect(text('Ліцензії')).toContain('Ліцензій немає');
  expect(text('Модулі')).toContain('Модулів немає');
  expect(text('Сертифікати')).toContain('Сертифікатів немає');
  expect(text('ПДВ')).toContain('Джерела не повідомили');
  expect(warning()).toBeUndefined();
});

test.each<[number, string, HeadersInit?]>([
  [400, '8 або 10 цифр'],
  [404, 'не знайдено'],
  [429, 'Повторіть через 30 с', { 'Retry-After': '30' }],
  [502, 'Жодне джерело не змогло відповісти'],
  [503, 'Сервіс тимчасово недоступний'],
  [500, 'спробуйте ще раз'],
])('explains a %i', async (status, message, headers) => {
  companies = () => json({}, status, headers);
  await open();

  search('12345678');

  expect((await screen.findByRole('alert')).textContent).toContain(message);
  expect(screen.queryByRole('region', { name: 'Сертифікати' })).toBeNull();
});

test('ends the session of a user who lost access', async () => {
  companies = () => json({}, 403);
  await open();

  search('12345678');

  expect(await screen.findByText(/не має доступу/)).toBeDefined();
});

test.each<[string, unknown]>([
  ['an empty object', {}],
  ['null', null],
  ['of another company', company({ edrpou: '87654321' })],
  ['without sources', company({ sources: {} })],
  ['with a broken list', company({ certificates: [null] })],
  ['with a broken license', company({ licenses: [{ externalId: 'L-1' }] })],
  ['with an object for a text', company({ name: {} })],
])('does not show an answer which is %s', async (_, body) => {
  companies = () => json(body);
  await open();

  search('12345678');

  expect((await screen.findByRole('alert')).textContent).toContain(
    'Не вдалося отримати дані',
  );
  expect(screen.queryByRole('region', { name: 'Сертифікати' })).toBeNull();
});

test('renders data as text', async () => {
  await show({ name: '<img src=x> Demo-company' });

  expect(document.querySelector('img')).toBeNull();
});

test('asks the sources again', async () => {
  await show();
  companies = () => json(company({ name: 'Demo-company renewed' }));

  refresh();

  await screen.findByRole('heading', { name: 'Demo-company renewed' });
  expect(paths().at(-1)).toBe('/api/companies/12345678?refresh=true');
});

test('asks without refresh when the same code is searched again', async () => {
  await show();
  refresh();
  await waitFor(() => expect(asked).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  search('12345678');

  await waitFor(() => expect(asked).toHaveBeenCalledTimes(3));
  expect(paths().at(-1)).toBe('/api/companies/12345678');
});

test('says that the shown answer is the old one after a failed refresh', async () => {
  await show();
  companies = () => json({}, 502);

  refresh();

  expect((await screen.findByRole('alert')).textContent).toContain(
    'Показано попередню відповідь',
  );
  expect(screen.getByRole('heading', { name: 'Demo-company' })).toBeDefined();
});

test('drops the company which a refresh did not find', async () => {
  await show();
  companies = () => json({}, 404);

  refresh();

  expect((await screen.findByRole('alert')).textContent).toContain(
    'не знайдено',
  );
  expect(screen.queryByRole('heading', { name: 'Demo-company' })).toBeNull();
});

test('never shows one company under the code of another', async () => {
  await show();
  const next = held();
  companies = () => next.promise;

  search('87654321');

  expect(screen.queryByRole('heading', { name: 'Demo-company' })).toBeNull();
  expect(screen.getByRole('status').textContent).toContain('Шукаємо');
  await next.answer(json({}, 502));
  expect(screen.queryByRole('heading', { name: 'Demo-company' })).toBeNull();
});

test('ignores a late answer for a code searched before', async () => {
  const first = held();
  companies = (path) =>
    path.endsWith('12345678')
      ? first.promise
      : json(company({ edrpou: '87654321', name: 'Second' }));
  await open();
  search('12345678');
  search('87654321');
  await screen.findByRole('heading', { name: 'Second' });

  await first.answer(json(company()));

  expect(screen.queryByRole('heading', { name: 'Demo-company' })).toBeNull();
});

test('shows the company again after the session expired', async () => {
  await show();
  companies = () => json({}, 401);
  refresh();
  await screen.findByText(/Сесію завершено/);
  companies = found;

  await signIn();

  await screen.findByRole('heading', { name: 'Demo-company' });
  expect(input().value).toBe('12345678');
});

test('forgets the code on signing out', async () => {
  await show();
  await signOut();
  asked.mockClear();

  await signIn();

  expect(input().value).toBe('');
  expect(screen.queryByRole('heading', { name: 'Demo-company' })).toBeNull();
  expect(asked).not.toHaveBeenCalled();
});

test('does not give the code to another user', async () => {
  users = ['first', 'second'];
  await show();
  companies = () => json({}, 401);
  refresh();
  await screen.findByText(/Сесію завершено/);
  asked.mockClear();

  await signIn();

  expect(input().value).toBe('');
  expect(asked).not.toHaveBeenCalled();
});

test('does not bring back a company which was not found', async () => {
  await show();
  companies = () => json({}, 404);
  refresh();
  await screen.findByText(/не знайдено/);
  const next = held();
  companies = () => next.promise;

  refresh();

  await screen.findByRole('status');
  expect(screen.queryByRole('heading', { name: 'Demo-company' })).toBeNull();
  await next.answer(json({}, 502));
  await screen.findByText(/Жодне джерело/);
  expect(screen.queryByRole('heading', { name: 'Demo-company' })).toBeNull();
  expect(warning()).not.toContain('попередню відповідь');
});

test('keeps the answers out of the cache of the browser', async () => {
  await show();

  expect(asked.mock.calls[0]![1]?.cache).toBe('no-store');
});

test.each([429, 502, 404])(
  'does not ask again by itself after a %i',
  async (status) => {
    companies = () => json({}, status);
    await open();
    search('12345678');
    await screen.findByRole('alert');

    for (const event of ['visibilitychange', 'offline', 'online']) {
      await act(async () => {
        window.dispatchEvent(new Event(event));
      });
    }

    expect(asked).toHaveBeenCalledOnce();
  },
);

test('lets a refresh finish when the same code is searched', async () => {
  await show();
  const next = held();
  companies = () => next.promise;
  refresh();

  search('12345678');

  expect(paths()).toHaveLength(2);
  await next.answer(json(company({ name: 'Demo-company renewed' })));
  expect(
    await screen.findByRole('heading', { name: 'Demo-company renewed' }),
  ).toBeDefined();
});

test.each([
  ['stale', {}],
  ['partial', { unavailable: ['vat'] }],
])(
  'says that the VAT status of a %s answer may be old',
  async (origin, more) => {
    await show({ sources: { registry: { ...live, origin, ...more } } });

    expect(text('ПДВ')).toContain('Платник ПДВ');
    expect(text('ПДВ')).toContain('можуть бути неповними');
  },
);

test('says that contacts may be incomplete', async () => {
  await show({
    sources: {
      registry: live,
      second: {
        ...live,
        origin: 'partial',
        unavailable: ['certificateRequests'],
      },
    },
  });

  expect(text('Сертифікати')).toContain('Контакти можуть бути неповними');
  expect(text('Сертифікати')).not.toContain('Дані можуть бути');
  expect(text('ПДВ')).not.toContain('можуть бути');
});

test('keeps the refresh button while retrying after an error', async () => {
  companies = () => json({}, 502);
  await open();
  search('12345678');
  await screen.findByRole('alert');
  const next = held();
  companies = () => next.promise;

  refresh();

  await screen.findByRole('status');
  expect(
    screen.getByRole<HTMLButtonElement>('button', { name: 'Оновити з джерел' })
      .disabled,
  ).toBe(true);
  await next.answer(json(company()));
});

const partnerOnly = { unavailable: ['supportPartner'] };

test('names the support partner', async () => {
  await show({
    supportPartner: 'Demo-support',
    sources: { registry: live, partner: live },
  });

  expect(screen.getByRole('article').textContent).toContain(
    'Партнер супроводу: Demo-support',
  );
  expect(warning()).toBeUndefined();
});

test('doubts nothing when the support partner is not known', async () => {
  await show({
    supportPartner: null,
    sources: {
      registry: live,
      partner: { status: 'unknown', ...partnerOnly },
    },
  });

  expect(screen.getByRole('article').textContent).toContain(
    'Партнер супроводу: невідомо',
  );
  expect(warning()).toBeUndefined();
  for (const name of ['ПДВ', 'Модулі', 'Ліцензії', 'Сертифікати']) {
    expect(text(name)).not.toContain('можуть бути');
    expect(text(name)).not.toContain('Невідомо: не всі');
  }
});

test('doubts only the support partner when it is stale', async () => {
  await show({
    supportPartner: 'Demo-support',
    sources: {
      registry: live,
      partner: {
        ...live,
        origin: 'stale',
        errorClass: 'transient',
        error: 'timeout',
        ...partnerOnly,
      },
    },
  });

  expect(screen.getByRole('article').textContent).toContain(
    'Дані про партнера можуть бути',
  );
  expect(warning()).toContain('partner: застарілі дані');
  expect(text('Джерела')).toContain('Джерело не відповіло вчасно');
  expect(text('Сертифікати')).not.toContain('можуть бути');
  expect(text('ПДВ')).not.toContain('можуть бути');
});

test('says what to type before a search and offers no examples', async () => {
  await open();

  expect(screen.getByText(/Введіть код компанії/)).toBeDefined();
  expect(screen.queryByRole('button', { name: '12345678' })).toBeNull();

  search('12345678');

  await screen.findByRole('heading', { name: 'Demo-company' });
  expect(screen.queryByText(/Введіть код компанії/)).toBeNull();
});

test.each(['Ліцензії', 'Сертифікати'])(
  'keeps the table semantics of "%s" when a phone restyles it',
  async (name) => {
    await show();

    const table = within(section(name)).getByRole('table');
    const roles = (selector: string) => [
      ...new Set(
        [...table.querySelectorAll(selector)].map((e) =>
          e.getAttribute('role'),
        ),
      ),
    ];

    expect(table.getAttribute('role')).toBe('table');
    expect(roles('thead, tbody')).toEqual(['rowgroup']);
    expect(roles('tr')).toEqual(['row']);
    expect(roles('th')).toEqual(['columnheader']);
    expect(roles('td')).toEqual(['cell']);
  },
);
