import { certificateStatus, expiryStatus } from './status.js';

const utc = (iso: string) => new Date(iso);

describe('expiryStatus', () => {
  it.each([
    // now, expiresAt, expected
    ['2026-11-27', '2026-11-26', 'expired'],
    ['2026-11-27', '2026-11-27', 'expiring'], // the last day still counts
    ['2026-11-27', '2027-01-26', 'expiring'], // exactly 60 days, inclusive
    ['2026-11-27', '2027-01-27', 'active'],
    // the window crosses the end of February
    ['2026-12-31', '2027-03-01', 'expiring'],
    ['2026-12-31', '2027-03-02', 'active'],
    // leap year
    ['2027-12-31', '2028-02-29', 'expiring'],
    ['2027-12-31', '2028-03-01', 'active'],
  ])('on %s a date of %s is %s', (now, expiresAt, expected) => {
    expect(expiryStatus(expiresAt, utc(`${now}T12:00:00Z`))).toBe(expected);
  });

  it.each(['00:00:00.000', '23:59:59.999'])(
    'compares calendar days in UTC, ignoring the time %s',
    (time) => {
      const now = utc(`2026-11-27T${time}Z`);

      expect(expiryStatus('2026-11-26', now)).toBe('expired');
      expect(expiryStatus('2026-11-27', now)).toBe('expiring');
      expect(expiryStatus('2027-01-26', now)).toBe('expiring');
      expect(expiryStatus('2027-01-27', now)).toBe('active');
    },
  );

  it('does not mutate the passed date', () => {
    const now = utc('2026-11-27T12:00:00Z');

    expiryStatus('2027-01-01', now);

    expect(now.toISOString()).toBe('2026-11-27T12:00:00.000Z');
  });

  it.each([
    '',
    '27.11.2026',
    '2026-11-27T10:00:00Z',
    '2026-13-01',
    '2026-02-30', // right format, but no such day
  ])('throws on invalid date %p', (value) => {
    expect(() => expiryStatus(value, utc('2026-11-27T12:00:00Z'))).toThrow(
      /invalid date/i,
    );
  });

  // NaN fails every comparison, so without a guard the answer would be `active`.
  it('throws when `now` is an invalid Date', () => {
    expect(() => expiryStatus('2000-01-01', utc('x'))).toThrow(/invalid date/i);
  });
});

describe('certificateStatus', () => {
  const now = utc('2026-11-27T12:00:00Z');

  it.each([
    // status, endDate, expected
    ['ACTIVE', '2026-11-26', 'expired'],
    ['ACTIVE', '2027-01-26', 'expiring'],
    ['ACTIVE', '2027-01-27', 'active'],
    // the provider's verdict wins over the date
    ['REVOKED', '2030-01-01', 'revoked'],
    ['REVOKED', '2020-01-01', 'revoked'],
    ['REVOKED', null, 'revoked'],
    ['BLOCKED', '2030-01-01', 'blocked'],
    ['BLOCKED', '2020-01-01', 'blocked'],
    ['BLOCKED', null, 'blocked'],
    // no verdict: the date can prove that it is dead, but not that it is valid
    ['UNKNOWN', '2026-11-26', 'expired'],
    ['UNKNOWN', '2026-11-27', 'unknown'], // the last day is not over yet
    ['UNKNOWN', '2027-01-26', 'unknown'],
    ['UNKNOWN', '2030-01-01', 'unknown'],
    // no date: nothing to compute from
    ['ACTIVE', null, 'unknown'],
    ['UNKNOWN', null, 'unknown'],
  ] as const)('%s with end date %s is %s', (status, endDate, expected) => {
    expect(certificateStatus({ status, endDate }, now)).toBe(expected);
  });
});
