/**
 * A legal entity has an 8-digit EDRPOU code, a sole proprietor (FOP) is
 * identified by a 10-digit tax number. Leading zeros matter, so it stays a string.
 */
export function isCompanyCode(value: string): boolean {
  return /^(\d{8}|\d{10})$/.test(value);
}
