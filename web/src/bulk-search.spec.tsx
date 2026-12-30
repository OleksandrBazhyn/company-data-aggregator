import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { App } from './app.js';
import type { GoogleId } from './google.js';

const json = (body: unknown, status = 200, headers?: HeadersInit) =>
  new Response(JSON.stringify(body), { status, headers });

const counts = (changes: object = {}) => ({
  active: 0,
  expiring: 0,
  expired: 0,
  revoked: 0,
  blocked: 0,
  unknown: 0,
  ...changes,
});

const summary = (changes: object = {}) => ({
  name: 'Demo-company',
  vatPayer: true,
  certificates: counts({ active: 2, revoked: 1 }),
  nearestExpiry: '2027-03-05',
  modules: [{ name: 'reports', expiresAt: '2027-01-31', status: 'expiring' }],
  dealers: ['Demo-partner'],
  ...changes,
});

const ok = (code: string, changes: object = {}) => ({
  code,
  outcome: 'ok',
  summary: summary(),
  ...changes,
});
const absent = (code: string) => ({ code, outcome: 'not_found' });
const failed = (code: string, problems: object[] = [{ problem: 'internal' }]) =>
  ({ code, outcome: 'failed', problems }) as const;

const progress = (
  results: object[],
  { id = 'job-1', total = results.length, state = 'finished' } = {},
) => ({ id, total, done: results.length, state, results });

const running = (results: object[], total = 3) =>
  progress(results, { total, state: 'running' });

const stateOf = ({ id, total, done, state }: ReturnType<typeof progress>) => ({
  id,
  total,
  done,
  state,
});

function held() {
  let give!: (response: Response) => void;
  const promise = new Promise<Response>((resolve) => {
    give = resolve;
  });
  const answer = async (response: Response) => {
    await act(async () => give(response));
    await tick();
  };
  return { promise, answer };
}

type Answer = () => Response | Promise<Response>;

let credential: () => Promise<void>;
let users: string[];
let calls: { method: string; path: string; body?: unknown }[];
let jobs: Answer;
let job: Answer;
let create: Answer;
let remove: Answer;
let refresh: Answer;
let sent: (string | null)[];

beforeEach(() => {
  vi.useFakeTimers();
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
    await tick();
    await act(async () => callback!({ credential: 'id-token' }));
    await tick();
  };
  users = [];
  calls = [];
  jobs = () => json([]);
  job = () => json({}, 404);
  create = () => json({ id: 'job-1', total: 3 }, 202);
  remove = () => new Response(null, { status: 204 });
  refresh = () => json({}, 401);
  sent = [];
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
      return json({ accessToken: 'token', user: profile() });
    }
    if (path === '/api/auth/me') return json(profile());
    if (path === '/api/auth/refresh') return refresh();
    if (path === '/api/auth/logout') return new Response(null, { status: 204 });
    const method = init?.method ?? 'GET';
    if (path === '/api/auth/methods') return json({ demo: false });
    calls.push({
      method,
      path,
      ...(init?.body ? { body: JSON.parse(init.body as string) } : {}),
    });
    if (path.startsWith('/api/companies/')) return json({}, 404);
    if (method === 'POST') {
      sent.push(new Headers(init?.headers).get('Authorization'));
      return create();
    }
    if (method === 'DELETE') return remove();
    return path === '/api/bulk' ? jobs() : job();
  });
  window.history.pushState(null, '', '/');
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Lets the answers and the timers of the next `ms` happen. */
async function tick(ms = 10) {
  await act(() => vi.advanceTimersByTimeAsync(ms));
}

async function open() {
  render(
    <StrictMode>
      <App googleClientId="client-id" />
    </StrictMode>,
  );
  await credential();
  await link('Масовий пошук');
}

/** Opens the screen with a job which the API already keeps. */
async function openWith(answer: ReturnType<typeof progress>) {
  jobs = () => json([stateOf(answer)]);
  job = () => json(answer);
  await open();
}

const codes = () =>
  screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Коди компаній' });
const queryCodes = () =>
  screen.queryByRole('textbox', { name: 'Коди компаній' });
const button = (name: string | RegExp) =>
  screen.getByRole<HTMLButtonElement>('button', { name });
const queryButton = (name: string | RegExp) =>
  screen.queryByRole('button', { name });
const click = async (name: string | RegExp) => {
  fireEvent.click(button(name));
  await tick();
};
const link = async (name: string) => {
  fireEvent.click(screen.getByRole('link', { name }));
  await tick();
};

async function start(value: string) {
  fireEvent.change(codes(), { target: { value } });
  await click('Шукати всі');
}

const formOpen = () => codes().closest('details')!.open;
const rows = () =>
  within(screen.getByRole('table')).getAllByRole('row').slice(1);
const rowTexts = () => rows().map((row) => row.textContent);
const alerts = () =>
  screen
    .queryAllByRole('alert')
    .map((alert) => alert.textContent)
    .join(' ');
const page = () => screen.getByRole('main').textContent;
const made = (method: string, path: string) =>
  calls.filter((call) => call.method === method && call.path === path);
const posts = () => made('POST', '/api/bulk').map((call) => call.body);
const polls = () => made('GET', '/api/bulk/job-1').length;

test('sends a visitor without a session to the sign-in page', async () => {
  window.history.pushState(null, '', '/bulk');
  render(<App googleClientId="client-id" />);
  await tick();

  expect(window.location.pathname).toBe('/login');
  expect(calls).toEqual([]);
});

test('is reached from the company search and back', async () => {
  await open();

  expect(window.location.pathname).toBe('/bulk');
  expect(codes()).toBeDefined();

  await link('Пошук компанії');
  expect(screen.getByRole('textbox', { name: 'Код компанії' })).toBeDefined();
});

test('takes codes pasted in any of the usual ways, each once', async () => {
  await open();

  await start(' 12345678\r\n00012345\t1234567890, 87654321;12345678\n');

  expect(posts()).toEqual([
    { codes: ['12345678', '00012345', '1234567890', '87654321'] },
  ]);
});

test('names what is not a code and sends nothing', async () => {
  await open();

  await start('12345678 1234567, abc');

  expect(alerts()).toContain('8 або 10 цифр');
  expect(alerts()).toContain('1234567, abc');
  expect(alerts()).not.toContain('12345678');
  expect(posts()).toEqual([]);
});

test('takes 500 distinct codes and no more', async () => {
  const many = (count: number) =>
    Array.from({ length: count }, (_, i) => String(10_000_000 + i)).join('\n');
  await open();

  await start(many(501));

  expect(alerts()).toContain('501');
  expect(alerts()).toContain('500');
  expect(posts()).toEqual([]);

  await start(`${many(500)}\n10000000`);

  expect((posts()[0] as { codes: string[] }).codes).toHaveLength(500);
});

test('asks for at least one code', async () => {
  await open();

  await start(' ,; ');

  expect(alerts()).toContain('хоча б один код');
  expect(posts()).toEqual([]);
});

test('keeps the codes out of the address and the storage', async () => {
  job = () => json(progress([ok('12345678')]));
  await open();

  await start('12345678');

  expect(window.location.href).not.toContain('12345678');
  expect(window.localStorage.length).toBe(0);
  expect(window.sessionStorage.length).toBe(0);
});

test('keeps autocomplete off', async () => {
  await open();

  expect(codes().getAttribute('autocomplete')).toBe('off');
});

test('shows the progress and polls until the job is finished', async () => {
  job = () => json(running([ok('12345678')]));
  await open();

  await start('12345678 00012345 87654321');

  const bar = screen.getByRole<HTMLProgressElement>('progressbar');
  expect([bar.value, bar.max]).toEqual([1, 3]);
  expect(page()).toContain('1 / 3');
  expect(queryCodes()).toBeNull();
  expect(polls()).toBe(1);

  await tick(2000);
  expect(polls()).toBe(2);

  job = () => json(progress([ok('12345678'), ok('00012345'), ok('87654321')]));
  await tick(2000);

  expect(page()).toContain('3 / 3');
  expect(rows()).toHaveLength(3);
  await tick(10_000);
  expect(polls()).toBe(3);
});

test('does not ask again while an answer is awaited', async () => {
  const slow = held();
  job = () => slow.promise;
  await open();
  await start('12345678');

  await tick(8000);

  expect(polls()).toBe(1);
  await slow.answer(json(running([])));
});

test('waits as long as the API says after a 429', async () => {
  job = () => json(running([ok('12345678')]));
  await open();
  await start('12345678');
  job = () => json({}, 429, { 'Retry-After': '30' });
  await tick(2000);

  expect(alerts()).toContain('через 30 с');
  expect(rows()).toHaveLength(1);
  const before = polls();
  await tick(29_000);
  expect(polls()).toBe(before);

  job = () => json(progress([ok('12345678')]));
  await tick(1000);

  expect(polls()).toBe(before + 1);
  expect(alerts()).toBe('');
});

test.each<[string, Answer]>([
  ['500', () => json({}, 500)],
  ['no network', () => Promise.reject(new TypeError('Failed to fetch'))],
  ['another body', () => json({})],
])('keeps the rows over a %s and goes on', async (_, broken) => {
  job = () => json(running([ok('12345678')]));
  await open();
  await start('12345678');
  job = broken;
  await tick(2000);

  expect(alerts()).toContain('Показано вже отримане');
  expect(rows()).toHaveLength(1);

  job = () => json(progress([ok('12345678'), absent('00012345')]));
  await tick(2000);

  expect(rows()).toHaveLength(2);
  expect(alerts()).toBe('');
});

test('says that the job is gone and stops asking', async () => {
  job = () => json(running([ok('12345678')]));
  await open();
  await start('12345678');
  job = () => json({}, 404);
  await tick(2000);

  expect(alerts()).toContain('вже немає');
  expect(rows()).toHaveLength(1);
  expect(queryButton('Скасувати')).toBeNull();
  expect(formOpen()).toBe(true);
  const before = polls();
  await tick(10_000);
  expect(polls()).toBe(before);
});

test('shows the newest job on opening the screen and after leaving', async () => {
  jobs = () =>
    json([
      stateOf(running([ok('12345678')])),
      { id: 'job-0', total: 1, done: 1, state: 'finished' },
    ]);
  job = () => json(running([ok('12345678')]));
  await open();

  expect(rows()).toHaveLength(1);

  await link('Пошук компанії');
  const before = polls();
  await tick(6000);
  expect(polls()).toBe(before);

  await link('Масовий пошук');

  expect(rows()).toHaveLength(1);
  expect(made('GET', '/api/bulk/job-0')).toEqual([]);
  expect(posts()).toEqual([]);
});

test('folds the form away when results are shown', async () => {
  await openWith(progress([ok('12345678')]));

  expect(formOpen()).toBe(false);
});

test('leaves the form open while it holds typed codes', async () => {
  const list = held();
  jobs = () => list.promise;
  job = () => json(progress([ok('12345678')]));
  await open();
  fireEvent.change(codes(), { target: { value: '87654321' } });

  await list.answer(json([stateOf(progress([ok('12345678')]))]));

  expect(rows()).toHaveLength(1);
  expect(formOpen()).toBe(true);
  fireEvent.change(codes(), { target: { value: '' } });
  expect(formOpen()).toBe(true);
});

test('says when the list of jobs could not be got and asks again', async () => {
  jobs = () => json({}, 503);
  await open();

  expect(alerts()).toContain('Сервіс тимчасово недоступний');

  jobs = () => json([stateOf(progress([ok('12345678')]))]);
  job = () => json(progress([ok('12345678')]));
  await click('Повторити запит');

  expect(rows()).toHaveLength(1);
});

test('shows the running job when the start is refused with 409', async () => {
  create = () => json({}, 409);
  await open();
  jobs = () => json([stateOf(running([]))]);
  job = () => json(running([ok('12345678')]));

  await start('87654321');

  expect(alerts()).toContain('уже виконується');
  expect(rows()).toHaveLength(1);
  expect(queryButton('Скасувати')).not.toBeNull();

  job = () => json(progress([ok('12345678')]));
  await tick(2000);
  expect(alerts()).toBe('');
});

test.each<[number, string, HeadersInit?]>([
  [400, 'не прийняв'],
  [429, 'Повторіть через 30 с', { 'Retry-After': '30' }],
  [503, 'забагато масових пошуків'],
])(
  'explains a start refused with %i and keeps the codes',
  async (status, message, headers) => {
    create = () => json({}, status, headers);
    await open();

    await start('12345678');

    expect(alerts()).toContain(message);
    expect(codes().value).toBe('12345678');
    await tick(60_000);
    expect(posts()).toHaveLength(1);
  },
);

const lost: Answer = () => Promise.reject(new TypeError('Failed to fetch'));

test.each<[string, Answer]>([
  ['lost', lost],
  ['refused with 409', () => json({}, 409)],
])(
  'keeps the shown results when the start is %s and the list is not got',
  async (_, answer) => {
    job = () => json(progress([failed('00012345')]));
    await open();
    await start('00012345');
    create = answer;
    jobs = lost;

    await click('Повторити невдалі (1)');

    expect(rows()).toHaveLength(1);
    expect(alerts()).not.toBe('');
  },
);

test.each<[string, Answer, object[]]>([
  ['lost', lost, [{ id: 'job-0', total: 1, done: 1, state: 'finished' }]],
  [
    'refused with 409',
    () => json({}, 409),
    [{ id: 'job-9', total: 1, done: 1, state: 'finished' }],
  ],
])(
  'does not take a job which does not explain a start %s',
  async (_, answer, listed) => {
    await openWith(progress([ok('12345678')], { id: 'job-0' }));
    await click('Прибрати результати');
    create = answer;
    jobs = () => json(listed);
    const [{ id }] = listed as [{ id: string }];
    job = () => json(progress([ok('55555555')], { id }));

    await start('12345678');

    expect(screen.queryByRole('table')).toBeNull();
    expect(alerts()).not.toContain('вже немає');
    expect(alerts()).not.toBe('');
    expect(codes().value).toBe('12345678');
  },
);

test('shows the job which was made though the answer was lost', async () => {
  create = lost;
  await open();
  jobs = () => json([stateOf(running([]))]);
  job = () => json(running([ok('12345678')]));

  await start('12345678');

  expect(rows()).toHaveLength(1);
  expect(alerts()).not.toContain('Не вдалося почати');
  expect(page()).toContain('знайдений пошук');
});

test('does not take an older job for the started one without the list', async () => {
  jobs = () => json({}, 503);
  create = lost;
  await open();
  jobs = () => json([stateOf(progress([ok('12345678')]))]);
  job = () => json(progress([ok('12345678')]));

  await start('87654321');

  expect(screen.queryByRole('table')).toBeNull();
  expect(alerts()).toContain('Не вдалося почати');
});

test('offers to cancel a job of which nothing was got yet', async () => {
  job = () => json({}, 500);
  await open();
  await start('12345678');

  await click('Скасувати');

  expect(made('DELETE', '/api/bulk/job-1')).toHaveLength(1);
  expect(queryButton('Скасувати')).toBeNull();
  expect(codes()).toBeDefined();
});

test('keeps a newer job over a late answer to a removal', async () => {
  const slow = held();
  remove = () => slow.promise;
  await openWith(running([ok('12345678')]));
  await click('Скасувати');
  job = () => json({}, 404);
  await tick(2000);
  create = () => json({ id: 'job-2', total: 1 }, 202);
  job = () => json(progress([ok('87654321')], { id: 'job-2' }));
  await start('87654321');

  await slow.answer(new Response(null, { status: 204 }));

  expect(rows()).toHaveLength(1);
  expect(rowTexts()[0]).toContain('87654321');
});

test('renews the session once and makes one job with the same codes', async () => {
  let renewals = 0;
  const answers = [json({}, 401), json({ id: 'job-1', total: 1 }, 202)];
  create = () => answers.shift()!;
  job = () => json(progress([ok('12345678')]));
  await open();
  refresh = () => {
    renewals += 1;
    const user = {
      id: 'first',
      email: 'first@example.com',
      name: null,
      role: 'USER',
    };
    return json({ accessToken: 'renewed', user });
  };

  await start('12345678');

  expect(renewals).toBe(1);
  expect(posts()).toEqual([{ codes: ['12345678'] }, { codes: ['12345678'] }]);
  expect(sent).toEqual(['Bearer token', 'Bearer renewed']);
  expect(answers).toEqual([]);
  expect(rows()).toHaveLength(1);
});

test('does not start twice while the start is awaited', async () => {
  const slow = held();
  create = () => slow.promise;
  await open();
  await start('12345678');

  expect(button('Шукати всі').disabled).toBe(true);
  fireEvent.submit(codes().closest('form')!);
  await tick();

  expect(posts()).toHaveLength(1);
  await slow.answer(json({ id: 'job-1', total: 1 }, 202));
});

test.each([
  ['Скасувати', running([ok('12345678')])],
  ['Прибрати результати', progress([ok('12345678')])],
])('"%s" removes the job', async (name, answer) => {
  const confirm = vi.spyOn(window, 'confirm');
  await openWith(answer);

  await click(name);

  expect(made('DELETE', '/api/bulk/job-1')).toHaveLength(1);
  expect(screen.queryByRole('table')).toBeNull();
  expect(codes()).toBeDefined();
  expect(confirm).not.toHaveBeenCalled();
  const before = polls();
  await tick(10_000);
  expect(polls()).toBe(before);
});

test('takes a job which is already gone for removed', async () => {
  remove = () => json({}, 404);
  await openWith(progress([ok('12345678')]));

  await click('Прибрати результати');

  expect(screen.queryByRole('table')).toBeNull();
  expect(alerts()).toBe('');
});

test('keeps the job which could not be cancelled', async () => {
  remove = () => json({}, 500);
  await openWith(running([ok('12345678')]));

  await click('Скасувати');

  expect(alerts()).toContain('Не вдалося скасувати');
  expect(rows()).toHaveLength(1);
});

test('shows a company of each code in the order of the request', async () => {
  await openWith(progress([ok('87654321'), ok('00012345')]));

  expect(rows().map((row) => row.firstElementChild?.textContent)).toEqual([
    '87654321',
    '00012345',
  ]);
  for (const part of [
    'Demo-company',
    'Знайдено',
    'Платник ПДВ',
    'Чинний: 2',
    'Скасований: 1',
    '05.03.2027',
    'reports',
    '31.01.2027',
    'Закінчується',
    'Demo-partner',
  ]) {
    expect(rowTexts()[0]).toContain(part);
  }
  expect(rowTexts()[0]).not.toContain('Прострочений');
  expect(rowTexts()[0]).not.toContain(': 0');
});

test('does not take an unknown value for an absent one', async () => {
  await openWith(
    progress([
      ok('12345678', {
        summary: summary({ name: null, vatPayer: null }),
      }),
      ok('87654321', { summary: summary({ vatPayer: false }) }),
    ]),
  );

  expect(rowTexts()[0]).toContain('Назва невідома');
  expect(rowTexts()[0]).toContain('ПДВ невідомо');
  expect(rowTexts()[0]).not.toContain('Не платник');
  expect(rowTexts()[1]).toContain('Не платник ПДВ');
});

test('does not take a missing VAT status for a "no"', async () => {
  await openWith(
    progress([ok('12345678', { summary: summary({ vatPayer: undefined }) })]),
  );

  expect(rowTexts()[0]).toContain('ПДВ невідомо');
  expect(rowTexts()[0]).not.toContain('Не платник');
});

test('counts old and incomplete answers as failures and says why', async () => {
  await openWith(
    progress([
      failed('12345678', [
        {
          source: 'registry',
          problem: 'stale',
          errorClass: 'transient',
          error: 'timeout',
        },
        {
          source: 'second',
          problem: 'partial',
          unavailable: ['certificates', 'vat'],
        },
      ]),
      failed('00012345', [
        {
          source: 'registry',
          problem: 'failed',
          errorClass: 'our_fault',
          error: 'auth',
        },
        { source: 'second', problem: 'unknown' },
      ]),
      failed('87654321'),
      absent('1234567890'),
    ]),
  );

  const [first, second, third, fourth] = rowTexts();
  expect(first).toContain('Не вдалося');
  expect(first).toContain('registry: застарілі дані');
  expect(first).toContain('Джерело не відповіло вчасно');
  expect(first).toContain('second: неповні дані');
  expect(first).toContain('сертифікати, статус ПДВ');
  expect(second).toContain('потрібна увага адміністратора');
  expect(second).toContain('second: стан даних невідомий');
  expect(third).toContain('Збій самого сервісу');
  expect(fourth).toContain('Не знайдено');
  for (const row of [first, second, third]) {
    expect(row).not.toContain('Не знайдено');
    expect(row).not.toContain('немає');
    expect(row).not.toContain('Платник');
  }
  expect(page()).toContain('Знайдено: 0');
  expect(page()).toContain('Не знайдено: 1');
  expect(page()).toContain('Невдалі: 3');
});

test('says that contacts of a found company may be incomplete', async () => {
  await openWith(
    progress([
      ok('12345678', {
        problems: [{ source: 'requests', problem: 'failed' }],
      }),
      ok('87654321'),
    ]),
  );

  expect(rowTexts()[0]).toContain('Знайдено');
  expect(rowTexts()[0]).toContain('Контакти можуть бути неповними');
  expect(rowTexts()[0]).toContain('requests');
  expect(rowTexts()[1]).not.toContain('Контакти');
});

test('shows only the failed rows on demand', async () => {
  await openWith(
    progress([ok('12345678'), failed('00012345'), absent('87654321')]),
  );
  const only = screen.getByRole('checkbox', { name: 'Лише невдалі' });

  fireEvent.click(only);

  expect(rows().map((row) => row.firstElementChild?.textContent)).toEqual([
    '00012345',
  ]);
  fireEvent.click(only);
  expect(rows()).toHaveLength(3);
});

test('retries the failed codes of a finished job as a new one', async () => {
  await openWith(
    progress([ok('12345678'), failed('00012345'), failed('87654321')]),
  );
  create = () => json({ id: 'job-2', total: 2 }, 202);
  job = () => json(progress([ok('00012345'), ok('87654321')], { id: 'job-2' }));

  fireEvent.change(codes(), { target: { value: '55555555' } });
  await click('Повторити невдалі (2)');

  expect(codes().value).toBe('55555555');
  expect(posts()).toEqual([{ codes: ['00012345', '87654321'] }]);
  expect(made('GET', '/api/bulk/job-2')).not.toHaveLength(0);
  expect(rows()).toHaveLength(2);
  expect(queryButton(/Повторити невдалі/)).toBeNull();
});

test('offers no retry while the job is running', async () => {
  await openWith(running([failed('00012345')]));

  expect(queryButton(/Повторити невдалі/)).toBeNull();
});

test('opens a code in the single search without it in the address', async () => {
  await openWith(progress([ok('12345678')]));

  await click('12345678');

  expect(window.location.pathname).toBe('/');
  expect(window.location.href).not.toContain('12345678');
  expect(
    screen.getByRole<HTMLInputElement>('textbox', { name: 'Код компанії' })
      .value,
  ).toBe('12345678');
  expect(made('GET', '/api/companies/12345678')).not.toHaveLength(0);
});

test.each<[string, unknown]>([
  ['an outcome unknown to the page', { code: '1', outcome: 'maybe' }],
  ['a found company without a summary', { code: '1', outcome: 'ok' }],
  [
    'a summary without a count',
    ok('1', { summary: summary({ certificates: {} }) }),
  ],
])('does not show %s', async (_, result) => {
  await openWith(progress([result as object]));

  expect(alerts()).toContain('Не вдалося отримати стан пошуку');
  expect(screen.queryByRole('table')).toBeNull();
});

test('shows nothing of one user to another', async () => {
  users = ['first', 'second'];
  await openWith(progress([ok('12345678')]));
  jobs = () => json([]);

  await click('Вийти');
  await credential();
  await link('Масовий пошук');

  expect(screen.queryByRole('table')).toBeNull();
  expect(page()).not.toContain('12345678');
  expect(codes().value).toBe('');
});

const partnerProblem = {
  source: 'partner',
  problem: 'unknown',
  unavailable: ['supportPartner'],
};

test('shows the support partner of a company', async () => {
  await openWith(
    progress([
      ok('12345678', { summary: summary({ supportPartner: 'Demo-support' }) }),
    ]),
  );

  expect(screen.getByRole('columnheader', { name: 'Супровід' })).toBeDefined();
  expect(rowTexts()[0]).toContain('Demo-support');
});

test('says what of a found company may be missing', async () => {
  await openWith(
    progress([
      ok('12345678', { problems: [partnerProblem] }),
      ok('87654321', {
        problems: [{ source: 'requests', problem: 'failed' }],
      }),
      ok('00012345', {
        summary: summary({ supportPartner: 'Demo-support' }),
        problems: [partnerProblem],
      }),
    ]),
  );

  const [unknown, contacts, shown] = rowTexts();
  expect(unknown).toContain('Партнер супроводу невідомий');
  expect(unknown).not.toContain('Контакти');
  expect(contacts).toContain('Контакти можуть бути неповними');
  expect(contacts).not.toContain('Партнер супроводу');
  expect(shown).not.toContain('невідомий:');
  expect(shown).not.toContain('Контакти');
});

test('keeps the table semantics of the results on a phone', async () => {
  await openWith(progress([ok('12345678'), absent('00012345')]));

  const table = screen.getByRole('table');
  const roles = (selector: string) => [
    ...new Set(
      [...table.querySelectorAll(selector)].map((e) => e.getAttribute('role')),
    ),
  ];

  expect(table.getAttribute('role')).toBe('table');
  expect(roles('thead, tbody')).toEqual(['rowgroup']);
  expect(roles('tr')).toEqual(['row']);
  expect(roles('th')).toEqual(['columnheader']);
  expect(roles('td')).toEqual(['cell']);
});
