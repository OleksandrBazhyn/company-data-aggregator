import {
  act,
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

const user = {
  id: '00000000-0000-4000-8000-000000000001',
  email: 'olena@example.com',
  name: 'Олена Тестова',
  role: 'USER',
};

const json = (body: unknown, status = 200, headers?: HeadersInit) =>
  new Response(JSON.stringify(body), { status, headers });

const signedIn = () => json({ accessToken: 'access-token', user });

type Answer = (init?: RequestInit) => Response | Promise<Response>;

/** An answer which the test gives later. */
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

/** Never answers; rejects as `fetch` does once the request is aborted. */
const silent: Answer = (init) =>
  new Promise((_, reject) => {
    const signal = init!.signal!;
    signal.addEventListener('abort', () => reject(signal.reason));
  });

function fakeApi({
  google = signedIn,
  me = () => json(user),
  refresh = () => json({}, 401),
  logout = () => new Response(null, { status: 204 }),
}: { google?: Answer; me?: Answer; refresh?: Answer; logout?: Answer } = {}) {
  const fetch = vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(
    async (path, init) => {
      if (path === '/api/auth/google') return google(init);
      if (path === '/api/auth/methods') return json({ demo: false });
      if (path === '/api/auth/me') return me(init);
      if (path === '/api/auth/refresh') return refresh(init);
      if (path === '/api/auth/logout') return logout(init);
      throw new Error(`Unexpected request: ${path}`);
    },
  );
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

function fakeGoogle() {
  let callback: ((response: { credential: string }) => void) | undefined;
  const id = {
    initialize: vi.fn<GoogleId['initialize']>((config) => {
      callback = config.callback;
    }),
    renderButton: vi.fn<GoogleId['renderButton']>((parent) => {
      parent.textContent = 'кнопка Google';
    }),
    prompt: vi.fn<GoogleId['prompt']>(),
    cancel: vi.fn<GoogleId['cancel']>(),
    disableAutoSelect: vi.fn<GoogleId['disableAutoSelect']>(),
  };
  const install = () => vi.stubGlobal('google', { accounts: { id } });
  const choose = async () => {
    await screen.findByText('кнопка Google');
    await act(async () => callback!({ credential: 'id-token' }));
  };
  const answer = async (credential = 'id-token') => {
    await act(async () => callback!({ credential }));
  };
  return { id, install, choose, answer };
}

function open(path = '/', googleClientId: string | undefined = 'client-id') {
  window.history.pushState(null, '', path);
  return render(
    <StrictMode>
      <App googleClientId={googleClientId} />
    </StrictMode>,
  );
}

const script = () =>
  document.querySelector<HTMLScriptElement>(
    'script[src="https://accounts.google.com/gsi/client?hl=uk"]',
  );

const signOut = async () => {
  fireEvent.click(await screen.findByRole('button', { name: 'Вийти' }));
  await screen.findByText('кнопка Google');
};

const sessionOf = (accessToken: string, name: string) =>
  json({ accessToken, user: { ...user, name } });

const loginHeading = () => screen.queryByRole('heading', { name: 'Вхід' });

let google: ReturnType<typeof fakeGoogle>;

beforeEach(() => {
  google = fakeGoogle();
  google.install();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  script()?.remove();
});

test.each(['/', '/login', '/nowhere'])(
  'without a session %s is the sign-in page',
  async (path) => {
    const fetch = fakeApi();

    open(path);

    await screen.findByText('кнопка Google');
    expect(loginHeading()).not.toBeNull();
    expect(window.location.pathname).toBe('/login');
    expect(fetch.mock.calls.map(([called]) => called)).toEqual([
      '/api/auth/refresh',
      '/api/auth/methods',
    ]);
  },
);

test('offers the Google button and an automatic sign-in', async () => {
  fakeApi();

  open();
  await screen.findByText('кнопка Google');

  expect(google.id.initialize).toHaveBeenCalledOnce();
  expect(google.id.initialize.mock.calls[0]![0]).toMatchObject({
    client_id: 'client-id',
    auto_select: true,
  });
  expect(google.id.renderButton.mock.calls[0]![1]).toMatchObject({
    locale: 'uk',
  });
  expect(google.id.prompt).toHaveBeenCalledOnce();
});

test('signs in with the Google credential and greets by name', async () => {
  const fetch = fakeApi();
  open();

  await google.choose();

  expect(await screen.findByText('Олена Тестова')).toBeDefined();
  expect(window.location.pathname).toBe('/');
  const [, init] = fetch.mock.calls.find(
    ([called]) => called === '/api/auth/google',
  )!;
  expect(init?.method).toBe('POST');
  expect(JSON.parse(init?.body as string)).toEqual({ idToken: 'id-token' });
  const me = fetch.mock.calls.find(([called]) => called === '/api/auth/me');
  expect(new Headers(me?.[1]?.headers).get('Authorization')).toBe(
    'Bearer access-token',
  );
});

test('keeps the token out of storage and cookies', async () => {
  fakeApi();
  open();

  await google.choose();
  await screen.findByText('Олена Тестова');

  expect(window.localStorage.length).toBe(0);
  expect(window.sessionStorage.length).toBe(0);
  expect(document.cookie).toBe('');
});

test('greets a user without a name by email', async () => {
  const nameless = { ...user, name: null };
  fakeApi({
    google: () => json({ accessToken: 'access-token', user: nameless }),
    me: () => json(nameless),
  });
  open();

  await google.choose();

  expect(await screen.findByText('olena@example.com')).toBeDefined();
});

test.each<[string, Answer, string]>([
  ['401', () => json({}, 401), 'Google не підтвердив вхід'],
  ['403', () => json({}, 403), 'Цей акаунт не має доступу'],
  [
    '429',
    () => json({}, 429, { 'Retry-After': '30' }),
    'Забагато спроб. Повторіть через 30 с.',
  ],
  ['429 without a delay', () => json({}, 429), 'Повторіть трохи пізніше'],
  ['503', () => json({}, 503), 'Вхід тимчасово недоступний'],
  ['500', () => json({}, 500), 'Не вдалося увійти'],
  ['an empty success', () => json({}), 'Не вдалося увійти'],
  [
    'no network',
    () => Promise.reject(new TypeError('Failed to fetch')),
    'Не вдалося увійти',
  ],
])('explains a sign-in refused with %s', async (_, answer, message) => {
  fakeApi({ google: answer });
  open();

  await google.choose();

  expect((await screen.findByRole('alert')).textContent).toContain(message);
  expect(loginHeading()).not.toBeNull();
});

test('goes back to the sign-in page when the API rejects the token', async () => {
  fakeApi({ me: () => json({}, 401) });
  open();

  await google.choose();

  expect((await screen.findByRole('alert')).textContent).toContain(
    'Сесію завершено',
  );
  expect(loginHeading()).not.toBeNull();
  expect(window.location.pathname).toBe('/login');
  // An automatic sign-in here could go round and round.
  await screen.findByText('кнопка Google');
  expect(google.id.prompt).toHaveBeenCalledOnce();
  expect(google.id.initialize).toHaveBeenCalledOnce();
});

test('ends the session of a user who lost access', async () => {
  fakeApi({ me: () => json({}, 403) });
  open();

  await google.choose();

  expect((await screen.findByRole('alert')).textContent).toContain(
    'Цей акаунт не має доступу',
  );
  expect(loginHeading()).not.toBeNull();
});

test.each<[number, string]>([
  [429, 'Забагато спроб'],
  [503, 'Сервіс тимчасово недоступний'],
])('stays signed in when the profile answers %i', async (status, message) => {
  fakeApi({ me: () => json({}, status) });
  open();

  await google.choose();

  expect((await screen.findByRole('alert')).textContent).toContain(message);
  expect(screen.getByText('Олена Тестова')).toBeDefined();
  expect(loginHeading()).toBeNull();
});

test('signs out and does not sign in again by itself', async () => {
  fakeApi();
  open();
  await google.choose();

  fireEvent.click(await screen.findByRole('button', { name: 'Вийти' }));

  await screen.findByText('кнопка Google');
  expect(loginHeading()).not.toBeNull();
  expect(screen.queryByText('Олена Тестова')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(google.id.disableAutoSelect).toHaveBeenCalledOnce();
  expect(google.id.prompt).toHaveBeenCalledOnce();
});

test('says that the Google client ID is not set', async () => {
  fakeApi();
  vi.stubGlobal('google', undefined);

  open('/', '');

  expect((await screen.findByRole('alert')).textContent).toContain(
    'VITE_GOOGLE_CLIENT_ID',
  );
  expect(script()).toBeNull();
});

test('loads the Google script once and then shows the button', async () => {
  fakeApi();
  vi.stubGlobal('google', undefined);

  open();
  await waitFor(() => expect(script()).not.toBeNull());
  expect(document.querySelectorAll('script')).toHaveLength(1);
  expect(script()?.async).toBe(true);
  google.install();
  await act(async () => {
    script()!.dispatchEvent(new Event('load'));
  });

  expect(await screen.findByText('кнопка Google')).toBeDefined();
});

test('says that the Google script did not load', async () => {
  fakeApi();
  vi.stubGlobal('google', undefined);

  open();
  await waitFor(() => expect(script()).not.toBeNull());
  await act(async () => {
    script()!.dispatchEvent(new Event('error'));
  });

  expect(screen.getByRole('alert').textContent).toContain(
    'Не вдалося завантажити вхід Google',
  );
  expect(script()).toBeNull();
});

test.each([401, 403])(
  'ignores a %i which arrives after signing out',
  async (status) => {
    const profile = held();
    fakeApi({ me: () => profile.promise });
    open();
    await google.choose();
    await signOut();

    await profile.answer(json({}, status));

    expect(screen.queryByRole('alert')).toBeNull();
    expect(loginHeading()).not.toBeNull();
  },
);

test.each([401, 403])(
  'keeps a new session when the old one gets a late %i',
  async (status) => {
    const old = held();
    const answers = [sessionOf('first', 'Перша'), sessionOf('second', 'Друга')];
    fakeApi({
      google: () => answers.shift()!,
      me: (init) =>
        new Headers(init?.headers).get('Authorization') === 'Bearer first'
          ? old.promise
          : json({ ...user, name: 'Друга' }),
    });
    open();
    await google.choose();
    await signOut();
    await google.choose();
    await screen.findByText('Друга');

    await old.answer(json({}, status));

    expect(screen.getByText('Друга')).toBeDefined();
    expect(loginHeading()).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  },
);

test('does not let a late second sign-in replace the session', async () => {
  const first = held();
  const second = held();
  const answers = [first.promise, second.promise];
  const fetch = fakeApi({
    google: () => answers.shift()!,
    me: () => json({}, 503),
  });
  open();
  await screen.findByText('кнопка Google');
  await google.answer();
  await google.answer();
  await first.answer(sessionOf('first', 'Перша'));
  await screen.findByText('Перша');

  await second.answer(sessionOf('second', 'Друга'));

  expect(screen.getByText('Перша')).toBeDefined();
  expect(screen.queryByText('Друга')).toBeNull();
  const tokens = fetch.mock.calls
    .filter(([path]) => path === '/api/auth/me')
    .map(([, init]) => new Headers(init?.headers).get('Authorization'));
  expect(new Set(tokens)).toEqual(new Set(['Bearer first']));
});

test('does not sign in again with an answer late for signing out', async () => {
  const second = held();
  const answers = [signedIn(), second.promise];
  fakeApi({ google: () => answers.shift()! });
  open();
  await screen.findByText('кнопка Google');
  await google.answer();
  await google.answer();
  await signOut();

  await second.answer(sessionOf('second', 'Друга'));

  expect(screen.queryByText('Друга')).toBeNull();
  expect(loginHeading()).not.toBeNull();
});

test('does not show the previous user to the next one', async () => {
  const answers = [sessionOf('first', 'Перша'), sessionOf('second', 'Друга')];
  const profiles = [json({ ...user, name: 'Перша' }), held().promise];
  let asked = 0;
  fakeApi({
    google: () => answers.shift()!,
    me: (init) =>
      new Headers(init?.headers).get('Authorization') === 'Bearer first'
        ? profiles[0]!
        : (asked++, profiles[1]!),
  });
  open();
  await google.choose();
  await screen.findByText('Перша');
  await signOut();

  await google.choose();

  expect(await screen.findByText('Друга')).toBeDefined();
  expect(screen.queryByText('Перша')).toBeNull();
  expect(asked).toBeGreaterThan(0);
});

test('dismisses the Google prompt on leaving the sign-in page', async () => {
  fakeApi();
  open();
  await screen.findByText('кнопка Google');
  google.id.cancel.mockClear();

  await google.answer();
  await screen.findByRole('button', { name: 'Вийти' });

  expect(google.id.cancel).toHaveBeenCalledOnce();
});

test.each([
  ['empty', {}],
  ['incomplete', { id: user.id, role: 'USER' }],
])('keeps the name when the profile is %s', async (_, profile) => {
  fakeApi({ me: () => json(profile) });
  open();

  await google.choose();

  expect((await screen.findByRole('alert')).textContent).toContain(
    'Не вдалося отримати дані',
  );
  expect(screen.getByText('Олена Тестова')).toBeDefined();
});

/** Lets the test say when the time of a request is up. */
function controlledTimeout() {
  const timers: AbortController[] = [];
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
    timers.push(new AbortController());
    return timers.at(-1)!.signal;
  });
  const expire = async () => {
    await act(async () =>
      timers.at(-1)!.abort(new DOMException('', 'TimeoutError')),
    );
  };
  return { timeout, expire };
}

test.each<[string, Parameters<typeof fakeApi>[0]]>([
  ['sign-in', { google: silent }],
  ['profile', { me: silent }],
])('says that the %s request timed out', async (_, api) => {
  const { timeout, expire } = controlledTimeout();
  fakeApi(api);
  open();
  await google.choose();

  await expire();

  expect((await screen.findByRole('alert')).textContent).toContain(
    'Сервер не відповів вчасно',
  );
  expect(timeout).toHaveBeenCalledWith(15_000);
});

test('gives up on a Google script which does not load', async () => {
  vi.useFakeTimers();
  fakeApi();
  vi.stubGlobal('google', undefined);
  open();
  // The session is asked about first.
  await act(() => vi.advanceTimersByTimeAsync(100));
  expect(script()).not.toBeNull();

  await act(() => vi.advanceTimersByTimeAsync(15_000));

  expect(screen.getByRole('alert').textContent).toContain(
    'Не вдалося завантажити вхід Google',
  );
  expect(script()).toBeNull();
});
