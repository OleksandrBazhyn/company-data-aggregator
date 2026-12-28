import { isIP } from 'node:net';
import * as z from 'zod';
import {
  DEFAULT_DEGRADED_PARTIALS,
  DEFAULT_RECOVERY_QUIET_SEC,
  DEFAULT_RECOVERY_SUCCESSES,
} from '../alerts/source-state.js';
import { isCompanyCode } from '../domain/code.js';
import { DEFAULT_ENRICHMENT_MAX_AGE_DAYS } from '../domain/enrich.js';
import { DEFAULT_REPORTING_MODULES } from '../domain/support.js';
import { MOCK_FAULTS, MOCK_SOURCES } from '../providers/mock.provider.js';
import { DEFAULT_PROBE_INTERVAL_MIN } from '../providers/probes.js';
import {
  DEFAULT_BREAKER_FAILURES,
  DEFAULT_BREAKER_PAUSE_SEC,
} from '../resilience/breaker-provider.js';
import { DEFAULT_REQUEST_DEADLINE_MS } from '../resilience/deadline-provider.js';

const DEFAULT_ALERT_REMINDER_MIN = 60;
/** Requests of one client in a window: far more than a person makes. */
const DEFAULT_RATE_LIMIT = 120;
const DEFAULT_RATE_LIMIT_WINDOW_SEC = 60;

/** An empty value in an env file means that the variable is not set. */
const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess((value) => value || undefined, schema.optional());

function holdsCredentials(value: string): boolean {
  const url = URL.parse(value);
  return !!(url?.username || url?.password);
}

const httpUrl = optional(
  z
    .url({ protocol: /^https?$/, error: 'must be an http or https URL' })
    // `fetch` refuses such an address.
    .refine((url) => !holdsCredentials(url), 'must not hold credentials'),
);

/** A comma-separated list, without the empty items. */
const list = (fallback: string) =>
  z
    .string()
    .default(fallback)
    .transform((value) =>
      value
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean),
    );

/** A range which Express knows by name. */
const NAMED_RANGES = ['loopback', 'linklocal', 'uniquelocal'];

/** An address or a subnet. A prefix of 0 would take in every client. */
function isAddressRange(value: string): boolean {
  const [address, prefix, ...rest] = value.split('/');
  const version = isIP(address);
  if (!version || rest.length) return false;
  // Express refuses some dotted tails which Node takes, such as `::1.2.3.4`.
  if (version === 6 && address.includes('.')) return false;
  if (prefix === undefined) return true;
  const bits = Number(prefix);
  return /^\d+$/.test(prefix) && bits > 0 && bits <= (version === 4 ? 32 : 128);
}

const HOPS = /^[1-9]$/;

const addresses = (value: string) =>
  value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

/** Whose `X-Forwarded-For` to believe, in the terms of Express `trust proxy`. */
const trustProxy = optional(
  z
    .string()
    .refine(
      (value) =>
        HOPS.test(value) ||
        (addresses(value).length > 0 &&
          addresses(value).every(
            (item) => NAMED_RANGES.includes(item) || isAddressRange(item),
          )),
      'must be a number of proxies (1-9) or their addresses, subnets, loopback, linklocal or uniquelocal',
    )
    .transform((value) =>
      HOPS.test(value) ? Number(value) : addresses(value),
    ),
);

/** As a browser sends it in `Origin`: anything else would never match. */
function isOrigin(value: string): boolean {
  const url = URL.parse(value);
  return (
    !!url &&
    /^https?:$/.test(url.protocol) &&
    url.origin === value &&
    !value.includes('*')
  );
}

const variables = z.object({
  // Defaults to production so a forgotten variable never enables dev behaviour.
  NODE_ENV: z.enum(['development', 'production', 'test']).default('production'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  // Required, no default: a missing DB must fail on startup, not silently point somewhere else.
  // The scheme check also rejects the `prisma+postgres://` URL that `prisma init` generates.
  DATABASE_URL: z
    .string()
    .regex(
      /^postgres(ql)?:\/\//,
      'must be a PostgreSQL connection string (postgresql://...)',
    ),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
  // Comma-separated names of the enabled data providers.
  PROVIDERS: list(MOCK_SOURCES.join(',')).pipe(
    z.array(z.string()).min(1, 'must name at least one provider'),
  ),
  // Modules with more sources, loaded at startup: paths or package names.
  PLUGINS: list(''),
  // Failures in a row that stop the calls to a source, and for how long (D-13).
  BREAKER_FAILURES: z.coerce
    .number()
    .int()
    .min(1)
    .default(DEFAULT_BREAKER_FAILURES),
  BREAKER_PAUSE_SEC: z.coerce
    .number()
    .int()
    .min(1)
    .default(DEFAULT_BREAKER_PAUSE_SEC),
  // A source is healthy again after successes in a row and a quiet time since its
  // last failure; incomplete answers in a row make it degraded (D-13).
  RECOVERY_SUCCESSES: z.coerce
    .number()
    .int()
    .min(1)
    .default(DEFAULT_RECOVERY_SUCCESSES),
  RECOVERY_QUIET_SEC: z.coerce
    .number()
    .int()
    .min(1)
    .default(DEFAULT_RECOVERY_QUIET_SEC),
  DEGRADED_PARTIALS: z.coerce
    .number()
    .int()
    .min(1)
    .default(DEFAULT_DEGRADED_PARTIALS),
  // The longest a request waits for the sources (D-12).
  REQUEST_DEADLINE_MS: z.coerce
    .number()
    .int()
    .min(1)
    .max(600_000)
    .default(DEFAULT_REQUEST_DEADLINE_MS),
  // How long the stored answer of an auxiliary source spares a call to it (D-15).
  ENRICHMENT_MAX_AGE_DAYS: z.coerce
    .number()
    .int()
    .min(1)
    .max(365)
    .default(DEFAULT_ENRICHMENT_MAX_AGE_DAYS),
  // Names of the license modules about reporting: the support partner is asked
  // again only after one of them changes (D-15).
  REPORTING_MODULES: z.preprocess(
    (value) => value || undefined,
    list(DEFAULT_REPORTING_MODULES.join(',')).pipe(
      z.array(z.string()).min(1, 'must name at least one module'),
    ),
  ),
  // Signs the access tokens; without it every protected request gets 401.
  JWT_SECRET: optional(z.string().min(32, 'must be at least 32 characters')),
  // Google sign-in: the OAuth client of the web app and the only domain whose
  // accounts may sign in (D-8). Both or neither.
  GOOGLE_CLIENT_ID: optional(z.string()),
  GOOGLE_ALLOWED_DOMAIN: optional(
    z
      .string()
      .toLowerCase()
      .regex(
        /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/,
        'must be a domain name such as example.com',
      ),
  ),
  // The bearer token of `/metrics`; without it nobody reads them.
  // A bearer token cannot hold whitespace, so such a one would never match.
  METRICS_TOKEN: optional(
    z
      .string()
      .min(16, 'must be at least 16 characters')
      .regex(/^\S+$/, 'must not hold whitespace'),
  ),
  // For a local demo on the mocks only.
  AUTH_DISABLED: optional(z.enum(['true', 'false'])).transform(
    (value) => value === 'true',
  ),
  // Sign-in without an account, for a public demo on the mocks (D-8).
  AUTH_DEMO_LOGIN: optional(z.enum(['true', 'false'])).transform(
    (value) => value === 'true',
  ),
  // Requests one client may make in a window; counted in memory, per instance.
  RATE_LIMIT: z.coerce.number().int().min(1).default(DEFAULT_RATE_LIMIT),
  RATE_LIMIT_WINDOW_SEC: z.coerce
    .number()
    .int()
    .min(1)
    .max(3600)
    .default(DEFAULT_RATE_LIMIT_WINDOW_SEC),
  // The proxies in front of the service; without it the header is not read.
  TRUST_PROXY: trustProxy,
  // The web origins whose pages may call the API; none without it.
  CORS_ORIGINS: list('').pipe(
    z.array(
      z
        .string()
        .refine(
          isOrigin,
          'must be an origin such as https://app.example.com, without a path or *',
        ),
    ),
  ),
  // Where alerts are posted (docs/alerts-contract.md); none are sent without it.
  ALERT_WEBHOOK_URL: httpUrl,
  // Signs the alerts, so that the receiver can tell they are from here.
  ALERT_WEBHOOK_SECRET: optional(
    z.string().min(16, 'must be at least 16 characters'),
  ),
  // How often the alert of a source which stays down is repeated (D-13).
  ALERT_REMINDER_MIN: z.coerce
    .number()
    .int()
    .min(1)
    .max(10_080)
    .default(DEFAULT_ALERT_REMINDER_MIN),
  // A company which every source has data about; no probes without it (D-5).
  PROBE_CODE: optional(
    z.string().refine(isCompanyCode, 'must be 8 or 10 digits'),
  ),
  // Each probe wakes the database (D-19).
  PROBE_INTERVAL_MIN: z.coerce
    .number()
    .int()
    .min(1)
    .max(10_080)
    .default(DEFAULT_PROBE_INTERVAL_MIN),
  // Called once a minute while all is well; an external monitor misses it (D-6).
  HEARTBEAT_URL: httpUrl,
  // Break a mock provider on purpose, to see how the service copes.
  MOCK_FAULT: z.enum(MOCK_FAULTS).default('none'),
  MOCK_REQUESTS_FAULT: z.enum(MOCK_FAULTS).default('none'),
  MOCK_FALLBACK_FAULT: z.enum(MOCK_FAULTS).default('none'),
  MOCK_PARTNER_FAULT: z.enum(MOCK_FAULTS).default('none'),
});

const envSchema = variables
  .refine((env) => !env.ALERT_WEBHOOK_URL || env.ALERT_WEBHOOK_SECRET, {
    path: ['ALERT_WEBHOOK_SECRET'],
    message: 'is required with ALERT_WEBHOOK_URL',
  })
  .refine((env) => !env.GOOGLE_CLIENT_ID || env.GOOGLE_ALLOWED_DOMAIN, {
    path: ['GOOGLE_ALLOWED_DOMAIN'],
    message: 'is required with GOOGLE_CLIENT_ID',
  })
  .refine((env) => !env.GOOGLE_ALLOWED_DOMAIN || env.GOOGLE_CLIENT_ID, {
    path: ['GOOGLE_CLIENT_ID'],
    message: 'is required with GOOGLE_ALLOWED_DOMAIN',
  })
  // Whoever scrapes the metrics must not be able to sign access tokens.
  .refine((env) => !env.METRICS_TOKEN || env.METRICS_TOKEN !== env.JWT_SECRET, {
    path: ['METRICS_TOKEN'],
    message: 'must differ from JWT_SECRET',
  })
  // Real sources are never open to whoever can reach the port.
  .refine(
    (env) =>
      !env.AUTH_DISABLED ||
      (env.NODE_ENV !== 'production' && env.PLUGINS.length === 0),
    {
      path: ['AUTH_DISABLED'],
      message: 'is not allowed in production or with PLUGINS',
    },
  )
  // Anybody gets into a demo, so it must have nothing real to show.
  .refine(
    (env) =>
      !env.AUTH_DEMO_LOGIN ||
      (!env.AUTH_DISABLED &&
        env.PLUGINS.length === 0 &&
        env.PROVIDERS.every((name) =>
          (MOCK_SOURCES as readonly string[]).includes(name),
        )),
    {
      path: ['AUTH_DEMO_LOGIN'],
      message:
        'needs the built-in mocks only: no PLUGINS, no AUTH_DISABLED, no other PROVIDERS',
    },
  );

export type Env = Readonly<z.infer<typeof envSchema>>;

/**
 * Validates raw environment variables and returns a frozen, typed object.
 * Unknown variables are dropped. The error lists variable names and reasons
 * only: input values are never included, so secrets cannot leak into logs.
 */
export function parseEnv(raw: Record<string, string | undefined>): Env {
  const result = envSchema.safeParse(raw);

  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid environment variables:\n${details}`);
  }

  return Object.freeze(result.data);
}
