// The answer of `GET /companies/{code}`, as far as the page shows it.

export type Category =
  | 'name'
  | 'licenses'
  | 'certificates'
  | 'certificateRequests'
  | 'vat'
  | 'supportPartner';

export interface SourceState {
  status: string;
  origin?: string;
  fetchedAt?: string;
  unavailable?: Category[];
  errorClass?: string;
  error?: string;
}

export interface Vat {
  isPayer: boolean;
  vatNumber?: string;
  registrationDate?: string;
}

export interface Module {
  name: string;
  expiresAt: string;
}

export interface License {
  externalId: string;
  type: string;
  dealerName?: string;
  issuedAt?: string;
  modules: Module[];
}

export interface Certificate {
  serial: string;
  name: string;
  type: string;
  crypt: string;
  status: string;
  storageType?: string;
  startDate?: string;
  endDate: string | null;
  email?: string;
  phone?: string;
  address?: string;
  city?: string;
}

export interface Company {
  edrpou: string;
  name: string | null;
  supportPartner?: string | null;
  vat: Vat | null;
  licenses: License[];
  modules: (Module & { status: string })[];
  certificates: Certificate[];
  sources: Record<string, SourceState>;
}

/** The one check of a code, as `isCompanyCode` of the API. */
export const isCompanyCode = (code: string) => /^(\d{8}|\d{10})$/.test(code);

type Check = (value: unknown) => boolean;

export const text: Check = (value) => typeof value === 'string';
export const flag: Check = (value) => typeof value === 'boolean';
export const optional =
  (check: Check): Check =>
  (value) =>
    value === undefined || value === null || check(value);
export const list =
  (item: Check): Check =>
  (value) =>
    Array.isArray(value) && value.every(item);
export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
export const object =
  (fields: Record<string, Check>): Check =>
  (value) =>
    isObject(value) &&
    Object.entries(fields).every(([key, check]) => check(value[key]));

const moduleFields = { name: text, expiresAt: text };

const source = object({
  status: text,
  origin: optional(text),
  fetchedAt: optional(text),
  unavailable: optional(list(text)),
  errorClass: optional(text),
  error: optional(text),
});

const company = object({
  edrpou: text,
  name: optional(text),
  supportPartner: optional(text),
  vat: optional(
    object({
      isPayer: flag,
      vatNumber: optional(text),
      registrationDate: optional(text),
    }),
  ),
  licenses: list(
    object({
      externalId: text,
      type: text,
      dealerName: optional(text),
      issuedAt: optional(text),
      modules: list(object(moduleFields)),
    }),
  ),
  modules: list(object({ ...moduleFields, status: text })),
  certificates: list(
    object({
      serial: text,
      name: text,
      type: text,
      crypt: text,
      status: text,
      storageType: optional(text),
      startDate: optional(text),
      endDate: optional(text),
      email: optional(text),
      phone: optional(text),
      address: optional(text),
      city: optional(text),
    }),
  ),
  sources: (value) =>
    isObject(value) &&
    Object.keys(value).length > 0 &&
    Object.values(value).every(source),
});

/** A success with another body must not pass for a company without data. */
export function asCompany(value: unknown, code: string): Company {
  if (!company(value) || (value as Company).edrpou !== code) {
    throw new Error('The API gave no company');
  }
  return value as Company;
}
