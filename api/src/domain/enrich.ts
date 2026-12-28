import { isIsoDay } from './status.js';
import type { Certificate } from './types.js';

/** A request for a key, as an auxiliary source knows it. */
export interface CertificateRequest {
  /** A full name, or a surname with initials in older records. */
  person: string;
  /** `YYYY-MM-DD` */
  submittedAt: string;
  /** `H:MM` or `H:MM:SS`, orders the requests of one day. */
  submittedTime?: string;
  /** In the same vocabulary as `Certificate.type`; case does not matter. */
  keyType?: string;
  adminReg?: string;
  ipn?: string;
  email?: string;
  phone?: string;
  address?: string;
  city?: string;
}

/**
 * True only of the request a certificate was issued on. The tax number is here
 * because another request under the same name may belong to a namesake.
 */
const FROM_MATCH = ['adminReg', 'ipn'] as const;

/** May also come from another request of the person. */
const CONTACTS = ['email', 'phone', 'address', 'city'] as const;

const OPTIONAL = [
  'submittedTime',
  'keyType',
  ...FROM_MATCH,
  ...CONTACTS,
] as const;

/**
 * What can be used of the requests a source gave: one without a text `person`
 * and `submittedAt` is dropped, and so is any other field that is not text.
 */
export function readableRequests(
  requests: readonly unknown[],
): CertificateRequest[] {
  return requests.flatMap((entry) => {
    const raw = (entry ?? {}) as Record<string, unknown>;
    const { person, submittedAt } = raw;
    if (typeof person !== 'string' || typeof submittedAt !== 'string')
      return [];

    const request: CertificateRequest = { person, submittedAt };
    for (const field of OPTIONAL) {
      const value = raw[field];
      if (typeof value === 'string') request[field] = value;
    }
    return [request];
  });
}

/** How old an answer of an auxiliary source may be to still be used (D-15). */
export const DEFAULT_ENRICHMENT_MAX_AGE_DAYS = 30;

/**
 * Whether an answer given at `answeredAt` already holds all it can tell about
 * each certificate: a request is filed before the key is issued. A certificate
 * of that very day or without a readable date may be newer than the answer.
 */
export function issuedBefore(
  certificates: readonly Certificate[],
  answeredAt: string,
): boolean {
  const day = answeredAt.slice(0, 10);
  return certificates.every(
    ({ startDate }) => !!startDate && isIsoDay(startDate) && startDate < day,
  );
}

/**
 * Fills in certificates from the requests of their holders.
 *
 * A request is filed before the key is issued, so a certificate is matched to
 * a request of the latest filing day on or before its issue date. Several keys
 * may come from one filing: matches by key type are made first, then the other
 * keys share out the remaining requests in filing order, by serial number.
 *
 * The administrator and the tax number come only from the matched request.
 * Contacts that it does not have come from the latest request of the person
 * that does. Of requests filed at the same time the earlier in the list is
 * preferred. Values the certificate already has are kept.
 */
export function enrichCertificates(
  certificates: readonly Certificate[],
  requests: readonly CertificateRequest[],
): Certificate[] {
  const holders = new Set(certificates.map((c) => normalizeText(c.name)));
  // People known by full name from either side: initials must fit exactly one.
  const people = new Set(
    [...holders, ...requests.map((r) => normalizeText(r.person))].filter(
      (name) => parseInitials(name) === null,
    ),
  );
  const owned = requests
    .filter((request) => isIsoDay(request.submittedAt))
    .toSorted((a, b) => filedAt(a).localeCompare(filedAt(b)))
    .map((request) => ({
      request,
      owner: resolve(request.person, holders, people),
    }));
  const requestsOf = (certificate: Certificate) => {
    const holder = normalizeText(certificate.name);
    return owned.filter((o) => o.owner === holder).map((o) => o.request);
  };

  const matches = matchAll(certificates, requestsOf);

  return certificates.map((certificate) => {
    const matched = matches.get(certificate);
    const theirs = requestsOf(certificate);

    const enriched = { ...certificate };
    for (const field of FROM_MATCH) {
      const value = present(enriched[field]) ?? present(matched?.[field]);
      if (value !== undefined) enriched[field] = value;
    }
    for (const field of CONTACTS) {
      const value =
        present(enriched[field]) ??
        present(matched?.[field]) ??
        latest(theirs.filter((r) => present(r[field])))?.[field];
      if (value !== undefined) enriched[field] = value;
    }
    return enriched;
  });
}

function matchAll(
  certificates: readonly Certificate[],
  requestsOf: (certificate: Certificate) => CertificateRequest[],
): Map<Certificate, CertificateRequest> {
  const matches = new Map<Certificate, CertificateRequest>();
  const used = new Set<CertificateRequest>();
  const take = (certificate: Certificate, candidates: CertificateRequest[]) => {
    const request = candidates.find((r) => !used.has(r)) ?? latest(candidates);
    if (!request) return;
    matches.set(certificate, request);
    used.add(request);
  };

  // Earliest issued first, so that a later reissue cannot take the request of
  // an original key. Then by serial: the order of the response decides nothing.
  const filings = certificates
    .toSorted(
      (a, b) =>
        (a.startDate ?? '').localeCompare(b.startDate ?? '') ||
        a.serial.localeCompare(b.serial),
    )
    .map((certificate) => ({
      certificate,
      filing: filingOf(certificate, requestsOf(certificate)),
    }));

  const rest = filings.filter(({ certificate, filing }) => {
    const type = normalizeText(certificate.type);
    const sameType = filing.filter(
      (r) => r.keyType !== undefined && normalizeText(r.keyType) === type,
    );
    take(certificate, sameType);
    return sameType.length === 0;
  });
  for (const { certificate, filing } of rest) take(certificate, filing);

  return matches;
}

/** The first of those filed last, in a list sorted by filing time. */
function latest(
  requests: readonly CertificateRequest[],
): CertificateRequest | undefined {
  const last = requests.at(-1);
  return last && requests.find((r) => filedAt(r) === filedAt(last));
}

/** The requests of the latest day on or before the issue date; oldest first. */
function filingOf(
  { startDate }: Certificate,
  requests: readonly CertificateRequest[],
): CertificateRequest[] {
  if (!startDate || !isIsoDay(startDate)) return [];

  const earlier = requests.filter((r) => r.submittedAt <= startDate);
  const day = earlier.at(-1)?.submittedAt;
  return earlier.filter((r) => r.submittedAt === day);
}

/** Sortable; a missing or unreadable time goes first within its day. */
function filedAt({ submittedAt, submittedTime }: CertificateRequest): string {
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(submittedTime ?? '');
  if (!match) return submittedAt;

  const [, hours = '', minutes, seconds = '00'] = match;
  return `${submittedAt} ${hours.padStart(2, '0')}:${minutes}:${seconds}`;
}

/** Sources write a missing value as an empty string just as often. */
function present(value: string | undefined): string | undefined {
  return value?.trim() ? value : undefined;
}

/** The normalized name of the owner, or null if it is not certain. */
function resolve(
  person: string,
  holders: ReadonlySet<string>,
  people: ReadonlySet<string>,
): string | null {
  const name = normalizeText(person);
  const short = parseInitials(name);
  if (!short || holders.has(name)) return name;

  const fitting = [...people].filter((candidate) => {
    const [surname, first, patronymic] = candidate.split(' ');
    return (
      surname === short.surname &&
      first?.[0] === short.first &&
      (short.patronymic === undefined || patronymic?.[0] === short.patronymic)
    );
  });
  return fitting.length === 1 ? (fitting[0] ?? null) : null;
}

function parseInitials(normalized: string) {
  const match = /^(\S+) (\p{L})\.(?: ?(\p{L})\.)?$/u.exec(normalized);
  if (!match) return null;

  const [, surname, first, patronymic] = match;
  return { surname, first, patronymic };
}

function normalizeText(value: string): string {
  return value
    .normalize('NFC')
    .replace(/['’ʼ`]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .toLocaleUpperCase('uk');
}
