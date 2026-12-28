import type { Category } from './company.js';

export const STATUS: Record<string, string> = {
  active: 'Чинний',
  expiring: 'Закінчується',
  expired: 'Прострочений',
  revoked: 'Скасований',
  blocked: 'Заблокований',
  unknown: 'Невідомо',
};

export const STATUS_COLOR: Record<string, string> = {
  active: 'text-green-700',
  expiring: 'text-amber-700',
  expired: 'text-red-700',
  revoked: 'text-red-700',
  blocked: 'text-red-700',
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
