#!/usr/bin/env bash
# Builds and starts compose.prod.yaml from a clean state, with a local database and
# made-up secrets, checks it, and removes everything it created. It refuses a
# project which already exists. Usage: smoke-prod.sh [project]; WEB_PORT and
# SMOKE_SUBNET move it away from a taken port or network.
set -euo pipefail
cd "$(dirname "$0")/.."

project=${1:-cda-smoke-$$}
port=${WEB_PORT:-18080}
subnet=${SMOKE_SUBNET:-172.30.251.0/24}
gateway=${subnet%.*}.1
base="http://127.0.0.1:$port"
core=$project-api
plugin=$project-api-plugin

# The cleanup removes the project with its volumes, so it must be a new one.
label="label=com.docker.compose.project=$project"
if [ -n "$(docker ps -aq --filter "$label")$(docker volume ls -q --filter "$label")$(docker network ls -q --filter "$label")" ] ||
  docker volume inspect "${project}_pgdata" >/dev/null 2>&1 ||
  docker image inspect "$core" >/dev/null 2>&1; then
  echo "FAIL: the project $project already exists" >&2
  exit 1
fi

# A variable of the shell would win over the env file of this run.
unset $(grep -o '\${[A-Z_]*' compose.prod.yaml | tr -d '${') COMPOSE_PROFILES COMPOSE_ENV_FILES
tmp=$(mktemp -d)
export PROD_ENV_FILE="$tmp/env"

cat >"$PROD_ENV_FILE" <<EOF
API_IMAGE=$core
WEB_IMAGE=$project-web
WEB_PORT=$port
NETWORK_SUBNET=$subnet
POSTGRES_USER=smoke
POSTGRES_PASSWORD=smoke
POSTGRES_DB=smoke
DATABASE_URL=postgresql://smoke:smoke@db:5432/smoke?schema=public
JWT_SECRET=$(openssl rand -hex 32)
METRICS_TOKEN=$(openssl rand -hex 32)
RATE_LIMIT=5
RATE_LIMIT_WINDOW_SEC=600
EOF

files=(-f compose.prod.yaml)
compose() {
  docker compose -p "$project" --env-file "$PROD_ENV_FILE" "${files[@]}" --profile localdb "$@"
}
up() {
  compose up -d --wait --wait-timeout 180 "$@"
}

cleanup() {
  status=$?
  [ "$status" -eq 0 ] || compose logs --tail 50 || true
  compose down -v --remove-orphans >/dev/null 2>&1 || true
  docker image rm "$core" "$project-web" "$plugin" >/dev/null 2>&1 || true
  rm -rf "$tmp"
  exit "$status"
}
trap cleanup EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}
ok() {
  echo "ok: $*"
}
status_of() {
  curl -s -o /dev/null -w '%{http_code}' "$@"
}

compose build
up

[ "$(status_of "$base/api/health/live")" = 200 ] || fail 'health/live'
curl -sf "$base/api/health/ready" | grep -q '"database":{"status":"up"}' || fail 'health/ready'
ok 'health/live and health/ready are green from a clean state'

applied=$(compose exec -T db psql -U smoke -d smoke -Atc \
  'select count(*) from _prisma_migrations where finished_at is not null')
[ "$applied" = "$(find api/prisma/migrations -name migration.sql | wc -l)" ] || fail "migrations: $applied"
ok 'migrations applied at startup'

[ -z "$(docker port "$(compose ps -q api)")" ] || fail 'the api is published'
[ "$(docker port "$(compose ps -q web)")" = "8080/tcp -> 127.0.0.1:$port" ] || fail 'web is not on localhost only'
ok 'only web is published, on localhost'

for service in api web; do
  [ "$(compose exec -T "$service" id -u)" != 0 ] || fail "$service runs as root"
done
compose exec -T api sh -c 'test -z "$(find /app -name ".env*" -not -path "*/node_modules/*")"' ||
  fail 'an env file is in the image'
compose exec -T api sh -c '! test -e node_modules/jest && ! test -e src && ! test -e test' ||
  fail 'development files are in the image'
ok 'non-root, without env files and development files'

for path in / /login; do
  headers=$(curl -sfI "$base$path")
  for expected in \
    "content-security-policy: default-src 'self'; script-src 'self' https://accounts.google.com/gsi/client;" \
    'cross-origin-opener-policy: same-origin-allow-popups' \
    'referrer-policy: strict-origin-when-cross-origin' \
    'x-content-type-options: nosniff' \
    'cache-control: no-cache'; do
    grep -qiF "$expected" <<<"$headers" || fail "$path lacks $expected"
  done
done
curl -sfI -H 'Host: localhost' "$base/" | grep -qiF 'referrer-policy: no-referrer-when-downgrade' ||
  fail 'referrer policy on localhost'
missing=$(curl -sI "$base/assets/missing.js")
grep -q '^HTTP/1.1 404' <<<"$missing" || fail 'a missing asset is not 404'
if grep -qi immutable <<<"$missing"; then fail 'a missing asset is cached for a year'; fi
asset=$(curl -sf "$base/" | grep -o '/assets/[^"]*\.js')
curl -sfI "$base$asset" | grep -i immutable >/dev/null || fail 'a built asset is not cached'
ok 'page headers and the fallback to the page'

token=$(compose exec -T api node dist/auth/dev-token.js)
curl -sf -H "Authorization: Bearer $token" "$base/api/companies/12345678" | grep -q '"mock"' ||
  fail 'the proxy does not reach the API without the prefix'
[ "$(curl -sI "$base/api/health/live" | grep -ci '^content-security-policy:')" = 1 ] ||
  fail 'the headers of the API are doubled'
ok 'the proxy strips /api'

# Forged X-Forwarded-For: nobody is trusted to set it by default.
compose restart api >/dev/null 2>&1
up
for i in 1 2 3 4 5 6; do
  code=$(status_of -H "X-Forwarded-For: 198.51.100.$i" "$base/api/companies/12345678")
done
[ "$code" = 429 ] || fail "a forged X-Forwarded-For passes the limit ($code)"
ok 'a forged X-Forwarded-For does not pass the limit'

# A tunnel on the host connects from the gateway of the network and appends the
# address of its client to what the client has sent.
echo "REAL_IP_FROM=$gateway" >>"$PROD_ENV_FILE"
up
for i in 1 2 3 4 5 6; do
  code=$(status_of -H "X-Forwarded-For: 198.51.100.$i, 203.0.113.7" "$base/api/companies/12345678")
done
[ "$code" = 429 ] || fail "behind a tunnel a forged entry passes the limit ($code)"
[ "$(status_of -H 'X-Forwarded-For: 203.0.113.8' "$base/api/companies/12345678")" = 401 ] ||
  fail 'behind a tunnel clients share one limit'
ok 'behind a tunnel each client has its own limit'

start=$SECONDS
api=$(compose ps -q api)
compose stop api >/dev/null 2>&1
[ $((SECONDS - start)) -lt 8 ] || fail 'the api did not stop on SIGTERM'
[ "$(docker inspect -f '{{.State.ExitCode}}' "$api")" != 137 ] || fail 'the api was killed'
ok 'SIGTERM stops the api'

# A tax number in an address must not reach the logs of nginx.
[[ $(status_of --max-time 20 "$base/api/companies/1234567890") == 50[24] ]] || fail 'no gateway error without the api'
# Read in full first: `grep -q` in a pipe would end it early and pass a leak.
logs=$(compose logs web 2>&1)
[[ $logs != *1234567890* ]] || fail 'web logs a company code'
ok 'web does not log addresses'

# A private plugin, as the README describes it: an override file builds an image
# FROM the public one, which is rebuilt first and not changed (D-2).
cat >"$tmp/plugin.yaml" <<EOF
services:
  core:
    image: $core
    build: ./api
    scale: 0
  api:
    image: $plugin
    build:
      context: "$PWD/api/test/fixtures/plugin"
      dockerfile_inline: |
        FROM company-data-aggregator-api
        COPY . plugins/fixture/
      additional_contexts:
        company-data-aggregator-api: service:core
EOF
files+=(-f "$tmp/plugin.yaml")
cat >>"$PROD_ENV_FILE" <<EOF
PLUGINS=./plugins/fixture/index.mjs
PROVIDERS=mock,fixture-registry
RATE_LIMIT=100
EOF
up --build
# web may need some seconds to find the address of the new container.
curl -sf --retry 10 --retry-delay 2 --retry-all-errors -H "Authorization: Bearer $token" \
  "$base/api/companies/12345678" | grep -q '"fixture-registry"' ||
  fail 'the plugin source is not in the answer'
ok 'a plugin in a derived image is built and loaded by one command'
