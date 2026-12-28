// A fallback of a plugin, for the checks of its target at startup.
export default {
  sources: {
    'fixture-fallback': ({ env }) => ({
      name: 'fixture-fallback',
      categories: ['certificates'],
      ttl: { freshSec: 60, staleSec: 0 },
      role: 'fallback',
      standsInFor: env.FIXTURE_STANDS_IN_FOR ?? 'mock',
      fetch: () =>
        Promise.resolve({
          status: 'unknown',
          fetchedAt: new Date().toISOString(),
        }),
    }),
  },
};
