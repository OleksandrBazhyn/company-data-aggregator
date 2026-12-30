import { useQuery } from '@tanstack/react-query';

import { signInOptions } from './api.js';

/**
 * Whether this is the public demo, and what it limits. It does not change while
 * the page is open.
 */
export const SIGN_IN_OPTIONS = 'auth-methods';

export const useSignInOptions = () =>
  useQuery({
    queryKey: [SIGN_IN_OPTIONS],
    queryFn: signInOptions,
    staleTime: Infinity,
  });

export function DemoWarning() {
  return (
    <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">
      Це демо: усі дані про компанії вигадані. Не вводьте справжні коди компаній
      чи податкові номери.
    </p>
  );
}
