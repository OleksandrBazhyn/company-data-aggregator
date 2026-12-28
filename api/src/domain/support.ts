import { isIsoDay } from './status.js';
import type { License } from './types.js';

/** DI token: the names of the license modules which are about reporting. */
export const REPORTING_MODULES = Symbol('REPORTING_MODULES');

export const DEFAULT_REPORTING_MODULES: readonly string[] = ['reports'];

/**
 * What the licenses say of the reporting modules, to be compared between lookups:
 * the support partner changes only after they do (D-15). `undefined` when an
 * expiry cannot be read, as a change could then not be seen.
 */
export function reportingState(
  licenses: readonly License[],
  names: readonly string[],
): string | undefined {
  const normalize = (name: string) => name.trim().toLocaleLowerCase('uk');
  const wanted = new Set(names.map(normalize));
  const rows = licenses.flatMap(({ externalId, issuedAt, modules }) =>
    modules
      .filter(({ name }) => wanted.has(normalize(name)))
      .map(({ name, expiresAt }) => ({
        externalId,
        name: normalize(name),
        issuedAt,
        expiresAt,
      })),
  );
  if (!rows.every(({ expiresAt }) => isIsoDay(expiresAt))) return undefined;

  return JSON.stringify(
    rows
      .map((r) =>
        JSON.stringify([r.externalId, r.name, r.issuedAt, r.expiresAt]),
      )
      .toSorted(),
  );
}
