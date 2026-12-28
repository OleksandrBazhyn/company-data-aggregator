# Company Data Aggregator

External sources can hold good data and still be hard to reach: they are slow, they refuse a hosting address, their sessions expire, or they answer `200 OK` with no data in it. This service sits between such sources and its users, and is mostly about what happens when one of them misbehaves.

The domain: look a company up by its registry code and get its certificates, licences and VAT status in one answer, from however many sources are enabled. This repository contains the core and mock sources with fictional data. Adapters for real sources will live in a private repository and are loaded as [plugins](#plugins).

It is a rewrite of an earlier service of mine. AI agents do the work task by task against a written [plan](docs/plan.md), [decision log](docs/decisions.md) and [rules](CLAUDE.md) (in Ukrainian); I approve and merge every pull request, and `main` only accepts pull requests with green CI.

## What works today

| Behaviour | Where it is shown |
| --- | --- |
| "No data" (404) and "source broken" (502) are different answers | [`companies.service.spec.ts`](api/src/companies/companies.service.spec.ts), [try it](#try-it) |
| Every failure is classified (`transient`, `blocked`, `bad_content`, `our_fault`), which decides what is retried and when old data may stand in; alerts will build on it | [`http-failure.spec.ts`](api/src/providers/http-failure.spec.ts) |
| Each source has its own timeout per attempt; a hung source is cut off and the other answers are still returned | [`retry-provider.spec.ts`](api/src/resilience/retry-provider.spec.ts), [`companies.service.spec.ts`](api/src/companies/companies.service.spec.ts) |
| A `transient` failure, a timeout included, is retried once after a random pause of up to 200 ms; other failures are not | [`retry-provider.spec.ts`](api/src/resilience/retry-provider.spec.ts) |
| At most 4 calls run against a source at once, or as many as it declares; up to 100 more wait in order, each for at most half the timeout of an attempt | [`limit-provider.spec.ts`](api/src/resilience/limit-provider.spec.ts) |
| A source that fails 5 times in a row is not called for 60 s, then gets one trial call; `our_fault` is not counted (both numbers are settings) | [`breaker-provider.spec.ts`](api/src/resilience/breaker-provider.spec.ts), [break a source](#break-a-source) |
| The last complete answer is kept in Postgres and stands in for a failing source, marked `stale`, also after a restart; not for `our_fault` | [`snapshot-provider.spec.ts`](api/src/resilience/snapshot-provider.spec.ts), [`snapshots.e2e-spec.ts`](api/test/snapshots.e2e-spec.ts), [break a source](#break-a-source) |
| Every source in an answer says where its data came from (`live`, `cache`, `stale`, `partial`) and when the source gave it; `?stale=false` refuses stale data | [`companies.service.spec.ts`](api/src/companies/companies.service.spec.ts), [`origin.e2e-spec.ts`](api/test/origin.e2e-spec.ts), [try it](#try-it) |
| A request waits for the sources for at most 10 s (a setting), then gives the old data or an error; the sources are still asked, and what they answer is cached and stored | [`deadline-provider.spec.ts`](api/src/resilience/deadline-provider.spec.ts), [`origin.e2e-spec.ts`](api/test/origin.e2e-spec.ts) |
| Answers are cached while fresh, `not_found` included; failures and partial answers never are | [`cached-provider.spec.ts`](api/src/resilience/cached-provider.spec.ts), [try it](#try-it) |
| Identical parallel requests make one call to a source, and a client giving up does not cancel it | [`single-flight-provider.spec.ts`](api/src/resilience/single-flight-provider.spec.ts) |
| JSON logs with a request id; secrets, tax numbers, phones and emails are masked on the finished line | [`logging.spec.ts`](api/src/logging/logging.spec.ts), [`mask.spec.ts`](api/src/logging/mask.spec.ts) |
| `/health/live` needs nothing, `/health/ready` turns red without the database (checked at most once in 30 s); `/metrics` shows requests, calls to each source and their time, cache hits and the breaker state | [`metrics.spec.ts`](api/src/metrics/metrics.spec.ts), [`health.controller.spec.ts`](api/src/health/health.controller.spec.ts), [`app.e2e-spec.ts`](api/test/app.e2e-spec.ts), [try it](#try-it) |
| Each source is `healthy`, `degraded`, `down` or `auth_failed`; it gets worse at once and is healthy again only after 3 successes in a row and 5 minutes without a failure. The state and the history of changes are kept in Postgres and shown in `/metrics` and the log | [`source-state.spec.ts`](api/src/alerts/source-state.spec.ts), [`source-state.e2e-spec.ts`](api/test/source-state.e2e-spec.ts), [break a source](#break-a-source) |
| Every change of state, and every start, leaves an alert event in Postgres, written in one transaction with the change, so a restart does not lose it | [`alert-event.spec.ts`](api/src/alerts/alert-event.spec.ts), [`source-state.e2e-spec.ts`](api/test/source-state.e2e-spec.ts) |
| The events are posted to a webhook, signed, and retried with growing pauses for up to a day; a source which stays `down` is announced again every hour; two senders do not post one event twice; the database is not polled | [`outbox-sender.spec.ts`](api/src/alerts/outbox-sender.spec.ts), [`webhook.e2e-spec.ts`](api/test/webhook.e2e-spec.ts), [contract](docs/alerts-contract.md), [receive the alerts](#receive-the-alerts) |
| A fallback source is asked only when the source it stands in for has failed and no old answer may be given. Its list is marked `partial`, no certificate of it is called valid, and it is neither stored nor repeated as `stale` | [`companies.service.spec.ts`](api/src/companies/companies.service.spec.ts), [`fallback.e2e-spec.ts`](api/test/fallback.e2e-spec.ts), [break a source](#break-a-source) |
| An auxiliary source only adds details (contacts of certificates, the support partner): requests are never returned, it has no say in 404 or 502, and when it fails the answer comes without them. A slow one still holds the answer, up to the deadline of the request | [`enrich.spec.ts`](api/src/domain/enrich.spec.ts), [`companies.service.spec.ts`](api/src/companies/companies.service.spec.ts), [`auxiliary.e2e-spec.ts`](api/test/auxiliary.e2e-spec.ts) |
| An auxiliary source is not asked about certificates it has already answered about: its stored answer, up to 30 days old (`ENRICHMENT_MAX_AGE_DAYS`), is used while every listed certificate was issued before it, also after a restart. The statuses still come from the list, and `?refresh=true` asks anyway. When a call is needed and fails, the stored answer of that age stands in, marked `stale` | [`companies.service.spec.ts`](api/src/companies/companies.service.spec.ts), [`auxiliary.e2e-spec.ts`](api/test/auxiliary.e2e-spec.ts) |
| The support partner of a company comes from its own auxiliary source (`mock-partner`). It is asked again only after a reporting module of a license changes (`REPORTING_MODULES`; an answer given since the change was noticed will do), when that cannot be told, on `?refresh=true`, after a restart, or once its answer is 30 days old (`ENRICHMENT_MAX_AGE_DAYS`). Its empty answer is `unknown`, never "no partner", and is not stored | [`companies.service.spec.ts`](api/src/companies/companies.service.spec.ts), [`support.spec.ts`](api/src/domain/support.spec.ts), [`support-partner.e2e-spec.ts`](api/test/support-partner.e2e-spec.ts) |
| With `PROBE_CODE` set, every source is asked for that company every hour (a setting), past the cache; "not found" or an empty answer makes it `degraded`, and a source can recover without traffic | [`probes.spec.ts`](api/src/providers/probes.spec.ts), [`providers.module.spec.ts`](api/src/providers/providers.module.spec.ts), [probes and heartbeat](#probes-and-heartbeat) |
| With `HEARTBEAT_URL` set, it is called once a minute, but not while the database does not answer or the alert sender cannot work | [`heartbeat.spec.ts`](api/src/alerts/heartbeat.spec.ts), [`database-status.e2e-spec.ts`](api/test/database-status.e2e-spec.ts), [contract](docs/alerts-contract.md) |
| A source with a login (`mock-requests`, with a made-up one) signs in once for all requests and once more when the session expires; after a failed login it is not tried for 60 s, and at most 50 logins a day are made unless the adapter says otherwise | [`session-manager.spec.ts`](api/src/providers/session-manager.spec.ts), [`mock.provider.spec.ts`](api/src/providers/mock.provider.spec.ts) |
| A source is switched off by leaving its name out of `PROVIDERS`: it is then never asked, probed or signed in to | [`providers.module.spec.ts`](api/src/providers/providers.module.spec.ts) |
| What a source has just answered (not a cached or a stale copy) is also written behind the request to tables of companies, certificates, licences and VAT status; a missing or empty field keeps the stored value (a company no longer a VAT payer does lose its number) and no row is deleted. Nothing reads these tables yet | [`company-store.e2e-spec.ts`](api/test/company-store.e2e-spec.ts), [`company-recorder.spec.ts`](api/src/companies/company-recorder.spec.ts) |
| A contract test suite, which the mocks pass, checks the answers and failures of a source; adapters of another repository run it from the packed core | [`contract.spec.ts`](api/src/providers/contract.spec.ts), [write an adapter](#write-an-adapter) |
| Sources from a module outside of the core are loaded by configuration alone and get the same layers as the mocks | [`plugins.spec.ts`](api/src/providers/plugins.spec.ts), [`plugin.e2e-spec.ts`](api/test/plugin.e2e-spec.ts), [plugins](#plugins) |
| Every route needs an access token (a JWT signed with `JWT_SECRET`, valid for 15 minutes) unless it is marked public; without the secret nobody gets in. Health checks are open, `/metrics` has its own static token, the API docs are not served in production, a demo aside | [`auth.spec.ts`](api/src/auth/auth.spec.ts), [`main.e2e-spec.ts`](api/test/main.e2e-spec.ts), [try it](#try-it) |
| A client over its limit of requests gets `429` with `Retry-After`, guessing tokens included; security headers come with every answer, and CORS is open only to the listed origins | [`rate-limit.spec.ts`](api/src/auth/rate-limit.spec.ts), [`http.e2e-spec.ts`](api/test/http.e2e-spec.ts), [try it](#try-it) |
| Every error has one body with the id of the request, and the API document describes the body of every status of every route | [`openapi.e2e-spec.ts`](api/test/openapi.e2e-spec.ts) |
| With a Google client configured, an account of one organization domain signs in and gets an access token; the user is made at the first sign-in with the role `USER`; a disabled user is refused | [`sign-in.spec.ts`](api/src/auth/sign-in.spec.ts), [`google-verifier.spec.ts`](api/src/auth/google-verifier.spec.ts), [`google-sign-in.e2e-spec.ts`](api/test/google-sign-in.e2e-spec.ts), [sign in with Google](#sign-in-with-google) |
| A public demo on the mocks lets any visitor in as a user of their own, without an account, and does not start next to a real source | [`demo-sign-in.e2e-spec.ts`](api/test/demo-sign-in.e2e-spec.ts), [`env.spec.ts`](api/src/config/env.spec.ts), [public demo](#public-demo) |
| The sign-in also sets a refresh token in an `HttpOnly` cookie, valid for 7 days (30 from the sign-in at most) and replaced at every use; a used one coming back (beyond a 60 s allowance for a lost answer) ends every session of the user | [`refresh.e2e-spec.ts`](api/test/refresh.e2e-spec.ts), [sessions](#sessions) |
| A list of up to 500 codes is looked up as a job with progress, at most two lookups at a time over all jobs; a company with old or incomplete data counts as failed, unless only an auxiliary source is at fault | [`bulk.service.spec.ts`](api/src/bulk/bulk.service.spec.ts), [`bulk.e2e-spec.ts`](api/test/bulk.e2e-spec.ts), [bulk search](#bulk-search) |
| The mock sources can be broken on purpose | [`mock.provider.spec.ts`](api/src/providers/mock.provider.spec.ts), [break a source](#break-a-source) |

**Not there yet:** a receiver of the alerts, a monitor of the heartbeat, password login, permissions of the roles. The order of work is in the [plan](docs/plan.md).

**[Live demo](#public-demo)** on made-up data.

## Run locally

Requires Docker.

```bash
cp .env.example .env
cp api/.env.example api/.env   # use the same password as in .env
# in api/.env set JWT_SECRET and METRICS_TOKEN, e.g. to the output of `openssl rand -hex 32`
docker compose up
```

The API starts on <http://localhost:3000>, with Swagger at [`/docs`](http://localhost:3000/docs), health checks at [`/health/live`](http://localhost:3000/health/live) and [`/health/ready`](http://localhost:3000/health/ready) (`/health` is the same as `ready`), and Prometheus metrics at [`/metrics`](http://localhost:3000/metrics).

The health checks are open. `/metrics` takes `Authorization: Bearer <METRICS_TOKEN>`, everything else an access token. `/docs` and `/docs-json` are served only when `NODE_ENV` is not `production`, which it is when unset, or in a [public demo](#public-demo). For a demo on the mocks, `AUTH_DISABLED=true` turns all of this checking off; the service does not start with it in production or with `PLUGINS`.

Each client may make 120 requests a minute (`RATE_LIMIT`, `RATE_LIMIT_WINDOW_SEC`), then gets `429` with `Retry-After`; requests with a wrong token count too, the health checks do not. `/metrics` has a count of its own with the same limit, so a flood elsewhere from the same address does not blind the monitoring. The count is kept in memory by each instance. A client is its address: behind a reverse proxy or a tunnel set `TRUST_PROXY` to the number of proxies or to their addresses, or all clients share one count. `X-Forwarded-For` is read only then, so with it set the service must not be reachable past the proxies.

Every error has the same body; the health checks alone answer `503` with their report (`status`, `info`, `error`, `details`):

```json
{ "statusCode": 401, "error": "Unauthorized", "message": "Unauthorized", "requestId": "..." }
```

`requestId` is the `X-Request-Id` of the response, the id of the request in the log: the one the client sent if it is a UUID, a new one otherwise. `message` is for a person to read and may quote what was sent, such as a wrong code or address; the text of an unexpected failure stays in the log, masked. `/docs-json` describes the body of every status of every route.

A web page on another origin may call the API only if that origin is listed in `CORS_ORIGINS`, such as `https://app.example.com`; `*` is not accepted, and with the list empty CORS is off.

Point platform probes and monitors at `/health/live`: `ready` asks the database at most once in 30 s and repeats the last result in between, but even that keeps a sleeping database awake.

## Try it

For a local run without a Google client a script signs an access token with `JWT_SECRET`. It lasts 15 minutes and belongs to no stored user, so `/auth/me` refuses it:

```bash
AUTH="Authorization: Bearer $(docker compose exec -T api npm run -s token)"
METRICS_TOKEN=$(docker compose exec -T api printenv METRICS_TOKEN)
```

With the API running on the host, build it once (`npm run build` in `api/`) and give the script the same secret: `JWT_SECRET=... npm run -s token`; `METRICS_TOKEN` is then the value you set in `api/.env`.

```bash
curl -i -H "$AUTH" http://localhost:3000/companies/12345678                # a company
curl -i -H "$AUTH" http://localhost:3000/companies/00000000                # 404: every source but the auxiliary says there is none
curl -i -H "$AUTH" http://localhost:3000/companies/99999999                # 502: the source cannot answer
curl -i -H "$AUTH" "http://localhost:3000/companies/12345678?refresh=true" # skips the cache
curl -i -H "$AUTH" "http://localhost:3000/companies/12345678?stale=false"  # takes no stale data
curl -s -H "Authorization: Bearer $METRICS_TOKEN" http://localhost:3000/metrics | grep -E "^(source|http)_"  # what the above did
```

In Swagger, paste the token under "Authorize".

Among the metrics, after these commands on a fresh start:

```text
source_calls_total{source="mock",outcome="found"} 2
source_calls_total{source="mock",outcome="transient"} 2
source_cache_lookups_total{source="mock",result="hit"} 1
source_breaker_state{source="mock",state="closed"} 1
http_requests_total{method="GET",route="/companies/:edrpou",status="502"} 1
```

Three requests in a row for `99999999` also open the mock's circuit breaker: for 60 s every code that is not in the cache fails the same way (`502`, or old data marked `stale`). The reserved code breaks every mock, so the breaker of `mock-fallback` opens too, and no `partial` list comes either.

The mock takes 200–500 ms to answer. Ask for the same company twice and the second answer comes from the cache in a few milliseconds; `responseTime` in the log shows it, and so does `sources` in the answer:

```json
"sources": {
  "mock": { "status": "found", "origin": "cache", "fetchedAt": "2026-12-23T11:10:00.938Z" },
  "mock-requests": { "status": "found", "origin": "cache", "fetchedAt": "2026-12-23T11:10:00.912Z" }
}
```

| `origin`  | The data of the source                                                              |
| --------- | ----------------------------------------------------------------------------------- |
| `live`    | was just given by it                                                                |
| `cache`   | is its earlier answer, still good enough; of an auxiliary source it may be days old |
| `stale`   | is its earlier answer, because it failed now; `errorClass` and `error` say how      |
| `partial` | is incomplete, with the missing categories in `unavailable`; a fallback's always is |

`origin` and `fetchedAt` come with `found` and `not_found`. With `?stale=false` a source that would give stale data is reported as `failed` with the same `errorClass` and `error`; if no source has data then, the answer is `502`.

### Break a source

Set `MOCK_FAULT` in `api/.env`, run `docker compose up` again and ask for any company:

```bash
curl -i -H "$AUTH" http://localhost:3000/companies/12345678
```

| `MOCK_FAULT`      | The mock source                               |
| ----------------- | --------------------------------------------- |
| `none` (default)  | works                                         |
| `slow`            | answers after 30 s, past the 5 s timeout      |
| `server_error`    | returns 503                                   |
| `forbidden`       | returns 403                                   |
| `empty`           | returns 200 without the expected data         |
| `expired_session` | returns 200 with a login page instead of data |

A company `mock` has answered for in the last 24 hours comes back as `200` with `"origin": "stale"`. For any other, `mock-fallback` is asked: the answer is `200` with its certificates, marked `partial`, none of them `active`, as its list does not tell which are revoked. With `server_error` the mock is asked twice. A source which has a fallback leaves it 2 s of the 10 s deadline of the request (`REQUEST_DEADLINE_MS`), or half of a deadline under 4 s: with `slow` the mock is given up on after 8 s, while its second attempt is still running. The fallback gets all that is left of the deadline when it is asked, so more after a quick failure. The fifth failed call in a row opens the circuit breaker: for the next 60 s the same failure comes back at once, without asking the mock (the log says when it opens).

`MOCK_FALLBACK_FAULT` takes the same values and breaks `mock-fallback`: with both mocks broken, a company with no old answer ends in `502 Bad Gateway`.

`MOCK_PARTNER_FAULT` does the same to `mock-partner`: the answer stays `200`, and `supportPartner` is the remembered one, marked `stale`, or `null`. A company it has already answered about is not sent to it while its reporting modules stay the same: add `?refresh=true`.

`MOCK_REQUESTS_FAULT` takes the same values and breaks `mock-requests`, the auxiliary source: the answer stays `200`, and the certificates lose their phones and addresses once nothing cached or stored can stand in for it. A company whose certificates it has already answered about is not sent to it: add `?refresh=true`.

`source_state` in `/metrics` follows: `forbidden` makes the source `auth_failed` at the first call, `empty` and `expired_session` make it `degraded`, and the open breaker makes it `down` unless it is `auth_failed`. With `MOCK_FAULT` back to `none`, it is `healthy` again after three successful calls in a row, at the earliest 5 minutes after its last failure (`RECOVERY_QUIET_SEC`), also over a restart. Only calls that reach the source count: ask for three different codes, or add `?refresh=true`, as an answer from the cache proves nothing.

### Receive the alerts

Start a receiver which prints what it gets:

```bash
node -e 'require("node:http").createServer((q, s) => { let b = ""; q.on("data", (d) => (b += d)).on("end", () => { console.log(q.headers, b); s.end(); }); }).listen(8080, "127.0.0.1")'
```

Set `ALERT_WEBHOOK_URL=http://127.0.0.1:8080`, any `ALERT_WEBHOOK_SECRET` of 16 characters or more and `MOCK_FAULT=server_error` in `api/.env`, run the API on the host (`npm run start:dev` in `api/`, with `docker compose up -d db`) and ask for three companies. The receiver gets `service.started`, then `source.down`. Stop it first and the events arrive after it is back, with the same `X-Event-Id`.

### Probes and heartbeat

`PROBE_CODE` is a company which every enabled source has data about; with the mock, any code but the two reserved ones. The first probe runs 10 s after the start, then one every `PROBE_INTERVAL_MIN` (60). With `MOCK_FAULT=empty`, or `PROBE_CODE=00000000` and the mock working, the source turns `degraded` with no request at all. A source recovers after 3 successful calls, so by probes alone that takes three intervals.

To let the database sleep, the heartbeat goes by the last operation the service happened to make, so a database which fails while the service is idle is noticed only at the next request or probe. Once an operation has failed, the heartbeat asks the database before each call, so the calls come back within a minute or two of the database, traffic or not.

## Caching

| What | How | The price |
| --- | --- | --- |
| Fresh answers | In memory, one entry for each source and code, up to 5000, the least recently used dropped. Each source says how long its answer is fresh (the mocks: 10 minutes). `?refresh=true` skips it | A change at the source is seen that much later; a restart empties it |
| "No such company" | Cached like any answer, but only when the source has proven it | A company which appears is missed until the entry expires |
| Failures, partial and `unknown` answers | Never cached | A broken source is asked again, so retries, limits and the circuit breaker have to protect it |
| Identical requests at once | One call to the source, which all of them wait for (single-flight) | Within one process only |
| Old data | The last complete answer is kept in Postgres and given, marked `stale`, when the source fails, for as long as the source allows (the mocks: a day); never for `our_fault` | The database keeps what was asked about; `?stale=false` for those who cannot take old data |

There is no Redis. One instance serves a small team, so a shared cache would add a service to run and pay for and save nothing: what has to outlive a restart is in Postgres already. With several instances the cache, the single-flight, the rate limit and the bulk jobs would each be per instance; the cache is behind a [key-value interface](api/src/resilience/key-value-store.ts), the others are not.

## Public demo

Live, on made-up data: <https://company-aggregator-demo.onrender.com> («Увійти в демо без реєстрації», then search any 8 digits, e.g. `12345678`), API docs: <https://company-aggregator-demo-api.onrender.com/docs>. A free service sleeps when idle, so the first request may take a minute.

`AUTH_DEMO_LOGIN=true` is for a deployment which anybody may try. It has nothing real to show: the service does not start with it unless every source in `PROVIDERS` is a built-in mock, `PLUGINS` is empty and `AUTH_DISABLED` is off.

**A demo shares nothing with production**: give it a database, `JWT_SECRET` and `METRICS_TOKEN` of its own, and leave `ALERT_WEBHOOK_URL` and `HEARTBEAT_URL` empty or point them elsewhere. The check at startup sees none of this.

- `POST /auth/demo` (with `X-Requested-With`, like the other sign-in routes) makes a new user with the role `USER` and answers like the sign-in with Google, cookie included. Nobody sees the bulk jobs of another visitor. Without the setting the route is `404`.
- The user has an address in `@demo.invalid`, which no Google account can have. Users older than 30 days, the longest a session lasts, are removed at the next demo sign-in. With the setting off again they are refused and their sessions end.
- Access tokens of a demo are signed with a key derived from `JWT_SECRET`, so a deployment which is not a demo does not take them, also with the same secret.
- All visitors together may sign in 100 times an hour (counted in memory; there is no limit of its own per address), and a bulk search takes 50 codes, not 500.
- The general limit per address still applies. Behind a proxy set `TRUST_PROXY` (and `REAL_IP_FROM` for `web`), or all visitors share it.
- The sign-in page gets a demo button and a warning not to enter real codes; no Google client is needed.
- The API docs are served also in production: `/docs` on the api, `/api/docs` through `web`.

A token for "Authorize" in the docs, valid for 15 minutes (`/api` only through `web`):

```bash
curl -s -X POST -H 'X-Requested-With: curl' https://demo.example.com/api/auth/demo
```

Take `accessToken` from the answer, or run `POST /auth/demo` in the docs themselves.

## Sign in with Google

Create an OAuth client of the type "Web application" in Google Cloud (user type **Internal**), and set in `api/.env`:

```bash
GOOGLE_CLIENT_ID=your-client-id.apps.googleusercontent.com
GOOGLE_ALLOWED_DOMAIN=example.com
```

Set both or neither: with one of them the service does not start, and without them (or without `JWT_SECRET`) sign-in answers `503` while everything else works.

`POST /auth/google` takes `{ "idToken": "..." }`, the ID token which [Google Identity Services](https://developers.google.com/identity/gsi/web) gives to a web page, and the header `X-Requested-With` (any value). It answers `{ "accessToken": "...", "user": { "id", "email", "name", "role" } }`. The signature, audience, issuer and expiry of the token are checked, the email must be verified, and the `hd` claim must be the allowed domain.

| Status | Meaning |
| --- | --- |
| `401` | the ID token cannot be trusted |
| `403` | another domain or none, a disabled user, or an email which belongs to a user of another Google account |
| `503` | not configured, or Google or the database does not answer |

A user is found by the `sub` of the Google account, so a changed email keeps the same user. At the first sign-in the user is made with the role `USER`; a user who already has that email and no Google account is linked instead, with the role it has. An email of a user linked to another Google account is refused: the address may have been given to somebody else.

`GET /auth/me` answers with the user as stored now. Other routes trust the access token without asking the database, so a user disabled in the meantime keeps them for up to 15 minutes. Attempts count against the rate limit like any other request.

### Sessions

Sign-in also sets the cookie `__Host-refresh` (`HttpOnly`, `Secure`, `SameSite=Strict`): 32 random bytes, of which the database holds only the SHA-256. Its lifetime of 7 days starts anew with every use, but no session lasts more than 30 days from the sign-in: a refresh does not ask Google, so somebody removed there and not disabled here (`isActive=false`) stays in until then.

| Route | Does | Answers |
| --- | --- | --- |
| `POST /auth/refresh` | replaces the token and answers like the sign-in, with the user as stored now | `401` no valid token, `403` disabled user (the sessions end), `503` the database does not answer (the cookie stays) |
| `POST /auth/logout` | ends this session and clears the cookie | `204`, also without a session; `503` the session is still open |

A token is good for one use: when a used one comes back, somebody has a copy, so every session of the user ends. The exception is for a lost answer: within 60 s of its use, and while nothing that followed it has been used, a token is answered again (a logout with it ends only that sign-in), and the successor it replaces counts as used. A sign-in ends the session of the cookie it replaces. All three routes refuse a request without `X-Requested-With` with `403`: `SameSite` lets a page of a sibling subdomain send the cookie, but not add that header without a preflight. `CORS_ORIGINS` does not allow credentials, so a web page on another origin cannot keep a session. The browser takes the cookie only over HTTPS, or from `localhost`.

## Bulk search

`POST /bulk` takes `{ "codes": ["12345678", "1234567890"] }` and answers `202 { "id", "total" }`. Codes are trimmed and looked up once each; a list may hold 1 to 500 (50 in a [public demo](#public-demo)), and one wrong code rejects it all with `400`, which names the positions and not the values. The codes go in the body only, as a tax number must not end up in a URL or a log.

`GET /bulk/{id}` answers `{ "id", "total", "done", "state", "results" }`, `state` being `running` or `finished`. There is one result for each code looked up so far, in the order of the request:

| `outcome`   | Meaning                                                                                                   |
| ----------- | --------------------------------------------------------------------------------------------------------- |
| `ok`        | no source but an auxiliary one is at fault; `summary` holds the name, VAT payer, certificates by status with the nearest expiry, modules, dealers and the support partner |
| `not_found` | there is no such company                                                                                  |
| `failed`    | a source which is not auxiliary gave `stale`, `partial`, `unknown` or `failed`; `problems` says which    |

An auxiliary source only adds details (contacts of certificates, the support partner), so its failure leaves the code `ok`; `problems` then names it, and those details may be missing or old.

`GET /bulk` lists the kept jobs of the user (`id`, `state`, `total`, `done`), the newest first, so that a reloaded page can find its job.

`DELETE /bulk/{id}` cancels a job and forgets it; lookups already under way still end. A job is visible only to the user who made it, others get `404`.

A lookup of a job is the same as a single search, so the cache, limits, retries and circuit breaker apply: while a breaker is open, the codes not cached end as `failed` quickly, and can be sent again later. All jobs together run at most two lookups at a time, taking turns; one at a time if a source takes fewer than four calls at once. A source which takes only one is then shared with single searches, which wait behind a call of the job and fail if it lasts more than half their timeout. A job also waits while the queue of writes to the company tables is more than half full. A user has one running job (`409`), at most 20 jobs are kept (a new one takes the place of the user's own job which finished longest ago, else of anybody's), and a finished one is forgotten after an hour. **Jobs live in the memory of the instance: a restart loses them.**

Polling counts against the rate limit of the client address, which users behind one address share; every 2 to 3 seconds leaves room.

## Plugins

A plugin is an ES module whose default export gives a factory for each of its sources:

```js
export default {
  sources: {
    'my-source': ({ env }) => new MySource(env.MY_SOURCE_KEY),
  },
};
```

A factory returns a [`CompanyDataProvider`](api/src/providers/provider.interface.ts) whose `name` is the key it is listed under; [a test plugin](api/test/fixtures/plugin/index.mjs) is a complete example. Name the module in `PLUGINS` and the source in `PROVIDERS`:

```bash
PLUGINS=./plugins/my-source.mjs
PROVIDERS=mock,my-source
```

`PLUGINS` is a comma-separated list. A path starts with `./`, `../` or `/`, points to a file and is relative to the working directory; anything else is a package name, resolved from the `node_modules` of the service. `env` is the environment of the process: with Docker Compose that includes `api/.env`, while a run on the host does not pass the plugin's own variables from that file. A source with the role `fallback` names in `standsInFor` the `primary` source it replaces on failure; the service does not start if that source is not enabled or has another fallback. `api/plugins/` is ignored by git. The core does not install the dependencies of a plugin. A source gets the same cache, retries, circuit breaker, snapshots, state, metrics and probes as a built-in one. The service does not start if a module cannot be loaded or a source is not as described.

### Write an adapter

An adapter of another repository takes the types, `httpFailure` and `SessionManager` from `company-data-aggregator/plugin`, and the contract tests from `company-data-aggregator/contract`. The package is not published, so pack the core and install the file:

```bash
npm ci && npm pack                                            # in api/ of the core
npm install -D ../path/to/company-data-aggregator-0.0.1.tgz   # in the adapter
```

The adapter is an ES module which implements `CompanyDataProvider`:

- expected failures are returned, not thrown: `httpFailure(status)` for an HTTP status, `bad_content` for a successful answer without the expected data;
- `not_found` only when the source proves that there is no such company;
- the content is checked: a source may answer 200 with a login page or with nothing;
- work stops when `signal` aborts;
- a source with a login goes through `SessionManager`, which signs in again when the session expires.

`providerContract(name, scenarios)` returns tests for any runner. Each scenario makes a new provider over your own anonymized fixtures, or is a string which says why the adapter cannot reproduce it:

```ts
import { test } from 'node:test';
import { providerContract } from 'company-data-aggregator/contract';

for (const { title, run } of providerContract('my-source', {
  found: () => ({ provider: new MySource(answers('company.json')), code: '12345678' }),
  notFound: () => ({ provider: new MySource(answers('none.json')), code: '12345678' }),
  // transient, blocked, badContent, ourFault, emptyAnswer, noAnswer: the same way
  expiredSession: 'the source has no session',
  // ...
})) {
  test(title, run);
}
```

[`contract.ts`](api/src/providers/contract.ts) says what each scenario means; [`contract.spec.ts`](api/src/providers/contract.spec.ts) runs it against the mocks and a source with a session. Passing it does not show that the fixtures look like the real source.

To run it, copy the built files into a folder under `api/plugins/`, without a `package.json` of its own: `company-data-aggregator/plugin` then resolves to the running core itself, and with a `package.json` there it does not. Other dependencies of the adapter may lie in a `node_modules` in that folder.

**A plugin is code with all the rights of the service**: it can read its environment, its database credentials and its network. Load only code you trust.

## Run the production build

`compose.prod.yaml` builds two images: `api`, which applies the migrations and then starts, and `web`, nginx with the built page, which passes `/api/...` to the api without the prefix. Only `web` is published, on `127.0.0.1:8080`; the database is external.

```bash
cp .env.prod.example .env.prod   # set DATABASE_URL, JWT_SECRET, METRICS_TOKEN
docker compose --env-file .env.prod -f compose.prod.yaml up -d --build --wait
curl http://127.0.0.1:8080/api/health/ready
```

To try it without an external database, set `POSTGRES_PASSWORD` in `.env.prod`, point `DATABASE_URL` at `db` as the comment there shows, and add `--profile localdb`.

Access from outside goes through a tunnel to the published port; the tunnel is not part of the compose file. Set `REAL_IP_FROM` to the address it connects to `web` from. For a tunnel on the host that is the gateway of the compose network, `172.30.250.1` unless `NETWORK_SUBNET` says otherwise (on Linux with rootful Docker). Without it all clients behind the tunnel share one rate limit. With it, the tunnel must add the address of its client to `X-Forwarded-For`, and programs on the host are trusted to name any client.

With [plugins](#plugins), the public image stays as it is and the other repository builds another one from it with an override file, `plugins.yaml`:

```yaml
services:
  core: # the public api image, built but never started
    image: company-data-aggregator-api
    build: ./api # relative to compose.prod.yaml
    scale: 0
  api:
    image: company-data-aggregator-api-plugins
    build:
      context: /path/to/the/other/repository
      additional_contexts:
        company-data-aggregator-api: service:core
```

Its Dockerfile:

```dockerfile
FROM company-data-aggregator-api
COPY dist/ plugins/my-source/
```

Set `PLUGINS` and `PROVIDERS` in `.env.prod` and give both files to every command, to start and to update:

```bash
docker compose --env-file .env.prod -f compose.prod.yaml -f /path/to/the/other/repository/plugins.yaml up -d --build --wait
```

It rebuilds the public image first and the one with the plugins on it, so an update cannot leave the old core running. Without the second file the service does not start, as `PLUGINS` names a module which the public image lacks.

`./scripts/smoke-prod.sh` builds the images, starts them from a clean state with a local database, checks them and removes what it created; CI runs it on every pull request.

## Development

NestJS 12, Prisma 7, PostgreSQL 18, Node.js 22+. Run from `api/`:

```bash
npm ci
npm test            # unit tests, no database needed
npm run test:e2e    # needs the database: docker compose up -d db, then npm run db:deploy
npm run lint
npm run build
```

The web app (React, Vite) has sign-in and the company search, with a freshness mark for every source ([how to run it](web/README.md)). It needs Node.js `^22.22.2`, `^24.15.0` or `>=26.0.0`. Run from `web/`:

```bash
npm ci
npm run dev         # http://localhost:5173
npm test
npm run lint
npm run build       # type check and production build
```

CI runs the checks of both, the smoke test of the images and a secret scan on every pull request.
