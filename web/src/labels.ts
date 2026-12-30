import type { Category } from './company.js';
import type { Tone } from './ui.js';

export const STATUS: Record<string, string> = {
  active: 'Чинний',
  expiring: 'Закінчується',
  expired: 'Прострочений',
  revoked: 'Скасований',
  blocked: 'Заблокований',
  unknown: 'Невідомо',
};

export const STATUS_TONE: Record<string, Tone> = {
  active: 'green',
  expiring: 'amber',
  expired: 'red',
  revoked: 'red',
  blocked: 'red',
};

export const CATEGORY: Record<Category, string> = {
  name: 'назва',
  licenses: 'ліцензії',
  certificates: 'сертифікати',
  certificateRequests: 'контакти з заявок',
  vat: 'статус ПДВ',
  supportPartner: 'партнер супроводу',
};

/** A date of the API is a calendar day: no `Date`, which would shift it. */
export function date(value: string | null | undefined): string {
  if (!value) return '—';
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return match ? `${match[3]}.${match[2]}.${match[1]}` : value;
}
