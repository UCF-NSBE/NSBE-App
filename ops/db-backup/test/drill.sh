#!/usr/bin/env bash
# End-to-end restore drill with synthetic data. Needs Docker and Node (npx).
#
#   bash ops/db-backup/test/drill.sh
#
# Runs the real backup job against a throwaway Supabase Postgres, with MinIO as
# the bucket, then restores the encrypted object into a plain Postgres and into
# a second, empty Supabase Postgres, and compares the results. Everything runs
# in uniquely named containers with no host volumes, and is removed at the end.
set -euo pipefail
export MSYS_NO_PATHCONV=1 # Git Bash on Windows: leave container paths alone
cd "$(dirname "${BASH_SOURCE[0]}")/.."

SUPABASE_IMAGE=supabase/postgres:17.6.1.044
AUTH_IMAGE=supabase/gotrue:v2.186.0
PLAIN_IMAGE=postgres:17-alpine
MINIO_IMAGE=minio/minio:RELEASE.2024-06-13T22-53-53Z
IMAGE=nsbe-db-backup-drill

id="nsbe-drill-$$-$RANDOM"
pass=drill-only
containers=(src dst plain minio auth-src auth-dst box)
tmp=$(mktemp -d)
cleanup() {
  docker rm -f -v "${containers[@]/#/$id-}" >/dev/null 2>&1 || true
  docker network rm "$id" >/dev/null 2>&1 || true
  rm -r "$tmp"
}
trap cleanup EXIT

step() { printf '\n== %s\n' "$*"; }
fail() { echo "DRILL FAILED: $*" >&2; exit 1; }
start() { local name=$1; shift; docker run -d --rm --name "$id-$name" --network "$id" --network-alias "$name" "$@" >/dev/null; }
wait_for() { local end=$((SECONDS + 60)); while ((SECONDS < end)); do "$@" >/dev/null 2>&1 && return; sleep 1; done; fail "timed out: ${*: -1}"; }
box() { docker exec -i "$id-box" "$@"; }
query() { box psql -XAtq -v ON_ERROR_STOP=1 "$1" -c "$2" </dev/null; }
s3() { box aws s3api "$@" --bucket backups; }

url() { echo "postgresql://postgres:$pass@$1:5432/${2:-postgres}?sslmode=disable"; }
SRC=$(url src) DST=$(url dst) PLAIN=$(url plain)
s3_env=(-e AWS_ENDPOINT_URL=http://minio:9000 -e AWS_S3_BUCKET_NAME=backups -e AWS_ACCESS_KEY_ID=drill
  -e AWS_SECRET_ACCESS_KEY=drill-only-secret -e AWS_DEFAULT_REGION=us-east-1 -e S3_ADDRESSING_STYLE=path)

backup() { # source URL
  docker run --rm --network "$id" "${s3_env[@]}" -e BACKUP_SOURCE_URL="$1" -e BACKUP_AGE_RECIPIENTS="$recipient" "$IMAGE"
}
restore() { # target URL, target kind, key file, backup file
  docker exec -e RESTORE_TARGET_URL="$1" "$id-box" /app/restore.sh --target "$2" --identity "$3" --file "$4"
}
expect_failure() { # expected message, command...
  local want=$1 out; shift
  if out=$("$@" 2>&1); then fail "this should have failed: $want"; fi
  [[ $out == *"$want"* ]] || fail "expected '$want', got: $out"
  echo "ok: refused with '$want'"
}
wait_all() { local job; for job in "${jobs[@]}"; do wait "$job"; done; jobs=(); }
jobs=()

# One line per table: name, row count and a hash of every row.
fingerprint() { # URL, tables...
  local db=$1 table sql=''; shift
  for table in "$@"; do
    sql+="${sql:+ union all }select '$table', count(*), md5(coalesce(string_agg(t::text, '|' order by t::text), '')) from $table t"
  done
  query "$db" "$sql"
}
PUBLIC_TABLES=('public."Member"' 'public."Event"' 'public."Attendance"' 'public."OAuthAccount"'
  public.friendships public.event_interests 'public."PointEntry"')
ALL_TABLES=(auth.users auth.identities "${PUBLIC_TABLES[@]}")
assert_same() { # label, expected, actual
  [[ $2 == "$3" ]] || { diff <(echo "$2") <(echo "$3") >&2 || true; fail "$1 differs from the source"; }
  echo "ok: $1 matches the source"
}

step 'Building the image and generating the schema'
docker build -q -t "$IMAGE" . >/dev/null &
build=$!
cp ../../backend/prisma/schema.prisma "$tmp/"
(cd "$tmp" && npx --yes prisma@6.19.3 migrate diff --from-empty --to-schema-datamodel schema.prisma --script 2>/dev/null) >"$tmp/schema.sql"
wait "$build"

step 'Starting throwaway containers'
docker network create "$id" >/dev/null
start src -e POSTGRES_PASSWORD="$pass" "$SUPABASE_IMAGE"
start dst -e POSTGRES_PASSWORD="$pass" "$SUPABASE_IMAGE"
start plain -e POSTGRES_PASSWORD="$pass" "$PLAIN_IMAGE"
start minio -e MINIO_ROOT_USER=drill -e MINIO_ROOT_PASSWORD=drill-only-secret "$MINIO_IMAGE" server /data
start box "${s3_env[@]}" "$IMAGE" sleep 3600
for db in "$SRC" "$DST" "$PLAIN"; do wait_for query "$db" 'select 1' & jobs+=($!); done
wait_all
for db in src dst; do
  # The image leaves the Auth server's database role without a password.
  docker exec -e PGPASSWORD="$pass" "$id-$db" psql -qX -h localhost -U supabase_admin -d postgres \
    -c "alter role supabase_auth_admin password '$pass'"
  start "auth-$db" -e API_EXTERNAL_URL=http://localhost -e GOTRUE_SITE_URL=http://localhost \
    -e GOTRUE_API_HOST=0.0.0.0 -e PORT=9999 -e GOTRUE_DB_DRIVER=postgres \
    -e GOTRUE_DB_DATABASE_URL="postgres://supabase_auth_admin:$pass@$db:5432/postgres" \
    -e GOTRUE_JWT_SECRET="drill-only-jwt-secret-for-$db-0123456789" \
    -e GOTRUE_EXTERNAL_EMAIL_ENABLED=true -e GOTRUE_MAILER_AUTOCONFIRM=true "$AUTH_IMAGE"
done
for db in src dst; do wait_for box wget -T 3 -qO- "http://auth-$db:9999/health" & jobs+=($!); done
wait_all
s3 create-bucket >/dev/null

auth_post() { # server, path, email, password
  box wget -qO- --header 'Content-Type: application/json' \
    --post-data "{\"email\":\"$3\",\"password\":\"$4\"}" "http://auth-$1:9999/$2"
}

step 'Creating synthetic data'
box psql -Xq -v ON_ERROR_STOP=1 --single-transaction "$SRC" <"$tmp/schema.sql"
for n in 1 2 3; do auth_post src signup "member$n@example.test" "drill-password-$n" >/dev/null & jobs+=($!); done
wait_all
box psql -Xq -v ON_ERROR_STOP=1 --single-transaction "$SRC" <<'SQL'
-- Three members own real logins, the rest are padding.
INSERT INTO "Member" (id, email, "firstName", bio, "updatedAt")
  SELECT id::text, email, 'Synthetic', E'tab\there, newline\nhere, back\\slash, "quotes", emoji 🎓', now() FROM auth.users;
INSERT INTO "Member" (id, email, "updatedAt")
  SELECT 'pad-' || n, 'pad' || n || '@example.test', now() FROM generate_series(1, 197) n;
INSERT INTO "Event" (id, name, category, semester, "startTime", "endTime", "qrSecret")
  SELECT 'event-' || n, 'Event ' || n, 'GBM', 'Fall 2026', now(), now() + interval '1 hour', md5(n::text) FROM generate_series(1, 20) n;
INSERT INTO "Attendance" (id, "memberId", "eventId")
  SELECT m.id || '/' || e.id, m.id, e.id FROM "Member" m CROSS JOIN "Event" e;
INSERT INTO "OAuthAccount" (id, "userId", provider, "providerUserId", "updatedAt")
  SELECT 'oauth-' || id, id, 'google', id, now() FROM "Member" WHERE id LIKE 'pad-%';
INSERT INTO friendships (id, "userId", "friendId", "requesterId", "updatedAt")
  SELECT 'friend-' || n, 'pad-' || n, 'pad-' || n + 1, 'pad-' || n, now() FROM generate_series(1, 50) n;
INSERT INTO event_interests (id, "memberId", "eventId", "updatedAt")
  SELECT 'interest-' || n, 'pad-' || n, 'event-1', now() FROM generate_series(1, 30) n;
INSERT INTO "PointEntry" (id, "memberId", "pointTypeKey", points, semester, "awardedById")
  SELECT 'points-' || n, 'pad-' || n, 'manual', n, 'Fall 2026', 'pad-1' FROM generate_series(1, 40) n;
-- Permissions that a restore must not loosen.
ALTER TABLE "Member" ENABLE ROW LEVEL SECURITY;
CREATE POLICY own_row ON "Member" FOR SELECT TO authenticated USING (id = auth.uid()::text);
REVOKE ALL ON "Event" FROM anon, authenticated;
SQL
source_rows=$(fingerprint "$SRC" "${ALL_TABLES[@]}")
echo "$source_rows" | cut -d'|' -f1,2
sessions=$(query "$SRC" 'select count(*) from auth.sessions')
((sessions > 0)) || fail 'the source should have live sessions'

box age-keygen -o /tmp/key 2>/dev/null
box age-keygen -o /tmp/wrong-key 2>/dev/null
recipient=$(box age-keygen -y /tmp/key)

step 'Running the backup job'
backup "$SRC"
object=$(s3 list-objects-v2 --query 'Contents[].Key' --output text)
s3 get-object --key "$object" /tmp/backup.dump.age >/dev/null
[[ $(box head -c 21 /tmp/backup.dump.age) == age-encryption.org/v1 ]] || fail 'the stored object is not age-encrypted'
echo 'ok: the stored object is age-encrypted'

step 'Failure cases'
query "$PLAIN" 'create database no_auth'
box sh -c 'head -c 20000 /tmp/backup.dump.age >/tmp/cut.dump.age'
expect_failure 'no matching schemas were found' backup "$(url plain no_auth)" & jobs+=($!)
expect_failure 'could not connect to the source database' backup "$(url nowhere)" & jobs+=($!)
expect_failure 'could not decrypt' restore "$PLAIN" plain /tmp/wrong-key /tmp/backup.dump.age & jobs+=($!)
expect_failure 'could not decrypt' restore "$PLAIN" plain /tmp/key /tmp/cut.dump.age & jobs+=($!)
expect_failure 'so it is not a Supabase project' restore "$PLAIN" supabase /tmp/key /tmp/backup.dump.age & jobs+=($!)
expect_failure 'Restore into an empty database' restore "$SRC" supabase /tmp/key /tmp/backup.dump.age & jobs+=($!)
wait_all
[[ $(s3 list-objects-v2 --query 'length(Contents)') == 1 ]] || fail 'a failed run changed the bucket'
echo 'ok: failed runs stored nothing'

step 'Restoring into plain Postgres'
restore "$PLAIN" plain /tmp/key /tmp/backup.dump.age
assert_same 'plain Postgres: every row' "$source_rows" "$(fingerprint "$PLAIN" "${ALL_TABLES[@]}")"
[[ $(query "$PLAIN" 'select count(*) from auth.sessions') == 0 ]] || fail 'sessions were backed up'
echo "ok: the source's $sessions live sessions are not in the backup"

step 'Restoring into a new Supabase project'
restore "$DST" supabase /tmp/key /tmp/backup.dump.age
assert_same 'Supabase: every row' "$source_rows" "$(fingerprint "$DST" "${ALL_TABLES[@]}")"
security="select relname, relrowsecurity, (select string_agg(a::text, ',' order by a::text) from unnest(relacl) a)
  from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' order by 1"
assert_same 'Supabase: grants and row-level security setup' "$(query "$SRC" "$security")" "$(query "$DST" "$security")"
login=$(auth_post dst 'token?grant_type=password' member1@example.test drill-password-1)
[[ $login == *access_token* ]] || fail 'a member cannot sign in to the restored project'
echo 'ok: a member signs in to the restored project with their old password'
if auth_post dst 'token?grant_type=password' member1@example.test wrong >/dev/null 2>&1; then fail 'a wrong password was accepted'; fi
echo 'ok: a wrong password is refused'

step 'Recovering rows lost to a bad delete'
query "$SRC" 'delete from "Attendance"'
query "$SRC" "delete from \"Member\" where email = 'member2@example.test'"
query "$SRC" "delete from auth.users where email = 'member2@example.test'"
echo "after the delete, members|attendances|logins: $(query "$SRC" 'select (select count(*) from "Member"), (select count(*) from "Attendance"), (select count(*) from auth.users)')"
box sh -c "pg_dump '$PLAIN' --data-only --column-inserts --on-conflict-do-nothing --table=auth.users --table=auth.identities >/tmp/auth.sql
  pg_dump '$PLAIN' --data-only --column-inserts --on-conflict-do-nothing --schema=public >/tmp/public.sql
  psql -Xq -v ON_ERROR_STOP=1 --single-transaction -f /tmp/auth.sql -f /tmp/public.sql '$SRC'" >/dev/null
assert_same 'the repaired source: every row' "$source_rows" "$(fingerprint "$SRC" "${ALL_TABLES[@]}")"

printf '\nDRILL OK in %ss\n' "$SECONDS"
