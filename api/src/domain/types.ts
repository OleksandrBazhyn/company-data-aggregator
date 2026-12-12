export type ExpiryStatus = 'active' | 'expiring' | 'expired';

export type CertificateStatus =
  ExpiryStatus | 'revoked' | 'blocked' | 'unknown';

export interface CompanyProfile {
  edrpou: string;
  /** Not every source knows the name. */
  name?: string;
}

/** What is needed to tell whether a certificate can still be used. */
export interface CertificateValidity {
  status: 'ACTIVE' | 'BLOCKED' | 'REVOKED' | 'UNKNOWN';
  /** `YYYY-MM-DD` */
  endDate: string | null;
}

// The types below describe what a provider returns. Columns that the service fills
// in itself (id, source, edrpou, createdAt, updatedAt, checkedAt) are not here.

export interface Certificate extends CertificateValidity {
  serial: string;
  name: string;
  type: string;
  storageType?: string;
  crypt: 'SIGN' | 'ENCRYPT' | 'UNKNOWN';
  /** `YYYY-MM-DD` */
  startDate?: string;
  ipn?: string;
  adminReg?: string;
  email?: string;
  phone?: string;
  address?: string;
  city?: string;
}

export interface LicenseModule {
  name: string;
  /** `YYYY-MM-DD` */
  expiresAt: string;
}

export interface License {
  externalId: string;
  type: 'LOCAL' | 'NETWORK' | 'OTHER';
  dealerName?: string;
  /** `YYYY-MM-DD` */
  issuedAt?: string;
  modules: LicenseModule[];
}

export interface VatInfo {
  isPayer: boolean;
  vatNumber?: string;
  /** `YYYY-MM-DD` */
  registrationDate?: string;
}
