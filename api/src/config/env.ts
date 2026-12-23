import * as z from 'zod';
import {
  DEFAULT_DEGRADED_PARTIALS,
  DEFAULT_RECOVERY_QUIET_SEC,
  DEFAULT_RECOVERY_SUCCESSES,
} from '../alerts/source-state.js';
import { MOCK_FAULTS } from '../providers/mock.provider.js';
import {
  DEFAULT_BREAKER_FAILURES,
  DEFAULT_BREAKER_PAUSE_SEC,
} from '../resilience/breaker-provider.js';
import { DEFAULT_REQUEST_DEADLINE_MS } from '../resilience/deadline-provider.js';

const envSchema = z.object({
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
  PROVIDERS: z
    .string()
    .default('mock')
    .transform((value) =>
      value
        .split(',')
        .map((name) => name.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.string()).min(1, 'must name at least one provider')),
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
  // Breaks the mock provider on purpose, to see how the service copes.
  MOCK_FAULT: z.enum(MOCK_FAULTS).default('none'),
});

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
