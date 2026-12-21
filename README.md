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

## Development

Requires Node.js 22+. Run from `api/`:

```bash
npm ci
npm test            # unit tests, no database needed
npm run test:e2e    # needs the database: docker compose up -d db, then npm run db:deploy
npm run lint
```
