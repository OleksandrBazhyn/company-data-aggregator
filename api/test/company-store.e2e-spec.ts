import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import 'dotenv/config';
import { PrismaCompanyStore } from '../src/companies/prisma-company-store.js';
import type { CompanyRecord } from '../src/companies/company-store.js';
import type { Env } from '../src/config/env.js';
import type { Certificate, License } from '../src/domain/types.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

// Not shared with the other suites: they run in parallel on one database.
const CODE = '86421357';
const OTHER_CODE = '86421359';
const SOURCE = 'e2e-store';

const certificate: Certificate = {
  serial: 'E2E-1',
  name: 'Тестовий Підписант',
  type: 'Підпис',
  storageType: 'Файл',
  crypt: 'SIGN',
  status: 'ACTIVE',
  startDate: '2026-01-10',
  endDate: '2027-01-10',
  email: 'signer@example.com',
  phone: '+380000000000',
};

const license: License = {
  externalId: 'E2E-L1',
  type: 'LOCAL',
  dealerName: 'Demo-partner',
  issuedAt: '2026-01-10',
  modules: [{ name: 'reports', expiresAt: '2027-01-10' }],
};

const full: CompanyRecord['data'] = {
  name: 'Демо-компанія',
  certificates: [certificate],
  licenses: [license],
  vat: {
    isPayer: true,
    vatNumber: '000000000000',
    registrationDate: '2020-01-01',
  },
};

describe('PrismaCompanyStore (e2e)', () => {
  const prisma = new PrismaService({
    get: () => process.env['DATABASE_URL'],
  } as unknown as ConfigService<Env, true>);
  const store = new PrismaCompanyStore(prisma);

  const save = (
    data: CompanyRecord['data'],
    fetchedAt = '2026-02-01T00:00:00.000Z',
  ) => store.save({ code: CODE, source: SOURCE, fetchedAt, data });
  const stored = () =>
    prisma.company.findUnique({
      where: { edrpou: CODE },
      include: {
        certificates: { orderBy: { serial: 'asc' } },
        licenses: { include: { modules: { orderBy: { name: 'asc' } } } },
        vatInfo: true,
      },
    });
  const clean = () =>
    prisma.company.deleteMany({
      where: { edrpou: { in: [CODE, OTHER_CODE] } },
    });
  const day = (value: string) => new Date(value);

  beforeEach(clean);
  afterAll(async () => {
    await clean();
    await prisma.$disconnect();
  });

  it('stores a company with everything a source said', async () => {
    await save(full);

    expect(await stored()).toMatchObject({
      name: 'Демо-компанія',
      certificates: [
        {
          ...certificate,
          source: SOURCE,
          startDate: day('2026-01-10'),
          endDate: day('2027-01-10'),
        },
      ],
      licenses: [
        {
          source: SOURCE,
          externalId: 'E2E-L1',
          type: 'LOCAL',
          dealerName: 'Demo-partner',
          issuedAt: day('2026-01-10'),
          modules: [{ name: 'reports', expiresAt: day('2027-01-10') }],
        },
      ],
      vatInfo: [
        {
          source: SOURCE,
          isPayer: true,
          vatNumber: '000000000000',
          registrationDate: day('2020-01-01'),
          checkedAt: day('2026-02-01T00:00:00.000Z'),
        },
      ],
    });
  });

  it('keeps what an answer with missing or empty fields does not say', async () => {
    await save(full);
    const before = await stored();

    await save({
      name: ' ',
      certificates: [
        {
          serial: 'E2E-1',
          name: '',
          type: '',
          storageType: '',
          crypt: 'UNKNOWN',
          status: 'UNKNOWN',
          endDate: null,
          email: '',
        },
      ],
      licenses: [
        {
          externalId: 'E2E-L1',
          type: 'OTHER',
          dealerName: '',
          issuedAt: '2026-02-30',
          modules: [{ name: 'reports', expiresAt: 'soon' }],
        },
      ],
      vat: { isPayer: true },
    });
    await save({ certificates: [], licenses: [] });
    await save({});

    const after = await stored();
    expect(after).toEqual({
      ...before,
      updatedAt: after?.updatedAt,
      licenses: [
        { ...before?.licenses[0], updatedAt: after?.licenses[0]?.updatedAt },
      ],
    });
  });

  it('adds and updates certificates and licences, and deletes none', async () => {
    await save(full);

    await save({
      certificates: [{ ...certificate, serial: 'E2E-2' }],
      licenses: [
        {
          externalId: 'E2E-L1',
          type: 'NETWORK',
          // A shortened term is news, not a missing field.
          modules: [
            { name: 'reports', expiresAt: '2026-06-01' },
            { name: 'payroll', expiresAt: '2026-07-01' },
          ],
        },
      ],
    });
    await save({ certificates: [{ ...certificate, status: 'REVOKED' }] });

    expect(await stored()).toMatchObject({
      certificates: [
        { serial: 'E2E-1', status: 'REVOKED' },
        { serial: 'E2E-2', status: 'ACTIVE' },
      ],
      licenses: [
        {
          type: 'NETWORK',
          dealerName: 'Demo-partner',
          modules: [
            { name: 'payroll', expiresAt: day('2026-07-01') },
            { name: 'reports', expiresAt: day('2026-06-01') },
          ],
        },
      ],
    });
  });

  it('clears the number of a company that is no longer a VAT payer', async () => {
    await save(full);

    await save({ vat: { isPayer: false, vatNumber: '000000000000' } });

    expect((await stored())?.vatInfo).toMatchObject([
      { isPayer: false, vatNumber: null, registrationDate: null },
    ]);
  });

  // PostgreSQL has no year zero and would refuse the whole statement.
  it('leaves out a date of the year zero and stores the rest', async () => {
    const zero = '0000-01-01';

    await save({
      certificates: [{ ...certificate, startDate: zero, endDate: zero }],
      licenses: [
        {
          ...license,
          issuedAt: zero,
          modules: [{ name: 'reports', expiresAt: zero }],
        },
      ],
      vat: { isPayer: true, registrationDate: zero },
    });

    expect(await stored()).toMatchObject({
      certificates: [{ serial: 'E2E-1', startDate: null, endDate: null }],
      licenses: [{ issuedAt: null, modules: [] }],
      vatInfo: [{ isPayer: true, registrationDate: null }],
    });
  });

  it('keeps a certificate of another company and says how many', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockReturnValue();
    await save({ certificates: [certificate] });

    await store.save({
      code: OTHER_CODE,
      source: SOURCE,
      fetchedAt: '2026-02-01T00:00:00.000Z',
      data: {
        certificates: [
          { ...certificate, status: 'REVOKED' },
          { ...certificate, serial: 'E2E-2' },
        ],
      },
    });

    expect((await stored())?.certificates).toMatchObject([
      { serial: 'E2E-1', status: 'ACTIVE' },
    ]);
    expect(warn.mock.calls).toEqual([
      [`Certificates of "${SOURCE}" stored under another company: 1`],
    ]);
  });

  it('does not let an older VAT check replace a newer one', async () => {
    await save({ vat: { isPayer: true } }, '2026-03-01T00:00:00.000Z');

    await save({ vat: { isPayer: false } }, '2026-02-01T00:00:00.000Z');

    expect((await stored())?.vatInfo).toMatchObject([{ isPayer: true }]);
  });

  it('creates no company for an answer with nothing in it', async () => {
    await save({ certificates: [], licenses: [] });

    expect(await stored()).toBeNull();
  });

  it('neither fails nor duplicates when writes of one company race', async () => {
    await Promise.all(Array.from({ length: 8 }, () => save(full)));

    const company = await stored();
    expect(company?.certificates).toHaveLength(1);
    expect(company?.licenses).toHaveLength(1);
    expect(company?.licenses[0]?.modules).toHaveLength(1);
    expect(company?.vatInfo).toHaveLength(1);
  });
});
