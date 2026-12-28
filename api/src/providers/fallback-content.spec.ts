import { FallbackContent } from './fallback-content.js';
import type {
  CompanyDataProvider,
  DataCategory,
  ProviderResponse,
  ProviderResult,
} from './provider.interface.js';

const CODE = '12345678';
const PROBE = '87654321';
const fetchedAt = '2026-01-01T00:00:00.000Z';

const layer = (
  response: ProviderResponse,
  categories: readonly DataCategory[] = ['certificates'],
) =>
  new FallbackContent(
    {
      name: 'spare',
      categories,
      ttl: { freshSec: 1, staleSec: 0 },
      role: 'fallback',
      standsInFor: 'main',
      fetch: () => Promise.resolve(response),
    } satisfies CompanyDataProvider,
    PROBE,
  );

const found = (data: ProviderResult): ProviderResponse => ({
  status: 'found',
  fetchedAt,
  data,
});

const certificate = (status: unknown) =>
  ({
    serial: '1',
    name: 'Holder',
    type: 'Key',
    crypt: 'UNKNOWN',
    endDate: null,
    status,
  }) as NonNullable<ProviderResult['certificates']>[number];

const requests = [{ person: 'Holder', submittedAt: '2026-01-01' }];

describe('FallbackContent', () => {
  it.each<[string, ProviderResponse]>([
    ['not_found', { status: 'not_found', fetchedAt }],
    ['an empty list', found({ certificates: [] })],
    [
      'only requests',
      found({ certificates: [], certificateRequests: requests }),
    ],
    ['only an undeclared name', found({ name: 'Company' })],
  ])('proves nothing with %s', async (_, response) => {
    await expect(layer(response).fetch(CODE)).resolves.toEqual({
      status: 'unknown',
      fetchedAt,
    });
    await expect(layer(response).fetch(PROBE)).resolves.toMatchObject({
      errorClass: 'bad_content',
    });
  });

  it('keeps only the declared categories', async () => {
    const data = {
      name: 'Company',
      licenses: [],
      certificates: [certificate('UNKNOWN')],
      certificateRequests: requests,
      vat: { isPayer: true },
    };

    await expect(layer(found(data)).fetch(CODE)).resolves.toEqual(
      found({ certificates: data.certificates }),
    );
    await expect(
      layer(found(data), ['certificates', 'certificateRequests']).fetch(CODE),
    ).resolves.toEqual(
      found({
        certificates: data.certificates,
        certificateRequests: requests,
      }),
    );
  });

  it.each([
    ['REVOKED', 'REVOKED'],
    ['BLOCKED', 'BLOCKED'],
    ['ACTIVE', 'UNKNOWN'],
    ['active', 'UNKNOWN'],
    ['revoked', 'UNKNOWN'],
    ['VALID', 'UNKNOWN'],
    [undefined, 'UNKNOWN'],
  ])('passes the status %s on as %s', async (given, passed) => {
    const answer = layer(found({ certificates: [certificate(given)] }));

    await expect(answer.fetch(CODE)).resolves.toEqual(
      found({ certificates: [certificate(passed)] }),
    );
  });

  it('passes a failure on as it is', async () => {
    const failure: ProviderResponse = {
      status: 'failed',
      errorClass: 'transient',
      reason: 'network',
    };

    await expect(layer(failure).fetch(PROBE)).resolves.toEqual(failure);
  });
});

describe('FallbackContent around a source of the support partner', () => {
  const partner = (response: ProviderResponse) =>
    layer(response, ['supportPartner']).fetch(CODE);

  it.each<[string, ProviderResponse]>([
    ['not_found', { status: 'not_found', fetchedAt }],
    ['no partner', found({})],
    ['a blank name', found({ supportPartner: '  ' })],
    [
      'a name which is no text',
      found({ supportPartner: 7 as unknown as string }),
    ],
  ])('proves nothing with %s', async (_, response) => {
    await expect(partner(response)).resolves.toEqual({
      status: 'unknown',
      fetchedAt,
    });
  });

  it('passes a name on', async () => {
    const response = found({ supportPartner: 'Demo-support' });

    await expect(partner(response)).resolves.toEqual(response);
  });
});
