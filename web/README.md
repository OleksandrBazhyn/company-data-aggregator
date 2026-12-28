# Web

React and Vite. Sign-in with Google and the company search: VAT status, licenses, modules and certificates, with the state, origin and time of every source, and a warning whenever the answer may be stale or incomplete. The searched code is kept in memory only: it never gets into the address of the page or the storage of the browser.

The bulk search (`/bulk`) takes up to 500 distinct codes, shows the progress of the job and a row for every code; stale and incomplete answers are failures there, and the failed codes can be searched again. The page asks for the state of the job every 2 s while the tab is visible, waits as `Retry-After` says after a `429`, and shows the newest job of the user after a reload. The API keeps a finished job for an hour and loses every job on a restart.

## Run

1. Set up the API for Google sign-in (`GOOGLE_CLIENT_ID`, `GOOGLE_ALLOWED_DOMAIN`, `JWT_SECRET` in `api/.env`) and start it on port 3000, as the [root README](../README.md) says.
2. In the same OAuth client add `http://localhost` and `http://localhost:5173` to the authorized JavaScript origins.
3. Set the client ID and start the page:

```bash
cd web
cp .env.example .env   # fill in VITE_GOOGLE_CLIENT_ID
npm ci
npm run dev
```

Open <http://localhost:5173>. The dev server passes `/api/*` to `http://localhost:3000/*`, so the page and the API share an origin and the API needs no `CORS_ORIGINS`.

## Sign-in

With `AUTH_DEMO_LOGIN=true` in the API (see [public demo](../README.md#public-demo)) the sign-in page also has a demo button, and the pages warn not to enter real codes. No Google client is needed for it.

Sign-in does not work against an API with `AUTH_DISABLED=true`: there `/auth/me` has no user and answers `401`.

The access token is kept in memory only. The refresh token is in an `HttpOnly` cookie, which the page trades for a new access token on load and when a request is answered with `401`; the request is then repeated once. A refresh which gets no answer (network, timeout, `5xx`) is tried once more at once, as the API accepts the same token again for 60 s. Tabs take turns at this with Web Locks, as a token which comes back after its successor was used ends every session of the user. Signing out, and the API ending the session, reach the other tabs at once. Without a session the page asks Google to sign in by itself, which works while the browser has a single Google session that has approved the application; it does not happen after signing out, or right after the API has ended the session. "Вийти" ends the session in the API, and says so if it could not.

The cookie is `Secure`: open the page over HTTPS or by `localhost`, not by an address of the network.

## Checks

```bash
npm run lint
npm test
npm run build
```
