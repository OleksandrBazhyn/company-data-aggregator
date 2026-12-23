# Company Data Aggregator

External sources can hold good data and still be hard to reach: they are slow, they refuse a hosting address, their sessions expire, or they answer `200 OK` with no data in it. This service sits between such sources and its users, and is mostly about what happens when one of them misbehaves.

The domain: look a company up by its registry code and get its certificates, licences and VAT status in one answer, from however many sources are enabled. This repository contains the core and a mock source with fictional data. Adapters for real sources will live in a private repository; loading them is not built yet.

It is a rewrite of an earlier service of mine. AI agents do the work task by task against a written [plan](docs/plan.md), [decision log](docs/decisions.md) and [rules](CLAUDE.md) (in Ukrainian); I approve and merge every pull request, and `main` only accepts pull requests with green CI.

## What works today

| Behaviour | Where it is shown |
| --- | --- |
| "No data" (404) and "source broken" (502) are different answers | [`companies.service.spec.ts`](api/src/companies/companies.service.spec.ts), [try it](#try-it) |
| Every failure is classified (`transient`, `blocked`, `bad_content`, `our_fault`), the base for retries, fallback and alerts to come | [`http-failure.spec.ts`](api/src/providers/http-failure.spec.ts) |
| Each source has its own timeout; a hung source is cut off and the other answers are still returned | [`companies.service.spec.ts`](api/src/companies/companies.service.spec.ts) |
| Answers are cached while fresh, `not_found` included; failures and partial answers never are | [`cached-provider.spec.ts`](api/src/resilience/cached-provider.spec.ts), [try it](#try-it) |
| Identical parallel requests make one call to a source, and a client giving up does not cancel it | [`single-flight-provider.spec.ts`](api/src/resilience/single-flight-provider.spec.ts) |
| JSON logs with a request id; secrets, tax numbers, phones and emails are masked on the finished line | [`logging.spec.ts`](api/src/logging/logging.spec.ts), [`mask.spec.ts`](api/src/logging/mask.spec.ts) |
| The mock source can be broken on purpose | [`mock.provider.spec.ts`](api/src/providers/mock.provider.spec.ts), [break a source](#break-a-source) |

**Not there yet:** retries and circuit breaker, last-known data from Postgres when a source is down, webhook alerts, auth and roles, web UI, public demo. The database schema exists, but a lookup does not use it so far. An answer from the cache is not yet marked as such and carries no retrieval time. The order of work is in the [plan](docs/plan.md).

## Run locally

Requires Docker.

```bash
cp .env.example .env
cp api/.env.example api/.env   # use the same password as in .env
docker compose up
```

The API starts on <http://localhost:3000>, with Swagger at [`/docs`](http://localhost:3000/docs) and a database health check at [`/health`](http://localhost:3000/health).

## Try it

```bash
curl -i http://localhost:3000/companies/12345678                # a company
curl -i http://localhost:3000/companies/00000000                # 404: every source says there is none
curl -i http://localhost:3000/companies/99999999                # 502: the source cannot answer
curl -i "http://localhost:3000/companies/12345678?refresh=true" # skips the cache
```

The mock takes 200–500 ms to answer. Ask for the same company twice and the second answer comes from the cache in a few milliseconds; `responseTime` in the log shows it.

### Break a source

Set `MOCK_FAULT` in `api/.env`, run `docker compose up` again and ask for any company:

```bash
curl -i http://localhost:3000/companies/12345678
```

| `MOCK_FAULT`      | The mock source                               |
| ----------------- | --------------------------------------------- |
| `none` (default)  | works                                         |
| `slow`            | answers after 30 s, past the 5 s timeout      |
| `server_error`    | returns 503                                   |
| `forbidden`       | returns 403                                   |
| `empty`           | returns 200 without the expected data         |
| `expired_session` | returns 200 with a login page instead of data |

With the mock as the only source, every fault ends in `502 Bad Gateway`.

## Development

NestJS 12, Prisma 7, PostgreSQL 18, Node.js 22+. Run from `api/`:

```bash
npm ci
npm test            # unit tests, no database needed
npm run test:e2e    # needs the database: docker compose up -d db, then npm run db:deploy
npm run lint
npm run build
```

CI runs all of these and a secret scan on every pull request.
