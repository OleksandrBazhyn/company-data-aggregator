import {
  type ContractScenario,
  type ContractScenarios,
  providerContract,
} from './contract.js';
import { httpFailure } from './http-failure.js';
import {
  MockPartnerProvider,
  MockProvider,
  MockRequestsProvider,
} from './mock.provider.js';
import type {
  CompanyDataProvider,
  FetchOptions,
  ProviderResponse,
} from './provider.interface.js';
import { SESSION_EXPIRED, SessionManager } from './session-manager.js';

const CODE = '12345678';
const AT = '2026-01-15T10:00:00.000Z';

describe.each([
  ['mock', MockProvider],
  ['mock-requests', MockRequestsProvider],
  ['mock-partner', MockPartnerProvider],
] as const)('contract of %s', (name, Mock) => {
  const mock =
    (fault?: 'server_error' | 'forbidden' | 'empty' | 'expired_session') =>
    () => ({ provider: new Mock({ delayMs: 0, fault }), code: CODE });

  const cases = providerContract(name, {
    found: mock(),
    notFound: () => ({ ...mock()(), code: '00000000' }),
    transient: mock('server_error'),
    blocked: mock('forbidden'),
    badContent: mock('expired_session'),
    ourFault: 'the mock has no key and no login to reject',
    emptyAnswer: mock('empty'),
    expiredSession: 'the mock cannot drop a session and accept the next one',
    noAnswer: () => ({ provider: new Mock({ fault: 'slow' }), code: CODE }),
  });

  it.each(cases)('$title', ({ run }) => run());
});

const GOOD: ProviderResponse = {
  status: 'found',
  fetchedAt: AT,
  data: {
    name: 'Fixture-company',
    certificates: [
      {
        serial: 'F-1',
        name: 'Fixture Signer',
        type: 'Fixture',
        crypt: 'SIGN',
        status: 'ACTIVE',
        startDate: '2025-01-01',
        endDate: null,
      },
    ],
    licenses: [
      {
        externalId: 'L-1',
        type: 'OTHER',
        modules: [{ name: 'reports', expiresAt: '2027-01-01' }],
      },
    ],
    vat: { isPayer: false },
    certificateRequests: [
      { person: 'Fixture Signer', submittedAt: '2024-12-25' },
    ],
  },
};

const failure = (status: number) => httpFailure(status);
const PARSE: ProviderResponse = {
  status: 'failed',
  errorClass: 'bad_content',
  reason: 'parse',
  httpStatus: 200,
};
const TIMEOUT: ProviderResponse = {
  status: 'failed',
  errorClass: 'transient',
  reason: 'timeout',
};

type Fetch = (
  code: string,
  options?: FetchOptions,
) => Promise<ProviderResponse>;

function provider(
  fetch: Fetch,
  fields: Record<string, unknown> = {},
): CompanyDataProvider {
  return {
    name: 'fixture',
    categories: [
      'name',
      'licenses',
      'certificates',
      'certificateRequests',
      'vat',
    ],
    ttl: { freshSec: 60, staleSec: 3600 },
    role: 'primary',
    fetch,
    ...fields,
  };
}

const gives = (response: unknown, fields?: Record<string, unknown>) => () => ({
  provider: provider(
    () => Promise.resolve(response as ProviderResponse),
    fields,
  ),
  code: CODE,
});

const hangsUntilAborted: Fetch = (_code, { signal } = {}) =>
  new Promise((resolve) => {
    if (signal?.aborted) resolve(TIMEOUT);
    signal?.addEventListener('abort', () => resolve(TIMEOUT));
  });

/** A source with a session, the way an adapter would use `SessionManager`. */
function withSession({ signsInAgain = true } = {}) {
  let valid = 1;
  let logins = 0;
  const sessions = new SessionManager<number>({
    name: 'fixture',
    login: () => {
      logins += 1;
      // A login which does not renew gives the first session again.
      return Promise.resolve({
        status: 'signed_in',
        session: signsInAgain ? valid : 1,
      });
    },
  });
  return {
    provider: provider((_code, { signal } = {}) =>
      sessions.run(
        (session) =>
          Promise.resolve(session === valid ? GOOD : SESSION_EXPIRED),
        signal,
      ),
    ),
    code: CODE,
    logins: () => logins,
    expire: () => {
      valid += 1;
    },
  };
}

const GOOD_SCENARIOS: ContractScenarios = {
  found: gives(GOOD),
  notFound: gives({ status: 'not_found', fetchedAt: AT }),
  transient: gives(failure(503)),
  blocked: gives(failure(403)),
  badContent: gives(PARSE),
  ourFault: gives(failure(401)),
  emptyAnswer: gives(PARSE),
  expiredSession: () => withSession(),
  noAnswer: () => ({ provider: provider(hangsUntilAborted), code: CODE }),
};

const contract = (changed: Partial<ContractScenarios> = {}) =>
  providerContract(
    'fixture',
    { ...GOOD_SCENARIOS, ...changed },
    // So that a source which never answers fails at once.
    { abortGraceMs: 20 },
  );

function run(
  scenario: keyof ContractScenarios,
  broken: ContractScenarios[keyof ContractScenarios],
): Promise<void> {
  const found = contract({ [scenario]: broken }).find(
    (test) => test.scenario === scenario,
  );
  return found!.run();
}

/** `GOOD` with one certificate, license, or other part of the data replaced. */
const found = (data: Record<string, unknown>) =>
  gives({ status: 'found', fetchedAt: AT, data });
const [certificate] = (GOOD as { data: { certificates: object[] } }).data
  .certificates;
const [license] = (GOOD as { data: { licenses: object[] } }).data.licenses;

describe('providerContract', () => {
  it.each(contract())('accepts a correct adapter: $title', ({ run }) => run());

  it('has a case for every scenario and says why one is not reproduced', () => {
    const cases = contract({ ourFault: 'no key' });

    expect(cases.map((test) => test.scenario)).toEqual(
      Object.keys(GOOD_SCENARIOS),
    );
    expect(cases.map((test) => test.title)).toContain(
      'ourFault: not reproduced (no key)',
    );
  });

  it('fails a scenario which is neither given nor explained', async () => {
    await expect(run('blocked', undefined as never)).rejects.toThrow('blocked');
  });

  it('takes a source of the support partner', async () => {
    const partner = gives(
      {
        status: 'found',
        fetchedAt: AT,
        data: { supportPartner: 'Fixture-partner' },
      },
      { role: 'auxiliary', categories: ['supportPartner'] },
    );

    await expect(run('found', partner)).resolves.toBeUndefined();
  });

  it('rejects an auxiliary source of the partner and of something else', async () => {
    const mixed = gives(GOOD, {
      role: 'auxiliary',
      categories: ['supportPartner', 'certificateRequests'],
    });

    await expect(run('found', mixed)).rejects.toThrow('categories');
  });

  it('takes a fallback', async () => {
    const fallback = gives(GOOD, { role: 'fallback', standsInFor: 'mock' });

    await expect(run('found', fallback)).resolves.toBeUndefined();
  });

  it.each<[string, ContractScenario, string]>([
    ['another name', gives(GOOD, { name: 'other' }), 'name'],
    ['an unknown category', gives(GOOD, { categories: ['x'] }), 'categories'],
    ['a negative ttl', gives(GOOD, { ttl: { freshSec: -1 } }), 'ttl'],
    [
      'a fallback without a target',
      gives(GOOD, { role: 'fallback' }),
      'standsInFor',
    ],
    ['a concurrency of 0', gives(GOOD, { concurrency: 0 }), 'concurrency'],
    ['a status of its own', gives({ status: 'ok' }), 'status'],
    ['a cached mark', gives({ ...GOOD, cached: true }), 'cached'],
    [
      'a stale mark',
      gives({
        ...GOOD,
        stale: { errorClass: 'transient', reason: 'timeout' },
      }),
      'stale',
    ],
    [
      'a Date as fetchedAt',
      gives({ ...GOOD, fetchedAt: new Date(AT) }),
      'fetchedAt',
    ],
    [
      'a time without a zone',
      gives({ ...GOOD, fetchedAt: '2026-01-15T10:00:00' }),
      'fetchedAt',
    ],
    ['no data', gives({ status: 'found', fetchedAt: AT }), 'data'],
    ['found nothing', found({ certificates: [] }), 'empty'],
    ['a key which is no category', found({ owner: 'x' }), 'owner'],
    [
      'a category it does not declare',
      gives(GOOD, { categories: ['name'] }),
      'categories',
    ],
    [
      'an unavailable category it does not declare',
      gives(
        {
          status: 'found',
          fetchedAt: AT,
          data: { name: 'x' },
          unavailable: ['vat'],
        },
        { categories: ['name'] },
      ),
      'unavailable',
    ],
    [
      'a date in another format',
      found({ certificates: [{ ...certificate, endDate: '01.02.2027' }] }),
      'certificates.0.endDate',
    ],
    [
      'a day which does not exist',
      found({ certificates: [{ ...certificate, startDate: '2026-02-30' }] }),
      'certificates.0.startDate',
    ],
    [
      'a status of the source',
      found({ certificates: [{ ...certificate, status: 'VALID' }] }),
      'certificates.0.status',
    ],
    [
      'an empty serial',
      found({ certificates: [{ ...certificate, serial: ' ' }] }),
      'certificates.0.serial',
    ],
    [
      'a field the core does not know',
      found({ certificates: [{ ...certificate, password: 'x' }] }),
      'certificates.0',
    ],
    [
      'a license type of its own',
      found({ licenses: [{ ...license, type: 'CLOUD' }] }),
      'licenses.0.type',
    ],
    [
      'a module date with a time',
      found({
        licenses: [{ ...license, modules: [{ name: 'a', expiresAt: AT }] }],
      }),
      'licenses.0.modules.0.expiresAt',
    ],
    ['vat as text', found({ vat: { isPayer: 'no' } }), 'vat.isPayer'],
    [
      'a request with no person',
      found({ certificateRequests: [{ submittedAt: '2024-01-01' }] }),
      'certificateRequests.0.person',
    ],
    [
      'a value which JSON loses',
      found({
        vat: new (class {
          get isPayer() {
            return false;
          }
        })(),
      }),
      'data.vat.isPayer',
    ],
    [
      'a time with an offset',
      gives({ ...GOOD, fetchedAt: '2026-01-15T12:00:00.000+02:00' }),
      'fetchedAt',
    ],
    [
      'a time without milliseconds',
      gives({ ...GOOD, fetchedAt: '2026-01-15T10:00:00Z' }),
      'fetchedAt',
    ],
    [
      'only unavailable categories',
      gives({
        status: 'found',
        fetchedAt: AT,
        data: {},
        unavailable: ['vat'],
      }),
      'empty',
    ],
    [
      'a failure where data was expected',
      gives(PARSE),
      'status must be "found"',
    ],
  ])('rejects %s', async (_case, broken, message) => {
    await expect(run('found', broken)).rejects.toThrow(message);
  });

  it('rejects a source which throws instead of returning a failure', async () => {
    const broken = () => ({
      provider: provider(() => Promise.reject(new Error('fixture'))),
      code: CODE,
    });

    await expect(run('transient', broken)).rejects.toThrow('rejected');
  });

  it.each<[keyof ContractScenarios, string, unknown]>([
    ['notFound', 'a failure for no data', PARSE],
    ['notFound', 'found for no data', GOOD],
    ['transient', 'another class', failure(401)],
    ['blocked', 'another class', failure(503)],
    ['badContent', 'data for bad content', GOOD],
    ['ourFault', 'another class', failure(403)],
    ['emptyAnswer', 'not_found', { status: 'not_found', fetchedAt: AT }],
    [
      'emptyAnswer',
      'an empty success',
      { status: 'found', fetchedAt: AT, data: {} },
    ],
    [
      'transient',
      'an unknown reason',
      { status: 'failed', errorClass: 'transient', reason: 'dns' },
    ],
    ['blocked', 'a class against D-10', { ...failure(403), httpStatus: 500 }],
  ])('rejects in %s: %s', async (scenario, _case, response) => {
    await expect(run(scenario, gives(response))).rejects.toThrow();
  });

  it('rejects a session which is not renewed', async () => {
    const source = withSession({ signsInAgain: false });

    await expect(run('expiredSession', () => source)).rejects.toThrow(
      'status must be "found"',
    );
    // It was accepted first: the failure is that of the second login.
    expect(source.logins()).toBe(2);
  });

  it('rejects a source which ignores the signal', async () => {
    const broken = () => ({
      provider: provider(() => new Promise(() => undefined)),
      code: CODE,
    });

    await expect(run('noAnswer', broken)).rejects.toThrow('did not answer');
  });

  it.each([0, 5])(
    'rejects a source which only looks at the signal before its request (%i ms in)',
    async (ms) => {
      const broken = () => ({
        provider: provider(async (_code, { signal } = {}) => {
          if (ms) await new Promise((resolve) => setTimeout(resolve, ms));
          if (signal?.aborted) return TIMEOUT;
          return new Promise<ProviderResponse>(() => undefined);
        }),
        code: CODE,
      });

      await expect(run('noAnswer', broken)).rejects.toThrow('did not answer');
    },
  );

  it('rejects a source which reports an abort as something else', async () => {
    const broken = () => ({
      provider: provider(async (code, options) => {
        await hangsUntilAborted(code, options);
        return PARSE;
      }),
      code: CODE,
    });

    await expect(run('noAnswer', broken)).rejects.toThrow('transient');
  });

  it('rejects an empty success after a new login', async () => {
    let expired = false;
    const partial = {
      status: 'found',
      fetchedAt: AT,
      data: { licenses: [] },
      unavailable: ['vat'],
    } as const;
    const broken = () => ({
      provider: provider(() => Promise.resolve(expired ? partial : GOOD)),
      code: CODE,
      expire: () => {
        expired = true;
      },
    });

    await expect(run('expiredSession', broken)).rejects.toThrow('empty');
  });

  it.each(['My source', 'Fixture', '1fixture'])(
    'rejects the source name "%s", which the service would not take',
    async (name) => {
      const [found] = providerContract(name, {
        ...GOOD_SCENARIOS,
        found: gives(GOOD, { name }),
      });

      await expect(found!.run()).rejects.toThrow('source name');
    },
  );

  const rejected = (errorClass: string) => ({
    status: 'failed',
    errorClass,
    reason: 'auth',
    httpStatus: 403,
  });

  it('accepts a login rejected with 403 as our_fault', async () => {
    await expect(
      run('ourFault', gives(rejected('our_fault'))),
    ).resolves.toBeUndefined();
  });

  it('still holds 403 to its class otherwise', async () => {
    await expect(
      run('transient', gives(rejected('transient'))),
    ).rejects.toThrow('httpFailure');
  });

  it('rejects a code which is not a company code', async () => {
    const broken = () => ({ ...gives(GOOD)(), code: '123' });

    await expect(run('found', broken)).rejects.toThrow('code');
  });
});
