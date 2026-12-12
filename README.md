# Company Data Aggregator

A NestJS backend that will collect data about a company by its EDRPOU code (the Ukrainian company registry number) from several providers, with Redis caching and JWT auth. All demo data is fictional.

## Status

Work in progress.

- **Done:** environment validation, Postgres schema and migrations (Prisma), domain logic (expiry status, license deduplication).
- **Planned:** data providers, caching, the lookup API, auth, public deployment.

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
