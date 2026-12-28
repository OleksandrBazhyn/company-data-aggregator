// A source of licenses without a cache. A test changes its reporting module
// through a global: the environment a plugin gets is a copy.
export default {
  sources: {
    'fixture-licenses': () => ({
      name: 'fixture-licenses',
      categories: ['licenses'],
      ttl: { freshSec: 0, staleSec: 0 },
      role: 'primary',
      fetch: () =>
        Promise.resolve({
          status: 'found',
          fetchedAt: new Date().toISOString(),
          data: {
            licenses: [
              {
                externalId: 'L-1',
                type: 'LOCAL',
                modules: [
                  {
                    name: 'reports',
                    expiresAt: globalThis.fixtureReportsUntil ?? '2030-01-01',
                  },
                ],
              },
            ],
          },
        }),
    }),
  },
};
