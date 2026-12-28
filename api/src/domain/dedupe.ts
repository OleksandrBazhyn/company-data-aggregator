import type { LicenseModule } from './types.js';

/**
 * Keeps one entry per module name, the one that expires last,
 * ordered by expiry date, latest first.
 */
export function dedupeLicenses<T extends LicenseModule>(
  modules: readonly T[],
): T[] {
  const latest = new Map<string, T>();

  for (const entry of modules) {
    const current = latest.get(entry.name);
    if (!current || latestFirst(entry, current) < 0) {
      latest.set(entry.name, entry);
    }
  }

  return [...latest.values()].sort(latestFirst);
}

/** `added` without the serials which `known` or an earlier one of them has. */
export function newCertificates<T extends { serial: string }>(
  added: readonly T[],
  known: readonly { serial: string }[],
): T[] {
  const seen = new Set(known.map((c) => c.serial));
  return added.filter(({ serial }) => {
    if (seen.has(serial)) return false;
    seen.add(serial);
    return true;
  });
}

/** `YYYY-MM-DD` strings sort the same way as the dates they stand for. */
function latestFirst(a: LicenseModule, b: LicenseModule): number {
  return b.expiresAt.localeCompare(a.expiresAt);
}
