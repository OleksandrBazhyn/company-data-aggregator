import { Logger } from '@nestjs/common';
import { dedupeLicenses } from '../domain/dedupe.js';
import { isIsoDay } from '../domain/status.js';
import type { Certificate, License, VatInfo } from '../domain/types.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { CompanyRecord, CompanyStore } from './company-store.js';

/**
 * Every statement commits alone and may be repeated: rows are inserted with
 * `ON CONFLICT DO NOTHING` and then updated, so that two writers of one company
 * neither fail nor duplicate, and a write cut short is completed by the next one.
 * Rows go in the order of their keys, so that two inserts cannot deadlock.
 *
 * An `undefined` value leaves a column as it is.
 */
export class PrismaCompanyStore implements CompanyStore {
  private readonly logger = new Logger(PrismaCompanyStore.name);

  constructor(private readonly prisma: PrismaService) {}

  async save({ code, source, fetchedAt, data }: CompanyRecord): Promise<void> {
    const name = text(data.name);
    const certificates = sorted(data.certificates, (c) => c.serial);
    const licenses = sorted(data.licenses, (l) => l.externalId);
    // An empty answer is not a company to remember.
    if (!name && !certificates.length && !licenses.length && !data.vat) return;

    await this.prisma.company.createMany({
      data: [{ edrpou: code, name }],
      skipDuplicates: true,
    });
    if (name) {
      await this.prisma.company.updateMany({
        where: { edrpou: code },
        data: { name },
      });
    }
    await this.saveCertificates(code, source, certificates);
    await this.saveLicenses(code, source, licenses);
    if (data.vat) {
      await this.saveVat(code, source, new Date(fetchedAt), data.vat);
    }
  }

  private async saveCertificates(
    edrpou: string,
    source: string,
    certificates: readonly Certificate[],
  ): Promise<void> {
    if (!certificates.length) return;

    const rows = certificates.map((c) => ({
      serial: c.serial,
      values: certificateValues(c),
    }));
    await this.prisma.certificate.createMany({
      data: rows.map(({ serial, values }) => ({
        ...values,
        name: values.name ?? '',
        type: values.type ?? '',
        source,
        serial,
        edrpou,
      })),
      skipDuplicates: true,
    });
    // Such a row is neither moved nor changed, which must not pass unnoticed.
    const elsewhere = await this.prisma.certificate.count({
      where: {
        source,
        serial: { in: rows.map((row) => row.serial) },
        edrpou: { not: edrpou },
      },
    });
    if (elsewhere) {
      this.logger.warn(
        `Certificates of "${source}" stored under another company: ${elsewhere}`,
      );
    }
    for (const { serial, values } of rows) {
      await this.prisma.certificate.updateMany({
        where: { source, serial, edrpou },
        data: values,
      });
    }
  }

  private async saveLicenses(
    edrpou: string,
    source: string,
    licenses: readonly License[],
  ): Promise<void> {
    if (!licenses.length) return;

    const rows = licenses.map((l) => ({
      externalId: l.externalId,
      values: {
        dealerName: text(l.dealerName),
        type: l.type === 'OTHER' ? undefined : l.type,
        issuedAt: date(l.issuedAt),
      },
    }));
    await this.prisma.license.createMany({
      data: rows.map(({ externalId, values }) => ({
        ...values,
        source,
        edrpou,
        externalId,
      })),
      skipDuplicates: true,
    });
    for (const { externalId, values } of rows) {
      await this.prisma.license.updateMany({
        where: { source, edrpou, externalId },
        data: values,
      });
    }

    const ids = await this.prisma.license.findMany({
      where: {
        source,
        edrpou,
        externalId: { in: rows.map((row) => row.externalId) },
      },
      select: { id: true, externalId: true },
      orderBy: { externalId: 'asc' },
    });
    for (const { id: licenseId, externalId } of ids) {
      await this.saveModules(
        licenseId,
        licenses.filter((l) => l.externalId === externalId),
      );
    }
  }

  private async saveModules(
    licenseId: string,
    licenses: readonly License[],
  ): Promise<void> {
    const modules = sorted(
      dedupeLicenses(
        licenses
          .flatMap((l) => l.modules)
          .filter((m) => text(m.name) && date(m.expiresAt)),
      ),
      (m) => m.name,
    ).map(({ name, expiresAt }) => ({ name, expiresAt: new Date(expiresAt) }));
    if (!modules.length) return;

    await this.prisma.licenseModule.createMany({
      data: modules.map((m) => ({ ...m, licenseId })),
      skipDuplicates: true,
    });
    for (const { name, expiresAt } of modules) {
      await this.prisma.licenseModule.updateMany({
        where: { licenseId, name },
        data: { expiresAt },
      });
    }
  }

  private async saveVat(
    edrpou: string,
    source: string,
    checkedAt: Date,
    { isPayer, vatNumber, registrationDate }: VatInfo,
  ): Promise<void> {
    // No longer a payer: the number is gone, not merely left out.
    const values = {
      isPayer,
      vatNumber: isPayer ? text(vatNumber) : null,
      registrationDate: isPayer ? date(registrationDate) : null,
      checkedAt,
    };
    await this.prisma.vatInfo.createMany({
      data: [{ ...values, source, edrpou }],
      skipDuplicates: true,
    });
    // Another instance may have checked later than this answer was given.
    await this.prisma.vatInfo.updateMany({
      where: { source, edrpou, checkedAt: { lte: checkedAt } },
      data: values,
    });
  }
}

function certificateValues(c: Certificate) {
  return {
    name: text(c.name),
    type: text(c.type),
    storageType: text(c.storageType),
    crypt: c.crypt === 'UNKNOWN' ? undefined : c.crypt,
    status: c.status === 'UNKNOWN' ? undefined : c.status,
    startDate: date(c.startDate),
    endDate: date(c.endDate),
    ipn: text(c.ipn),
    adminReg: text(c.adminReg),
    email: text(c.email),
    phone: text(c.phone),
    address: text(c.address),
    city: text(c.city),
  };
}

/** Without the entries which have no key, in the order of the keys. */
function sorted<T>(
  items: readonly T[] | undefined,
  key: (item: T) => string,
): T[] {
  return (items ?? [])
    .filter((item) => text(key(item)))
    .sort((a, b) => key(a).localeCompare(key(b)));
}

/** Sources write a missing value as an empty string just as often. */
function text(value: string | undefined): string | undefined {
  return value?.trim() ? value : undefined;
}

/** PostgreSQL has no year zero and would refuse the whole statement. */
function date(value: string | null | undefined): Date | undefined {
  return value && !value.startsWith('0000') && isIsoDay(value)
    ? new Date(value)
    : undefined;
}
