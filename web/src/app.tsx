import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router';

import { BulkSearch } from './bulk-search.js';
import { CompanySearch } from './company-search.js';
import { LoginPage } from './login-page.js';
import { SessionProvider, useSession } from './session.js';
import { Shell } from './shell.js';
import { SlowHint } from './slow-hint.js';
import { Spinner } from './ui.js';

export function App({ googleClientId }: { googleClientId?: string }) {
  const [queries] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          // Offline must show an error, not leave the request waiting.
          queries: { retry: false, networkMode: 'always' },
          mutations: { networkMode: 'always' },
        },
      }),
  );

  return (
    <QueryClientProvider client={queries}>
      <SessionProvider>
        <Pages googleClientId={googleClientId} />
      </SessionProvider>
    </QueryClientProvider>
  );
}

function Pages({ googleClientId }: { googleClientId?: string }) {
  const { restoring } = useSession();
  // No page yet: the sign-in page would have Google prompt the user.
  if (restoring) {
    return (
      <p role="status" className="px-4 py-24 text-center text-slate-600">
        <Spinner />
        Відновлюємо сесію…
        <SlowHint />
      </p>
    );
  }
  return (
    <BrowserRouter>
      <Routes>
        <Route element={<Shell />}>
          <Route path="/" element={<CompanySearch />} />
          <Route path="/bulk" element={<BulkSearch />} />
        </Route>
        <Route
          path="/login"
          element={<LoginPage googleClientId={googleClientId} />}
        />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </BrowserRouter>
  );
}
