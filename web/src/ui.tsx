import type { ComponentProps, ReactNode } from 'react';

const BUTTON = {
  primary: 'border-blue-700 bg-blue-700 text-white hover:bg-blue-800',
  secondary: 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50',
};

export function Button({
  variant = 'secondary',
  className = '',
  ...props
}: ComponentProps<'button'> & { variant?: keyof typeof BUTTON }) {
  return (
    <button
      className={`cursor-pointer rounded-md border px-4 py-2 text-sm font-medium disabled:cursor-default disabled:opacity-50 ${BUTTON[variant]} ${className}`}
      {...props}
    />
  );
}

export function Card({ className = '', ...props }: ComponentProps<'div'>) {
  return (
    <div
      className={`rounded-lg border border-slate-200 bg-white p-4 sm:p-5 ${className}`}
      {...props}
    />
  );
}

const TONE = {
  green: 'bg-green-50 text-green-800 ring-green-600/30',
  blue: 'bg-blue-50 text-blue-800 ring-blue-600/30',
  amber: 'bg-amber-50 text-amber-800 ring-amber-600/40',
  orange: 'bg-orange-50 text-orange-800 ring-orange-600/40',
  red: 'bg-red-50 text-red-800 ring-red-600/30',
  grey: 'bg-slate-100 text-slate-600 ring-slate-500/30',
};

export type Tone = keyof typeof TONE;

export function Badge({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span
      className={`inline-block rounded px-1.5 py-0.5 text-xs font-medium whitespace-nowrap ring-1 ring-inset ${TONE[tone]}`}
    >
      {children}
    </span>
  );
}

export function Spinner() {
  return (
    <span
      aria-hidden="true"
      className="mr-2 inline-block size-4 animate-spin motion-reduce:animate-none rounded-full border-2 border-slate-300 border-t-blue-700 align-[-3px]"
    />
  );
}

export function Mark() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      className="size-6 shrink-0 fill-none stroke-blue-700 stroke-2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M12 3 3 7.5l9 4.5 9-4.5L12 3Z" />
      <path d="m3 12 9 4.5 9-4.5M3 16.5 12 21l9-4.5" />
    </svg>
  );
}
