#!/usr/bin/env bash
# Sobe um Postgres descartável, aplica as migrations e roda tests/isolamento_lojas.sql.
# Uso: PGBIN=/usr/lib/postgresql/16/bin tests/isolamento_lojas.sh [até_esta_migration]
set -euo pipefail
cd "$(dirname "$0")/.."
BIN="${PGBIN:-$(pg_config --bindir)}"
DIR="$(mktemp -d)"
trap '"$BIN/pg_ctl" -D "$DIR/db" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$DIR"' EXIT
"$BIN/initdb" -D "$DIR/db" -U postgres -A trust >/dev/null
"$BIN/pg_ctl" -D "$DIR/db" -o "-c listen_addresses='' -k $DIR" -w start >/dev/null
export PGOPTIONS="-c client_min_messages=warning"
PSQL=("$BIN/psql" -h "$DIR" -U postgres -q -v ON_ERROR_STOP=1)
"${PSQL[@]}" <<'SQL'
create role anon; create role authenticated; create role service_role bypassrls;
create schema auth;
create table auth.users(id uuid primary key, email text);
create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb $$;
create function auth.uid() returns uuid language sql stable as $$ select (auth.jwt()->>'sub')::uuid $$;
create function auth.role() returns text language sql stable as $$ select auth.jwt()->>'role' $$;
grant usage on schema auth, public to anon, authenticated, service_role;
grant execute on all functions in schema auth to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
SQL
for f in supabase/migrations/*.sql; do
  [[ -n "${1:-}" && "$(basename "$f")" > "$1" ]] && break
  "${PSQL[@]}" -f "$f" >/dev/null
done
PGOPTIONS="-c client_min_messages=notice" "${PSQL[@]}" -f tests/isolamento_lojas.sql >/dev/null
echo "Isolamento entre lojas: tudo certo."
