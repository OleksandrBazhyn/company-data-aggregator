# Company Data Aggregator

Company data collected by registry code from several sources whose data is good but whose availability is not. The point of the project is what happens when a source is slow, down or lying: caching, last-known data marked as such, circuit breaking and alerts. All demo data is fictional.

## Status

Work in progress.

- **Done:** environment validation, Postgres schema and migrations (Prisma), domain logic (expiry status, license deduplication, certificate enrichment), provider interface with a mock provider, `GET /companies/:edrpou`, health check, Swagger.
- **Planned:** resilience layer, webhook alerts, auth and roles, web UI, public demo. See the [plan](docs/plan.md) and [decisions](docs/decisions.md) (in Ukrainian).

## Run locally

Requires Docker.

```bash
cp .env.example .env
cp api/.env.example api/.env   # use the same password as in .env
docker compose up
```

The API starts on <http://localhost:3000>.

### Break a source

Set `MOCK_FAULT` in `api/.env`, run `docker compose up` again and ask for any company:

```bash
curl -i http://localhost:3000/companies/12345678
```

| `MOCK_FAULT`      | The mock source                                  |
| ----------------- | ------------------------------------------------ |
| `none` (default)  | works                                            |
| `slow`            | answers after 30 s, past the 5 s timeout         |
| `server_error`    | returns 503                                      |
| `forbidden`       | returns 403                                      |
| `empty`           | returns 200 without the expected data            |
| `expired_session` | returns 200 with a login page instead of data    |

With the mock as the only source, every fault ends in `502 Bad Gateway`.

## Development

Requires Node.js 22+. Run from `api/`:

```bash
npm ci
npm test            # unit tests, no database needed
npm run test:e2e    # needs the database: docker compose up -d db, then npm run db:deploy
npm run lint
```
