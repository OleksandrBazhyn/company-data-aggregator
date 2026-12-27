# Web

React and Vite. Sign-in with Google and the company search: VAT status, licenses, modules and certificates, with the state, origin and time of every source, and a warning whenever the answer may be stale or incomplete. The searched code is kept in memory only: it never gets into the address of the page or the storage of the browser.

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

Sign-in does not work against an API with `AUTH_DISABLED=true`: there `/auth/me` has no user and answers `401`, which ends the session at once.

The access token is kept in memory only, so a reload forgets it. The page then asks Google to sign in again by itself, which works while the browser has a single Google session that has approved the application; otherwise the user clicks the button. It does not happen after signing out, or right after the API has rejected a token.

## Checks

```bash
npm run lint
npm test
npm run build
```
