import assert from 'node:assert/strict';
import * as z from 'zod';
import { isCompanyCode } from '../domain/code.js';
import { isIsoDay } from '../domain/status.js';
import { httpFailure } from './http-failure.js';
import { checkProvider, SOURCE_NAME } from './plugins.js';
import {
  type CompanyDataProvider,
  DEFAULT_PROVIDER_TIMEOUT_MS,
  type FetchOptions,
  type ProviderErrorClass,
  type ProviderResponse,
} from './provider.interface.js';

/** A provider set up so that its source behaves as a scenario says. */
export interface ContractCase {
  provider: CompanyDataProvider;
  /** A company code of the fixtures of the adapter. */
  code: string;
}

export type ContractScenario<T extends ContractCase = ContractCase> = () =>
  T | Promise<T>;

/**
 * Each scenario gives a new provider on every call. A string says why the
 * adapter does not reproduce the scenario.
 */
export interface ContractScenarios {
  /** The source has data about the company. */
  found: ContractScenario;
  /** The source proves that there is no such company. */
  notFound: ContractScenario | string;
  /** Timeout, network error, 408, 429 or 5xx. */
  transient: ContractScenario | string;
  /** Access denied. */
  blocked: ContractScenario | string;
  /** An answer without the expected data: a login page, changed markup. */
  badContent: ContractScenario | string;
  /** Our key, login or input is rejected. */
  ourFault: ContractScenario | string;
  /** A successful status with nothing in the answer. */
  emptyAnswer: ContractScenario | string;
  /**
   * The source answers, then drops the session when `expire` is called, and
   * accepts a new login.
   */
  expiredSession:
    ContractScenario<ContractCase & { expire: () => void }> | string;
  /**
   * The source accepts the login, if it has one, and then never answers the
   * request for data. Only the answer to an abort is checked, not that the
   * work behind it has stopped.
   */
  noAnswer: ContractScenario | string;
}

export interface ContractTest {
  scenario: keyof ContractScenarios;
  title: string;
  /** Rejects if the provider breaks the contract. */
  run: () => Promise<void>;
}

export interface ContractOptions {
  /** How soon a provider must answer once its call is aborted. */
  abortGraceMs?: number;
}

const DEFAULT_ABORT_GRACE_MS = 1000;

/** Enough for a fixture to get from the call to its request for data. */
const ABORT_AFTER_MS = 20;

const text = z.string();
const key = text.refine((value) => value.trim() !== '', 'must not be empty');
const day = text.refine(isIsoDay, 'must be a YYYY-MM-DD day');
// The core orders answers by comparing these strings.
const time = text.refine((value) => {
  const ms = Date.parse(value);
  return !Number.isNaN(ms) && new Date(ms).toISOString() === value;
}, 'must be as toISOString gives it');

// Strict: the consumer gets the fields of a source as they are.
const certificate = z.strictObject({
  serial: key,
  name: text,
  type: text,
  storageType: text.optional(),
  crypt: z.enum(['SIGN', 'ENCRYPT', 'UNKNOWN']),
  status: z.enum(['ACTIVE', 'BLOCKED', 'REVOKED', 'UNKNOWN']),
  startDate: day.optional(),
  endDate: day.nullable(),
  ipn: text.optional(),
  adminReg: text.optional(),
  email: text.optional(),
  phone: text.optional(),
  address: text.optional(),
  city: text.optional(),
});

const license = z.strictObject({
  externalId: key,
  type: z.enum(['LOCAL', 'NETWORK', 'OTHER']),
  dealerName: text.optional(),
  issuedAt: day.optional(),
  modules: z.array(z.strictObject({ name: key, expiresAt: day })),
});

const certificateRequest = z.strictObject({
  person: key,
  submittedAt: day,
  submittedTime: text.regex(/^\d{1,2}:\d{2}(:\d{2})?$/).optional(),
  keyType: text.optional(),
  adminReg: text.optional(),
  ipn: text.optional(),
  email: text.optional(),
  phone: text.optional(),
  address: text.optional(),
  city: text.optional(),
});

const data = z.strictObject({
  name: text.optional(),
  licenses: z.array(license).optional(),
  certificates: z.array(certificate).optional(),
  certificateRequests: z.array(certificateRequest).optional(),
  vat: z
    .strictObject({
      isPayer: z.boolean(),
      vatNumber: text.optional(),
      registrationDate: day.optional(),
    })
    .optional(),
});

// Without `cached` and `stale`: those are marks of the core.
const responseSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('found'),
    data,
    fetchedAt: time,
    unavailable: z.array(data.keyof()).optional(),
  }),
  z.strictObject({ status: z.literal('not_found'), fetchedAt: time }),
  z.strictObject({ status: z.literal('unknown'), fetchedAt: time }),
  z.strictObject({
    status: z.literal('failed'),
    errorClass: z.enum(['transient', 'blocked', 'bad_content', 'our_fault']),
    reason: z.enum(['timeout', 'network', 'http', 'parse', 'auth']),
    httpStatus: z.number().int().min(100).max(599).optional(),
  }),
]);

/**
 * The tests every source has to pass, for any test runner:
 *
 * `for (const { title, run } of providerContract(name, scenarios)) it(title, run);`
 *
 * `name` is the one PROVIDERS enables the source with.
 */
export function providerContract(
  name: string,
  scenarios: ContractScenarios,
  { abortGraceMs = DEFAULT_ABORT_GRACE_MS }: ContractOptions = {},
): ContractTest[] {
  async function build<T extends ContractCase>(
    scenario: ContractScenario<T>,
  ): Promise<T> {
    const made = await scenario();
    assert.match(name, SOURCE_NAME, 'the service takes no such source name');
    checkProvider(name, made.provider);
    assert.notEqual(
      made.provider.role,
      'fallback',
      'the role "fallback" is not supported yet',
    );
    assert.ok(
      isCompanyCode(made.code),
      'the code of a scenario must be a company code',
    );
    return made;
  }

  async function answer(scenario: ContractScenario) {
    return ask(await build(scenario));
  }

  async function failsAs(
    scenario: ContractScenario,
    errorClass: ProviderErrorClass,
  ) {
    expectFailure(await answer(scenario), errorClass);
  }

  const tests: {
    [K in keyof ContractScenarios]: [
      string,
      (scenario: Exclude<ContractScenarios[K], string>) => Promise<void>,
    ];
  } = {
    found: [
      'gives data of its categories',
      async (scenario) => expectData(await answer(scenario)),
    ],
    notFound: [
      'says that there is no such company',
      async (scenario) => expectStatus(await answer(scenario), 'not_found'),
    ],
    transient: [
      'fails as transient',
      (scenario) => failsAs(scenario, 'transient'),
    ],
    blocked: ['fails as blocked', (scenario) => failsAs(scenario, 'blocked')],
    badContent: [
      'fails as bad_content',
      (scenario) => failsAs(scenario, 'bad_content'),
    ],
    ourFault: [
      'fails as our_fault',
      (scenario) => failsAs(scenario, 'our_fault'),
    ],
    emptyAnswer: [
      'takes an empty success for bad_content',
      (scenario) => failsAs(scenario, 'bad_content'),
    ],
    expiredSession: [
      'signs in again when the session expires',
      async (scenario) => {
        const made = await build(scenario);
        expectData(await ask(made));
        made.expire();
        expectData(await ask(made));
      },
    ],
    noAnswer: [
      'answers an abort with a transient failure',
      async (scenario) => {
        const early = await build(scenario);
        expectFailure(
          await ask(early, { signal: AbortSignal.abort() }, abortGraceMs),
          'transient',
        );

        const later = await build(scenario);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), ABORT_AFTER_MS);
        try {
          const { signal } = controller;
          const limitMs = ABORT_AFTER_MS + abortGraceMs;
          expectFailure(await ask(later, { signal }, limitMs), 'transient');
        } finally {
          clearTimeout(timer);
        }
      },
    ],
  };

  return (Object.keys(tests) as (keyof ContractScenarios)[]).map((scenario) => {
    const given = scenarios[scenario];
    const [title, test] = tests[scenario] as [
      string,
      (scenario: ContractScenario) => Promise<void>,
    ];
    if (typeof given === 'string') {
      return {
        scenario,
        title: `${scenario}: not reproduced (${given})`,
        run: () => Promise.resolve(),
      };
    }
    return {
      scenario,
      title: `${scenario}: ${title}`,
      run: async () => {
        assert.ok(
          given,
          `scenario "${scenario}" is neither given nor explained`,
        );
        await test(given as ContractScenario);
      },
    };
  });
}

/** One call, checked for the time it takes and the shape of its answer. */
async function ask(
  { provider, code }: ContractCase,
  options?: FetchOptions,
  limitMs = provider.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS,
): Promise<ProviderResponse> {
  const call = (async () => {
    try {
      return await provider.fetch(code, options);
    } catch (error) {
      throw new Error('fetch rejected: a failure must be returned', {
        cause: error,
      });
    }
  })();
  const response = await within(limitMs, call);

  check(response, provider);
  // What is left of it in the cache and in a snapshot.
  check(JSON.parse(JSON.stringify(response)) as ProviderResponse, provider);
  return response;
}

function check(
  response: ProviderResponse,
  { categories }: CompanyDataProvider,
): void {
  const result = responseSchema.safeParse(response);
  if (!result.success) {
    // Paths only: the values come from the fixtures of the adapter.
    const issues = result.error.issues.map(
      (issue) => `${issue.path.join('.') || 'response'}: ${issue.message}`,
    );
    assert.fail(`The answer has a wrong shape. ${issues.join('; ')}`);
  }

  if (response.status === 'failed') {
    const { httpStatus, errorClass, reason } = response;
    // A login rejected with 401 or 403 is our fault (see `SessionManager`).
    const rejectedLogin =
      reason === 'auth' &&
      errorClass === 'our_fault' &&
      (httpStatus === 401 || httpStatus === 403);
    if (httpStatus !== undefined && httpStatus >= 400 && !rejectedLogin) {
      assert.equal(
        errorClass,
        httpFailure(httpStatus).errorClass,
        `HTTP ${httpStatus} has another class, see httpFailure`,
      );
    }
    return;
  }
  if (response.status !== 'found') return;

  const given = Object.entries(response.data)
    .filter(([, value]) => value !== undefined)
    .map(([category]) => category);
  for (const [list, field] of [
    [given, 'data'],
    [response.unavailable ?? [], 'unavailable'],
  ] as const) {
    for (const category of list) {
      assert.ok(
        (categories as readonly string[]).includes(category),
        `${field} has "${category}", which is not in categories`,
      );
    }
  }
}

function expectStatus<S extends ProviderResponse['status']>(
  response: ProviderResponse,
  status: S,
): asserts response is Extract<ProviderResponse, { status: S }> {
  assert.equal(response.status, status, `status must be "${status}"`);
}

function expectData(response: ProviderResponse): void {
  expectStatus(response, 'found');
  // An unavailable category does not make up for the lack of any data.
  assert.ok(
    Object.values(response.data).some(
      (value) => value && (!Array.isArray(value) || value.length > 0),
    ),
    'found must not be empty',
  );
}

function expectFailure(
  response: ProviderResponse,
  errorClass: ProviderErrorClass,
): void {
  expectStatus(response, 'failed');
  assert.equal(
    response.errorClass,
    errorClass,
    `errorClass must be "${errorClass}"`,
  );
}

async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`fetch did not answer within ${ms} ms`)),
      ms,
    );
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
