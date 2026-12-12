export type ExpiryStatus = 'active' | 'expiring' | 'expired';

export type CertificateStatus =
  ExpiryStatus | 'revoked' | 'blocked' | 'unknown';

export interface CompanyProfile {
  edrpou: string;
  name: string;
  address?: string;
}

/** What is needed to tell whether a certificate can still be used. */
export interface CertificateValidity {
  status: 'ACTIVE' | 'BLOCKED' | 'REVOKED' | 'UNKNOWN';
  /** `YYYY-MM-DD` */
  endDate: string | null;
}

export interface Certificate extends CertificateValidity {
  serial: string;
  name: string;
  type: string;
  storageType?: string;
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
  modules: LicenseModule[];
}
