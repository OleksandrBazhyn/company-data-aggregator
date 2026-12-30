import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { App } from './app.js';
import type { GoogleId } from './google.js';

const visitor = {
  id: '00000000-0000-4000-8000-000000000003',
  email: '00000000-0000-4000-8000-000000000004@demo.invalid',
  name: 'Демо-користувач',
  role: 'USER',
};

const json = (body: unknown, status = 200, headers?: HeadersInit) =>
  new Response(JSON.stringify(body), { status, headers });

const company = (edrpou: string) => ({
  edrpou,
  name: 'Demo-company',
  vat: null,
  licenses: [],
  modules: [],
  certificates: [],
  sources: {
    registry: {
      status: 'found',
      origin: 'live',
      fetchedAt: '2026-12-23T11:10:00.000Z',
    },
  },
});

let demo: () => Response;
let signIn: () => Response;
let calls: { path: string; init?: RequestInit }[];

beforeEach(() => {
  demo = () => json({ demo: true, maxBulkCodes: 50 });
  signIn = () => json({ accessToken: 'access-token', user: visitor });
  calls = [];
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    calls.push({ path, init });
    if (path === '/api/auth/methods') return demo();
    if (path === '/api/auth/refresh') return json({}, 401);
    if (path === '/api/auth/demo') return signIn();
    if (path === '/api/auth/me') return json(visitor);
    if (path === '/api/bulk') return json([]);
    if (path.startsWith('/api/companies/')) {
      return json(company(path.slice('/api/companies/'.length)));
    }
    throw new Error(`Unexpected request: ${path}`);
  });
  window.history.pushState(null, '', '/');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const open = (googleClientId?: string) =>
  render(
    <StrictMode>
      <App googleClientId={googleClientId} />
    </StrictMode>,
  );

const button = () =>
  screen.findByRole('button', { name: 'Увійти в демо без реєстрації' });
const warning = () => screen.queryByText(/дані про компанії вигадані/);

test('signs in to the demo without a Google client', async () => {
  open();
  const enter = await button();
  expect(warning()?.textContent).toContain('Не вводьте справжні коди');
  expect(screen.queryByText(/VITE_GOOGLE_CLIENT_ID/)).toBeNull();

  fireEvent.click(enter);

  expect(await screen.findByText('Демо-користувач')).toBeDefined();
  // The warning stays where the codes are typed.
  await waitFor(() => expect(warning()).not.toBeNull());
  const call = calls.find(({ path }) => path === '/api/auth/demo')!;
  expect(call.init?.method).toBe('POST');
  expect(new Headers(call.init?.headers).get('X-Requested-With')).toBe('web');
});

test('offers the demo beside Google', async () => {
  const id: Partial<GoogleId> = {
    initialize: () => {},
    renderButton: (parent) => {
      parent.textContent = 'кнопка Google';
    },
    prompt: () => {},
    cancel: () => {},
  };
  vi.stubGlobal('google', { accounts: { id } });

  open('client-id');

  expect(await button()).toBeDefined();
  expect(await screen.findByText('кнопка Google')).toBeDefined();
});

test('says when the demo sign-ins of an address are used up', async () => {
  signIn = () => json({}, 429, { 'Retry-After': '120' });
  open();

  fireEvent.click(await button());

  expect((await screen.findByRole('alert')).textContent).toBe(
    'Забагато спроб. Повторіть через 120 с.',
  );
});

test('says the shorter limit of a bulk search', async () => {
  open();
  fireEvent.click(await button());
  fireEvent.click(await screen.findByRole('link', { name: 'Масовий пошук' }));

  expect(await screen.findByText(/До 50 кодів/)).toBeDefined();
  const codes = Array.from({ length: 51 }, (_, i) => 10_000_000 + i);
  fireEvent.change(screen.getByRole('textbox', { name: 'Коди компаній' }), {
    target: { value: codes.join('\n') },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Шукати всі' }));

  expect((await screen.findByRole('alert')).textContent).toBe(
    'Кодів забагато: 51, а за раз можна не більше 50.',
  );
  expect(calls.filter(({ init }) => init?.method === 'POST')).toHaveLength(2);
});

test('offers no demo when it is off', async () => {
  demo = () => json({ demo: false, maxBulkCodes: 500 });
  open();

  expect(await screen.findByText(/VITE_GOOGLE_CLIENT_ID/)).toBeDefined();
  expect(screen.queryByRole('button', { name: /демо/ })).toBeNull();
  expect(warning()).toBeNull();
});

test('asks again when it could not learn how to sign in', async () => {
  demo = () => json({}, 503);
  open();

  const retry = await screen.findByRole('button', {
    name: 'Перевірити ще раз',
  });
  expect(screen.getByRole('alert').textContent).toContain(
    'Не вдалося перевірити, які способи входу доступні',
  );
  expect(screen.queryByText(/VITE_GOOGLE_CLIENT_ID/)).toBeNull();
  demo = () => json({ demo: true, maxBulkCodes: 50 });

  fireEvent.click(retry);

  expect(await button()).toBeDefined();
  expect(screen.queryByRole('alert')).toBeNull();
});

test('keeps the demo warning when the question would fail after sign-in', async () => {
  open();
  const enter = await button();
  demo = () => json({}, 503);

  fireEvent.click(enter);

  expect(await screen.findByText('Демо-користувач')).toBeDefined();
  expect(warning()).not.toBeNull();
});

const repository = () =>
  screen.getByRole('link', { name: 'Код на GitHub' }).getAttribute('href');

test('says on the sign-in page what the service does and what to try', async () => {
  open();
  await button();

  expect(screen.getByText(/з кількох ненадійних джерел/)).toBeDefined();
  expect(warning()).not.toBeNull();
  expect(screen.getAllByRole('listitem')).toHaveLength(3);
  expect(repository()).toBe(
    'https://github.com/OleksandrBazhyn/company-data-aggregator',
  );
});

test('neither lists things to try nor links the code outside the demo', async () => {
  demo = () => json({ demo: false, maxBulkCodes: 500 });
  open();
  await screen.findByText(/VITE_GOOGLE_CLIENT_ID/);

  expect(screen.queryByRole('list')).toBeNull();
  expect(screen.queryByRole('link')).toBeNull();
});

test.each(['12345678', '11111111'])(
  'searches the example code %s on a click',
  async (code) => {
    open();
    fireEvent.click(await button());
    fireEvent.click(await screen.findByRole('button', { name: code }));

    await screen.findByRole('heading', { name: 'Demo-company' });
    expect(calls.map(({ path }) => path)).toContain(`/api/companies/${code}`);
    expect(
      screen.getByRole<HTMLInputElement>('textbox', { name: 'Код компанії' })
        .value,
    ).toBe(code);
    expect(window.location.href).not.toContain(code);
    expect(window.localStorage.length + window.sessionStorage.length).toBe(0);
  },
);

test('offers no example which breaks the mocks', async () => {
  open();
  fireEvent.click(await button());
  await screen.findByRole('button', { name: '12345678' });

  expect(screen.queryByRole('button', { name: '99999999' })).toBeNull();
});

test('gives the whole name of a user which the header may cut', async () => {
  open();
  fireEvent.click(await button());

  const name = await screen.findByText('Демо-користувач');
  expect(name.title).toBe('Демо-користувач');
});
