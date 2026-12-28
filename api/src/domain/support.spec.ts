import { reportingState } from './support.js';
import type { License, LicenseModule } from './types.js';

const module = (name: string, expiresAt = '2027-01-01'): LicenseModule => ({
  name,
  expiresAt,
});
const license = (
  externalId: string,
  modules: LicenseModule[],
  issuedAt?: string,
): License => ({ externalId, type: 'LOCAL', issuedAt, modules });

const state = (...licenses: License[]) => reportingState(licenses, ['reports']);

describe('reportingState', () => {
  const before = state(license('1', [module('reports')], '2026-01-01'));

  it.each<[string, License[]]>([
    [
      'a later expiry',
      [license('1', [module('reports', '2028-01-01')], '2026-01-01')],
    ],
    ['another issue date', [license('1', [module('reports')], '2026-02-01')]],
    [
      'one more license with the module',
      [
        license('1', [module('reports')], '2026-01-01'),
        license('2', [module('reports')], '2026-02-01'),
      ],
    ],
    ['the module gone', [license('1', [], '2026-01-01')]],
  ])('changes with %s', (_, licenses) => {
    expect(state(...licenses)).not.toBe(before);
  });

  it('does not change with other modules, the order or the spelling', () => {
    const both = state(
      license('1', [module('reports')]),
      license('2', [module('reports')]),
    );

    expect(
      state(
        license('2', [module('payroll'), module(' Reports ')]),
        license('1', [module('reports')]),
        license('3', [module('payroll', '2030-01-01')]),
      ),
    ).toBe(both);
  });

  it('tells the reporting modules apart', () => {
    const of = (name: string) =>
      reportingState([license('1', [module(name)])], ['reports', 'audit']);

    expect(of('reports')).not.toBe(of('audit'));
  });

  it('takes the names it is given', () => {
    const of = (expiresAt: string) =>
      reportingState(
        [license('1', [module('Звітність', expiresAt)])],
        ['ЗВІТНІСТЬ'],
      );

    expect(of('2027-01-01')).not.toBe(of('2028-01-01'));
  });

  it.each(['', '01.01.2027'])(
    'cannot tell with the expiry "%s" of a reporting module',
    (expiresAt) => {
      expect(
        state(license('1', [module('reports', expiresAt)])),
      ).toBeUndefined();
    },
  );

  it('does not mind such a date of another module', () => {
    expect(state(license('1', [module('payroll', '')]))).toBe(state());
  });
});
