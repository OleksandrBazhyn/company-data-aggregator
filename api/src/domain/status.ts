import type {
  CertificateStatus,
  CertificateValidity,
  ExpiryStatus,
} from './types.js';

const EXPIRING_WINDOW_DAYS = 60;
const MS_PER_DAY = 1000 * 60 * 60 * 24;

export function expiryStatus(expiresAt: string, now: Date): ExpiryStatus {
  const expiryDay = parseIsoDay(expiresAt);
  // Fail closed: NaN would fail both comparisons below and report `active`.
  if (Number.isNaN(now.getTime())) {
    throw new Error('Invalid date: `now` is not a valid Date');
  }
  // Calendar days only: the time of `now` must not expire a date on its last day.
  const today = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  const daysLeft = (expiryDay - today) / MS_PER_DAY;

  if (daysLeft < 0) {
    return 'expired';
  }

  return daysLeft <= EXPIRING_WINDOW_DAYS ? 'expiring' : 'active';
}

export function certificateStatus(
  { status, endDate }: CertificateValidity,
  now: Date,
): CertificateStatus {
  // The provider's verdict wins: a revoked certificate is dead whatever its date.
  if (status === 'REVOKED') return 'revoked';
  if (status === 'BLOCKED') return 'blocked';

  if (endDate === null) return 'unknown';

  const byDate = expiryStatus(endDate, now);
  // Fail closed: without a verdict it may have been revoked, so the date can
  // prove that the certificate is dead, but not that it is valid.
  if (status === 'UNKNOWN' && byDate !== 'expired') return 'unknown';

  return byDate;
}

export function isIsoDay(value: string): boolean {
  try {
    parseIsoDay(value);
    return true;
  } catch {
    return false;
  }
}

/** Returns UTC midnight of a `YYYY-MM-DD` string, in milliseconds. */
function parseIsoDay(value: string): number {
  const time = /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(value) : NaN;

  // The round trip rejects days such as 2026-02-30, which JS rolls over to March.
  if (
    Number.isNaN(time) ||
    new Date(time).toISOString().slice(0, 10) !== value
  ) {
    throw new Error(`Invalid date: "${value}", expected YYYY-MM-DD`);
  }

  return time;
}
