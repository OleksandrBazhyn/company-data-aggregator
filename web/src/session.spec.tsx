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

const olena = {
  id: '00000000-0000-4000-8000-000000000001',
  email: 'olena@example.com',
  name: 'Олена Тестова',
  role: 'USER',
};
const taras = {
  id: '00000000-0000-4000-8000-000000000002',
  email: 'taras@example.com',
  name: 'Тарас Тестовий',
  role: 'USER',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

const found = (code: string) =>
  json({
    edrpou: code,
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

type Answer = () => Response | Promise<Response>;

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

/** The API: the access token `valid` is the only one it accepts. */
let api: {
  user: typeof olena;
  valid: string;
  issued: number;
  refresh?: Answer;
  logout?: Answer;
  company: (code: string) => Response | Promise<Response>;
};
let calls: { path: string; init?: RequestInit }[];
let prompt: ReturnType<typeof vi.fn<GoogleId['prompt']>>;
let credential: () => Promise<void>;

const issue = () => {
  api.valid = `access-${++api.issued}`;
  return json({ accessToken: api.valid, user: api.user });
};
/** As after 15 minutes: no token in hand is accepted any more. */
const expire = () => {
  api.valid = 'none';
};

beforeEach(() => {
  api = { user: olena, valid: 'none', issued: 0, company: found };
  calls = [];
  prompt = vi.fn<GoogleId['prompt']>();
  let callback: ((response: { credential: string }) => void) | undefined;
  const id: Partial<GoogleId> = {
    initialize: (config) => {
      callback = config.callback;
    },
    renderButton: (parent) => {
      parent.textContent = 'кнопка Google';
    },
    prompt,
    cancel: () => {},
    disableAutoSelect: () => {},
  };
  vi.stubGlobal('google', { accounts: { id } });
  credential = async () => {
    await screen.findByText('кнопка Google');
    await act(async () => callback!({ credential: 'id-token' }));
  };
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    if (path === '/api/auth/methods') return json({ demo: false });
    calls.push({ path, init });
    if (path === '/api/auth/google') return issue();
    if (path === '/api/auth/refresh') return (api.refresh ?? issue)();
    if (path === '/api/auth/logout') {
      return api.logout?.() ?? new Response(null, { status: 204 });
    }
    const bearer = new Headers(init?.headers).get('Authorization');
    if (bearer !== `Bearer ${api.valid}`) return json({}, 401);
    if (path === '/api/auth/me') return json(api.user);
    return api.company(/companies\/(\d+)/.exec(path)![1]!);
  });
  window.history.pushState(null, '', '/');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const open = () =>
  render(
    <StrictMode>
      <App googleClientId="client-id" />
    </StrictMode>,
  );

const sent = (path: string) => calls.filter((call) => call.path === path);
const refreshes = () => sent('/api/auth/refresh').length;
const input = () =>
  screen.getByRole<HTMLInputElement>('textbox', { name: 'Код компанії' });
const companyHeading = () =>
  screen.queryByRole('heading', { name: 'Demo-company' });
const loginHeading = () => screen.queryByRole('heading', { name: 'Вхід' });
const exit = () =>
  fireEvent.click(screen.getByRole('button', { name: 'Вийти' }));

function search(code: string) {
  fireEvent.change(input(), { target: { value: code } });
  fireEvent.click(screen.getByRole('button', { name: 'Шукати' }));
}

async function openWithCompany() {
  open();
  await screen.findByText('Олена Тестова');
  search('12345678');
  await screen.findByRole('heading', { name: 'Demo-company' });
}

const again = () =>
  fireEvent.click(screen.getByRole('button', { name: 'Оновити з джерел' }));

test('restores the session on load without asking Google', async () => {
  const answer = held();
  api.refresh = () => answer.promise;

  open();

  expect(screen.getByRole('status').textContent).toContain('Відновлюємо сесію');
  expect(loginHeading()).toBeNull();
  await answer.answer(issue());
  expect(await screen.findByText('Олена Тестова')).toBeDefined();
  expect(refreshes()).toBe(1);
  expect(prompt).not.toHaveBeenCalled();
});

test('marks every request which uses the cookie', async () => {
  api.refresh = () => json({}, 401);
  open();
  await credential();
  await screen.findByText('Олена Тестова');
  api.refresh = undefined;
  expire();
  search('12345678');
  await screen.findByRole('heading', { name: 'Demo-company' });
  exit();
  await screen.findByText('кнопка Google');

  for (const path of [
    '/api/auth/google',
    '/api/auth/refresh',
    '/api/auth/logout',
  ]) {
    const [call] = sent(path);
    expect(call!.init?.method).toBe('POST');
    expect(new Headers(call!.init?.headers).get('X-Requested-With')).toBe('web');
  }
});

test.each<[string, Answer, string]>([
  ['503', () => json({}, 503), 'Сервіс тимчасово недоступний'],
  [
    'no network',
    () => Promise.reject(new TypeError('Failed to fetch')),
    'Перевірте з’єднання',
  ],
])(
  'says why the session was not restored with %s',
  async (_, answer, message) => {
    api.refresh = answer;
    open();

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Не вдалося відновити сесію');
    expect(alert.textContent).toContain(message);
    expect(prompt).not.toHaveBeenCalled();

    api.refresh = issue;
    fireEvent.click(
      screen.getByRole('button', { name: 'Спробувати ще раз' }),
    );

    expect(await screen.findByText('Олена Тестова')).toBeDefined();
  },
);

test('says that a disabled user has no access on load', async () => {
  api.refresh = () => json({}, 403);

  open();

  expect((await screen.findByRole('alert')).textContent).toContain(
    'не має доступу',
  );
});

test('shows no reason when there is no session', async () => {
  api.refresh = () => json({}, 401);

  open();
  await screen.findByText('кнопка Google');

  expect(screen.queryByRole('alert')).toBeNull();
  expect(prompt).toHaveBeenCalledOnce();
});

test('refreshes an expired token and keeps the screen', async () => {
  await openWithCompany();
  fireEvent.change(input(), { target: { value: '8765' } });
  expire();

  again();

  await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  expect(refreshes()).toBe(2);
  expect(companyHeading()).not.toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(input().value).toBe('8765');
  const last = calls.at(-1)!;
  expect(last.path).toBe('/api/companies/12345678?refresh=true');
  expect(new Headers(last.init?.headers).get('Authorization')).toBe(
    'Bearer access-2',
  );
});

test('refreshes once for requests rejected together', async () => {
  await openWithCompany();
  const answer = held();
  api.refresh = () => answer.promise;
  expire();

  // Two requests which are both told 401 before the refresh answers.
  search('87654321');
  search('11111111');
  await act(async () => {});
  expect(sent('/api/companies/11111111')).toHaveLength(1);
  expect(refreshes()).toBe(2);
  await answer.answer(issue());

  await screen.findByRole('heading', { name: 'Demo-company' });
  expect(refreshes()).toBe(2);
});

test('retries a request only once', async () => {
  await openWithCompany();
  api.company = () => json({}, 401);
  const before = sent('/api/companies/12345678?refresh=true').length;

  again();

  expect((await screen.findByRole('alert')).textContent).toContain(
    'Не вдалося отримати дані',
  );
  expect(sent('/api/companies/12345678?refresh=true')).toHaveLength(before + 2);
  expect(refreshes()).toBe(2);
  expect(loginHeading()).toBeNull();
});

test.each([
  [401, 'Сесію завершено'],
  [403, 'не має доступу'],
])('ends the session when the refresh answers %i', async (status, message) => {
  await openWithCompany();
  api.refresh = () => json({}, status);
  expire();

  again();

  expect((await screen.findByRole('alert')).textContent).toContain(message);
  expect(loginHeading()).not.toBeNull();
  await screen.findByText('кнопка Google');
  expect(prompt).not.toHaveBeenCalled();
});

test.each([429, 503])(
  'stays signed in when the refresh answers %i',
  async (status) => {
    await openWithCompany();
    api.refresh = () => json({}, status);
    expire();

    again();

    expect((await screen.findByRole('alert')).textContent).toContain(
      'Показано попередню відповідь',
    );
    expect(loginHeading()).toBeNull();
    expect(companyHeading()).not.toBeNull();
  },
);

test('keeps nothing of the previous user after a refresh as another', async () => {
  await openWithCompany();
  api.user = taras;
  expire();

  again();

  expect(await screen.findByText('Тарас Тестовий')).toBeDefined();
  expect(screen.queryByText('Олена Тестова')).toBeNull();
  expect(companyHeading()).toBeNull();
  expect(input().value).toBe('');
  // The question of the previous user is not asked as the next one.
  expect(sent('/api/companies/12345678?refresh=true')).toHaveLength(1);
});

test('does not refresh for an answer late for signing out', async () => {
  const late = held();
  open();
  await screen.findByText('Олена Тестова');
  api.company = () => late.promise;
  search('12345678');
  exit();
  await screen.findByText('кнопка Google');

  await late.answer(json({}, 401));

  expect(refreshes()).toBe(1);
  expect(screen.queryByRole('alert')).toBeNull();
});

test('says that the session is still open when logout fails', async () => {
  await openWithCompany();
  api.logout = () => json({}, 503);

  exit();

  expect((await screen.findByRole('alert')).textContent).toContain(
    'сесія ще відкрита',
  );
  expect(loginHeading()).toBeNull();
  expect(companyHeading()).not.toBeNull();

  api.logout = undefined;
  exit();

  await screen.findByText('кнопка Google');
  expect(loginHeading()).not.toBeNull();
});

/** Web Locks which give the lock only when the test lets them. */
function fakeLocks() {
  const names: string[] = [];
  let free = Promise.resolve<unknown>(undefined);
  const hold = () => {
    let release!: () => void;
    free = new Promise<void>((resolve) => (release = resolve));
    return async () => {
      await act(async () => release());
    };
  };
  vi.stubGlobal('navigator', {
    locks: {
      request: (name: string, work: () => Promise<unknown>) => {
        names.push(name);
        const result = free.then(work);
        free = result.catch(() => {});
        return result;
      },
    },
  });
  return { names, hold };
}

test('changes the cookie only while no other tab does', async () => {
  const locks = fakeLocks();
  const otherTab = locks.hold();
  open();
  await act(async () => {});
  expect(refreshes()).toBe(0);

  await otherTab();
  await screen.findByText('Олена Тестова');
  expect(refreshes()).toBe(1);

  const logoutAfter = locks.hold();
  exit();
  await act(async () => {});
  expect(sent('/api/auth/logout')).toHaveLength(0);
  await logoutAfter();
  await screen.findByText('кнопка Google');

  const signInAfter = locks.hold();
  await credential();
  expect(sent('/api/auth/google')).toHaveLength(0);
  await signInAfter();
  await screen.findByText('Олена Тестова');

  expect(new Set(locks.names).size).toBe(1);
});

test('lets the cookie requests outlive the page', async () => {
  await openWithCompany();
  exit();
  await screen.findByText('кнопка Google');

  for (const path of ['/api/auth/refresh', '/api/auth/logout']) {
    expect(sent(path)[0]!.init?.keepalive).toBe(true);
  }
});

test('leaves after logout though a refresh brought another user', async () => {
  fakeLocks();
  await openWithCompany();
  const answer = held();
  api.refresh = () => answer.promise;
  expire();
  again();
  await waitFor(() => expect(refreshes()).toBe(2));
  exit();

  api.user = taras;
  await answer.answer(issue());

  await screen.findByText('кнопка Google');
  expect(loginHeading()).not.toBeNull();
  expect(sent('/api/auth/logout')).toHaveLength(1);
});

test.each<[string, Answer | undefined]>([
  ['answers', undefined],
  ['fails', () => json({}, 503)],
])(
  'ends a refused session on the server too, when logout %s',
  async (_, logout) => {
    await openWithCompany();
    api.logout = logout;
    api.company = () => json({}, 403);

    again();

    expect((await screen.findByRole('alert')).textContent).toContain(
      'не має доступу',
    );
    await waitFor(() => expect(sent('/api/auth/logout')).toHaveLength(1));
    expect(loginHeading()).not.toBeNull();
  },
);

/** What a tab tells the others: of whose session, unless the user signed out. */
const message = (ending: string, userId = olena.id) =>
  ending === 'signed-out' ? { ending } : { ending, userId };

/** The channels of this tab, and a way to speak as another one. */
function fakeChannels() {
  const listening = new Set<Channel>();
  const posted: unknown[] = [];
  class Channel {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    constructor() {
      listening.add(this);
    }
    postMessage(data: unknown) {
      posted.push(data);
    }
    close() {
      listening.delete(this);
    }
  }
  vi.stubGlobal('BroadcastChannel', Channel);
  const fromOtherTab = async (data: unknown) => {
    await act(async () => {
      for (const channel of listening) channel.onmessage?.({ data });
    });
  };
  return { posted, fromOtherTab };
}

test.each([
  ['signed-out', /^$/],
  ['ended', /Сесію завершено/],
  ['denied', /не має доступу/],
])('leaves when another tab says %s', async (reason, notice) => {
  const tabs = fakeChannels();
  await openWithCompany();

  await tabs.fromOtherTab(message(reason));

  await screen.findByText('кнопка Google');
  expect(loginHeading()).not.toBeNull();
  expect(screen.queryByRole('alert')?.textContent ?? '').toMatch(notice);
  // Told by another tab: nothing to do in the API, nothing to tell back.
  expect(sent('/api/auth/logout')).toHaveLength(0);
  expect(tabs.posted).toEqual([]);
  expect(prompt).not.toHaveBeenCalled();
});

test('forgets the code when another tab signs out', async () => {
  const tabs = fakeChannels();
  await openWithCompany();

  await tabs.fromOtherTab(message('signed-out'));
  await credential();

  await screen.findByText('Олена Тестова');
  expect(input().value).toBe('');
});

test.each<[string, string, () => void]>([
  ['signed-out', 'at signing out', () => exit()],
  [
    'ended',
    'when the refresh answers 401',
    () => {
      api.refresh = () => json({}, 401);
      expire();
      again();
    },
  ],
  [
    'denied',
    'when the refresh answers 403',
    () => {
      api.refresh = () => json({}, 403);
      expire();
      again();
    },
  ],
  [
    'denied',
    'when a request answers 403',
    () => {
      api.company = () => json({}, 403);
      again();
    },
  ],
])('tells the other tabs "%s" %s', async (reason, _, happen) => {
  const tabs = fakeChannels();
  await openWithCompany();

  happen();

  await screen.findByText('кнопка Google');
  expect(tabs.posted).toEqual([message(reason)]);
});

test('tells the other tabs nothing while logout fails', async () => {
  const tabs = fakeChannels();
  await openWithCompany();
  api.logout = () => json({}, 503);

  exit();

  await screen.findByRole('alert');
  expect(tabs.posted).toEqual([]);
});

test('ignores other tabs without a session', async () => {
  const tabs = fakeChannels();
  api.refresh = () => json({}, 503);
  open();
  await screen.findByRole('alert');

  await tabs.fromOtherTab(message('signed-out'));

  expect(screen.getByRole('alert').textContent).toContain(
    'Не вдалося відновити сесію',
  );
});

test('works without BroadcastChannel', async () => {
  vi.stubGlobal('BroadcastChannel', undefined);
  await openWithCompany();

  exit();
  await screen.findByText('кнопка Google');

  expect(loginHeading()).not.toBeNull();
});

const lost: [string, Answer][] = [
  ['no network', () => Promise.reject(new TypeError('Failed to fetch'))],
  ['a timeout', () => Promise.reject(new DOMException('', 'TimeoutError'))],
  ['500', () => json({}, 500)],
  ['503', () => json({}, 503)],
];

test.each(lost)(
  'asks to refresh again at once after %s, under the same lock',
  async (_, failure) => {
    const locks = fakeLocks();
    api.refresh = () => {
      api.refresh = undefined;
      return failure();
    };

    open();

    expect(await screen.findByText('Олена Тестова')).toBeDefined();
    expect(refreshes()).toBe(2);
    // StrictMode loads twice, and both share the one request of the lock.
    expect(locks.names).toHaveLength(1);
  },
);

test.each(lost)(
  'gives up after the second refresh which ends with %s',
  async (_, failure) => {
    api.refresh = failure;

    open();

    await screen.findByRole('alert');
    expect(refreshes()).toBe(2);
  },
);

test.each([401, 403, 429])(
  'does not ask to refresh again after a %i',
  async (status) => {
    api.refresh = () => json({}, status);

    open();
    await screen.findByText('кнопка Google');

    expect(refreshes()).toBe(1);
  },
);

test.each(['ended', 'denied'])(
  'stays when another tab says "%s" of another user',
  async (ending) => {
    const tabs = fakeChannels();
    await openWithCompany();

    await tabs.fromOtherTab(message(ending, taras.id));

    expect(loginHeading()).toBeNull();
    expect(companyHeading()).not.toBeNull();
  },
);

/** What the API answers to the user of the access token in hand. */
const refuse = () => {
  api.company = () => json({}, 403);
};

test('moves to the user of the cookie after a 403, and ends nothing', async () => {
  const tabs = fakeChannels();
  await openWithCompany();
  // Another tab has signed in as another, and this one is refused.
  api.user = taras;
  refuse();

  again();

  expect(await screen.findByText('Тарас Тестовий')).toBeDefined();
  expect(screen.queryByText('Олена Тестова')).toBeNull();
  expect(companyHeading()).toBeNull();
  expect(sent('/api/auth/logout')).toHaveLength(0);
  expect(tabs.posted).toEqual([]);
});

test('ends a session refused though the refresh goes through, once', async () => {
  await openWithCompany();
  refuse();

  again();

  expect((await screen.findByRole('alert')).textContent).toContain(
    'не має доступу',
  );
  await waitFor(() => expect(sent('/api/auth/logout')).toHaveLength(1));
  await act(async () => {});
  expect(refreshes()).toBe(2);
  expect(sent('/api/companies/12345678?refresh=true')).toHaveLength(1);
});

test.each([401, 403])(
  'leaves the sessions to the API when the refresh after a 403 answers %i',
  async (status) => {
    await openWithCompany();
    api.refresh = () => json({}, status);
    refuse();

    again();

    expect((await screen.findByRole('alert')).textContent).toContain(
      'не має доступу',
    );
    expect(loginHeading()).not.toBeNull();
    expect(sent('/api/auth/logout')).toHaveLength(0);
  },
);

test('ends only this tab when the cookie of a 403 cannot be asked about', async () => {
  const tabs = fakeChannels();
  await openWithCompany();
  api.refresh = () => json({}, 503);
  refuse();

  again();

  expect((await screen.findByRole('alert')).textContent).toContain(
    'не має доступу',
  );
  expect(sent('/api/auth/logout')).toHaveLength(0);
  expect(tabs.posted).toEqual([]);
});
