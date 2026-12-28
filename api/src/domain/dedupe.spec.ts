import { dedupeLicenses, newCertificates } from './dedupe.js';

const item = (name: string, expiresAt: string) => ({ name, expiresAt });

describe('dedupeLicenses', () => {
  it('returns an empty array for no modules', () => {
    expect(dedupeLicenses([])).toEqual([]);
  });

  it.each([
    ['older first', ['2026-01-01', '2027-01-01']],
    ['newer first', ['2027-01-01', '2026-01-01']],
  ])('keeps the latest date of a module (%s)', (_title, dates) => {
    const result = dedupeLicenses(dates.map((date) => item('reports', date)));

    expect(result).toEqual([item('reports', '2027-01-01')]);
  });

  it('keeps different modules, latest date first', () => {
    const result = dedupeLicenses([
      item('a', '2026-05-01'),
      item('b', '2027-05-01'),
      item('c', '2026-12-31'),
    ]);

    expect(result.map((m) => m.name)).toEqual(['b', 'c', 'a']);
  });

  it('keeps the other fields of the chosen entry', () => {
    const result = dedupeLicenses([
      { ...item('a', '2026-01-01'), licenseId: 'old' },
      { ...item('a', '2027-01-01'), licenseId: 'new' },
    ]);

    expect(result[0]?.licenseId).toBe('new');
  });

  it('does not mutate the input', () => {
    const input = [item('a', '2026-01-01'), item('b', '2027-01-01')];
    const copy = structuredClone(input);

    dedupeLicenses(input);

    expect(input).toEqual(copy);
  });
});

describe('newCertificates', () => {
  const item = (serial: string, name = serial) => ({ serial, name });

  it('leaves out known serials and repeats of its own', () => {
    const added = [item('1', 'spare'), item('2'), item('2', 'again')];

    expect(newCertificates(added, [item('1')])).toEqual([item('2')]);
  });
});
