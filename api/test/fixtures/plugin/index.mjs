// A plugin as a private package would ship it: plain ESM outside of `src`, with
// an invented source and invented data.

class FixtureRegistryProvider {
  name = 'fixture-registry';
  categories = ['name', 'licenses'];
  ttl = { freshSec: 60, staleSec: 3600 };
  role = 'primary';

  constructor(companyName) {
    this.companyName = companyName;
  }

  fetch() {
    return Promise.resolve({
      status: 'found',
      fetchedAt: new Date().toISOString(),
      data: {
        name: this.companyName,
        licenses: [{ externalId: 'F-1', type: 'OTHER', modules: [] }],
      },
    });
  }
}

export default {
  sources: {
    'fixture-registry': ({ env }) =>
      new FixtureRegistryProvider(
        env.FIXTURE_COMPANY_NAME ?? 'Fixture-company',
      ),
  },
};
