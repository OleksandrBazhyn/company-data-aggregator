import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import type {
  ProviderFailure,
  ProviderResponse,
} from './provider.interface.js';
import {
  DEFAULT_LOGIN_TIMEOUT_MS,
  DEFAULT_LOGINS_PER_DAY,
  LOGIN_PAUSE_MS,
  type LoginResult,
  SESSION_EXPIRED,
  SessionManager,
  type SessionOptions,
} from './session-manager.js';

const DAY_MS = 24 * 60 * 60_000;

const found: ProviderResponse = {
  status: 'found',
  fetchedAt: '2026-01-01T00:00:00.000Z',
  data: {},
};
const rejected: ProviderFailure = {
  status: 'failed',
  errorClass: 'our_fault',
  reason: 'auth',
};
const unreachable: ProviderFailure = {
  status: 'failed',
  errorClass: 'transient',
  reason: 'network',
};
const timedOut = {
  status: 'failed',
  errorClass: 'transient',
  reason: 'timeout',
};
const dead = { status: 'failed', errorClass: 'bad_content', reason: 'auth' };

let time: number;
let warn: jest.Spied<Logger['warn']>;

beforeEach(() => {
  time = 0;
  warn = jest.spyOn(Logger.prototype, 'warn').mockReturnValue();
});
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

const signedIn = (session: string): LoginResult<string> => ({
  status: 'signed_in',
  session,
});

/** A login which gives `session-1`, `session-2` and so on. */
function setup(options: Partial<SessionOptions<string>> = {}) {
  let count = 0;
  const login = jest.fn<SessionOptions<string>['login']>(() => {
    count += 1;
    return Promise.resolve(signedIn(`session-${count}`));
  });
  const manager = new SessionManager<string>(
    { name: 'source', login, ...options },
    () => time,
  );
  return { manager, login };
}

const answer = () => Promise.resolve(found);

/** Calls which the test ends one by one, in any order. */
function deferred() {
  const calls: {
    session: string;
    accept: () => void;
    refuse: () => void;
  }[] = [];
  const work = (session: string) =>
    new Promise<ProviderResponse | typeof SESSION_EXPIRED>((resolve) => {
      calls.push({
        session,
        accept: () => resolve(found),
        refuse: () => resolve(SESSION_EXPIRED),
      });
    });
  return { calls, work };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

/** A source which no longer accepts the sessions in `expired`. */
function source(expired: Set<string>) {
  return jest.fn((session: string) =>
    Promise.resolve(expired.has(session) ? SESSION_EXPIRED : found),
  );
}

describe('SessionManager', () => {
  it('signs in once for parallel requests and reuses the session', async () => {
    const { manager, login } = setup();
    const work = source(new Set());

    const answers = await Promise.all(
      Array.from({ length: 10 }, () => manager.run(work)),
    );
    await manager.run(work);

    expect(answers).toEqual(Array(10).fill(found));
    expect(login).toHaveBeenCalledTimes(1);
    expect(work.mock.calls).toEqual(Array(11).fill(['session-1']));
  });

  it('signs in once again for all requests of an expired session', async () => {
    const { manager, login } = setup();
    await manager.run(answer);
    const work = source(new Set(['session-1']));

    const answers = await Promise.all([manager.run(work), manager.run(work)]);

    expect(answers).toEqual([found, found]);
    expect(login).toHaveBeenCalledTimes(2);
  });

  it('keeps the new session when an old one is reported expired late', async () => {
    const { manager, login } = setup();
    await manager.run(answer);
    let release!: () => void;
    const slow = manager.run(async (session) => {
      if (session !== 'session-1') return found;
      await new Promise<void>((resolve) => (release = resolve));
      return SESSION_EXPIRED;
    });
    await manager.run(source(new Set(['session-1'])));

    release();

    await expect(slow).resolves.toEqual(found);
    expect(login).toHaveBeenCalledTimes(2);
  });

  it('pauses the logins when a session is refused before it ever worked', async () => {
    const { manager, login } = setup();
    const work = source(new Set(['session-1']));

    await expect(manager.run(work)).resolves.toEqual(dead);
    await expect(manager.run(work)).resolves.toEqual(dead);
    expect(login).toHaveBeenCalledTimes(1);
    expect(work).toHaveBeenCalledTimes(1);

    time += LOGIN_PAUSE_MS;
    await expect(manager.run(work)).resolves.toEqual(found);
    expect(login).toHaveBeenCalledTimes(2);
  });

  it('pauses when a call which has not yet retried finds the new session refused', async () => {
    const { manager, login } = setup();
    await manager.run(answer);
    const { calls, work } = deferred();

    const first = manager.run(work);
    await settle();
    calls[0]!.refuse();
    await settle();
    const second = manager.run(work);
    await settle();
    expect(calls.map((call) => call.session)).toEqual([
      'session-1',
      'session-2',
      'session-2',
    ]);
    calls[2]!.refuse();
    await settle();
    calls[1]!.refuse();

    await expect(Promise.all([first, second])).resolves.toEqual([dead, dead]);
    expect(login).toHaveBeenCalledTimes(2);
    expect(calls).toHaveLength(3);
  });

  it('does not pause when a session which has worked expires on the retry', async () => {
    const { manager, login } = setup();
    await manager.run(answer);
    const { calls, work } = deferred();

    const slow = manager.run(work);
    await settle();
    // Meanwhile the session expires and its successor works.
    await manager.run(source(new Set(['session-1'])));
    calls[0]!.refuse();
    await settle();
    expect(calls[1]!.session).toBe('session-2');
    calls[1]!.refuse();

    await expect(slow).resolves.toEqual(dead);
    await expect(manager.run(answer)).resolves.toEqual(found);
    expect(login).toHaveBeenCalledTimes(3);
  });

  it('tells sessions apart when the login gives the same object', async () => {
    const same = signedIn('same');
    const { manager, login } = setup();
    login.mockResolvedValue(same);
    await manager.run(answer);
    const { calls, work } = deferred();

    const slow = manager.run(work);
    await settle();
    let refusals = 1;
    await manager.run(() =>
      Promise.resolve(refusals-- > 0 ? SESSION_EXPIRED : found),
    );
    calls[0]!.refuse();
    await settle();
    calls[1]!.accept();

    await expect(slow).resolves.toEqual(found);
    expect(login).toHaveBeenCalledTimes(2);
  });

  it('repeats the failure of a login for 60 s without a new attempt', async () => {
    const { manager, login } = setup();
    login.mockResolvedValueOnce(rejected);
    const work = source(new Set());

    await expect(manager.run(work)).resolves.toEqual(rejected);
    time += LOGIN_PAUSE_MS - 1;
    await expect(manager.run(work)).resolves.toEqual(rejected);
    expect(login).toHaveBeenCalledTimes(1);
    expect(work).not.toHaveBeenCalled();

    time += 1;
    await expect(manager.run(work)).resolves.toEqual(found);
    expect(login).toHaveBeenCalledTimes(2);
  });

  it('gives one failed login to every request waiting for it', async () => {
    const { manager, login } = setup();
    login.mockResolvedValue(unreachable);

    const answers = await Promise.all([
      manager.run(answer),
      manager.run(answer),
    ]);

    expect(answers).toEqual([unreachable, unreachable]);
    expect(login).toHaveBeenCalledTimes(1);
  });

  it('passes on a rejected login and pauses after it', async () => {
    const { manager, login } = setup();
    login.mockRejectedValueOnce(new Error('bug with a secret'));

    await expect(manager.run(answer)).rejects.toThrow('bug');
    expect(warn.mock.calls).toEqual([['The login to "source" threw: Error']]);
    await expect(manager.run(answer)).resolves.toEqual({
      status: 'failed',
      errorClass: 'bad_content',
      reason: 'parse',
    });
    expect(login).toHaveBeenCalledTimes(1);
  });

  it('does not stop the shared login when one client leaves', async () => {
    const { manager, login } = setup();
    let finish!: () => void;
    let loginSignal: AbortSignal | undefined;
    login.mockImplementation((signal) => {
      loginSignal = signal;
      return new Promise((resolve) => {
        finish = () => resolve(signedIn('shared'));
      });
    });
    const controller = new AbortController();
    const work = source(new Set());

    const leaving = manager.run(work, controller.signal);
    const staying = manager.run(work);
    controller.abort();

    await expect(leaving).resolves.toEqual(timedOut);
    expect(loginSignal!.aborted).toBe(false);
    finish();
    await expect(staying).resolves.toEqual(found);
    expect(work.mock.calls).toEqual([['shared']]);
    expect(login).toHaveBeenCalledTimes(1);
  });

  it('does not sign in for a client which has already left', async () => {
    const { manager, login } = setup();

    await expect(manager.run(answer, AbortSignal.abort())).resolves.toEqual(
      timedOut,
    );
    expect(login).not.toHaveBeenCalled();
  });

  it.each([
    ['the default', {}, DEFAULT_LOGIN_TIMEOUT_MS],
    ['its own', { loginTimeoutMs: 1000 }, 1000],
  ])(
    'gives a login up after %s timeout and pauses',
    async (_, options, timeoutMs) => {
      jest.useFakeTimers();
      const { manager, login } = setup(options);
      let loginSignal: AbortSignal | undefined;
      login.mockImplementation((signal) => {
        loginSignal = signal;
        return new Promise(() => undefined);
      });
      let response: ProviderResponse | undefined;
      void manager.run(answer).then((value) => (response = value));

      await jest.advanceTimersByTimeAsync(timeoutMs - 1);
      expect(response).toBeUndefined();
      await jest.advanceTimersByTimeAsync(1);

      expect(response).toEqual(timedOut);
      expect(loginSignal!.aborted).toBe(true);
      await expect(manager.run(answer)).resolves.toEqual(timedOut);
      expect(login).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
    },
  );

  describe('the limit of logins in 24 h', () => {
    /** Every call finds the session of the one before expired. */
    async function relogin(manager: SessionManager<string>, times: number) {
      const expired = new Set<string>();
      const responses: ProviderResponse[] = [];
      for (let i = 0; i < times; i += 1) {
        responses.push(
          await manager.run((session) => {
            if (expired.has(session)) return Promise.resolve(SESSION_EXPIRED);
            expired.add(session);
            return answer();
          }),
        );
      }
      return responses;
    }

    const limited = {
      status: 'failed',
      errorClass: 'transient',
      reason: 'auth',
    } as const;

    it.each([
      ['the default', {}, DEFAULT_LOGINS_PER_DAY],
      ['its own', { loginsPerDay: 2 }, 2],
    ])('refuses without a login after %s', async (_, options, limit) => {
      const { manager, login } = setup(options);

      const responses = await relogin(manager, limit + 2);

      expect(responses.slice(0, limit)).toEqual(Array(limit).fill(found));
      expect(responses.slice(limit)).toEqual([limited, limited]);
      expect(login).toHaveBeenCalledTimes(limit);
      expect(warn.mock.calls).toEqual([
        [`The logins to "source" are spent: ${limit} in 24 h`],
      ]);
    });

    it('counts the last 24 hours only', async () => {
      const { manager, login } = setup({ loginsPerDay: 2 });
      await relogin(manager, 1);
      time += 1000;
      login.mockResolvedValueOnce(unreachable);
      await manager.run((session) =>
        Promise.resolve(session === 'session-1' ? SESSION_EXPIRED : found),
      );

      time = DAY_MS - 1;
      await expect(manager.run(answer)).resolves.toEqual(limited);
      time = DAY_MS;
      await expect(manager.run(answer)).resolves.toEqual(found);
      expect(login).toHaveBeenCalledTimes(3);
    });

    const blocked: ProviderFailure = {
      status: 'failed',
      errorClass: 'blocked',
      reason: 'auth',
      httpStatus: 403,
    };

    it.each([
      ['a rejected login', rejected, rejected],
      ['a denied access', blocked, blocked],
      ['an unreachable source', unreachable, limited],
      [
        'an unexpected page',
        { ...unreachable, errorClass: 'bad_content', reason: 'parse' } as const,
        limited,
      ],
    ])(
      'repeats only a refusal of access once spent: after %s',
      async (_, failure, expected) => {
        const { manager, login } = setup({ loginsPerDay: 1 });
        login.mockResolvedValue(failure);

        await manager.run(answer);
        time += LOGIN_PAUSE_MS;

        await expect(manager.run(answer)).resolves.toEqual(expected);
        expect(login).toHaveBeenCalledTimes(1);
      },
    );
  });
});
