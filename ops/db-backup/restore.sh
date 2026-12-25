#!/usr/bin/env bash
# Restores an encrypted backup into an EMPTY database and compares row counts.
# It never drops or overwrites anything: a target that already has data is
# refused, and the restore is one transaction, so a failure leaves no changes.
#
#   RESTORE_TARGET_URL=postgresql://... \
#     restore.sh --target plain|supabase --identity KEYFILE --file BACKUP.dump.age
#
# plain     Any empty Postgres: restores all of public and auth.
# supabase  A new Supabase project, which already has its own auth tables:
#           restores public, plus the rows of auth.users and auth.identities.
set -euo pipefail
umask 077

# shellcheck source=lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

WORK=$(mktemp -d)
# shellcheck disable=SC2317,SC2329 # called by the trap
on_exit() {
  local rc=$?
  rm -rf "$WORK"
  ((rc == 0)) || log "RESTORE FAILED (exit $rc)" >&2
}
trap on_exit EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

target='' identity='' file=''
while (($#)); do
  (($# >= 2)) || die 'every option needs a value'
  case $1 in
    --target) target=$2 ;;
    --identity) identity=$2 ;;
    --file) file=$2 ;;
    *) die "unknown option: $1" ;;
  esac
  shift 2
done
[[ $target == plain || $target == supabase ]] || die '--target must be plain or supabase'
[[ -r $identity ]] || die '--identity must be a readable age private key file'
[[ -r $file ]] || die '--file must be a readable .dump.age file'
require_env RESTORE_TARGET_URL
parse_db_url "$RESTORE_TARGET_URL"
unset RESTORE_TARGET_URL

sql() { run psql -XAtq -v ON_ERROR_STOP=1 -c "$1"; }

dump="$WORK/db.dump"
run age -d -i "$identity" -o "$dump" "$file" || die 'could not decrypt: wrong key, or a damaged file'
run dump_row_counts "$dump" >"$WORK/expected" || die 'the decrypted dump cannot be read'
log "decrypted; the backup holds data for $(wc -l <"$WORK/expected") tables"

existing=$(sql "select count(*) from pg_class where relkind in ('r','p') and relnamespace = 'public'::regnamespace") ||
  die 'could not connect to the target database'
[[ $existing == 0 ]] || die "the target already has $existing table(s) in public. Restore into an empty database"
has_auth=$(sql "select to_regclass('auth.users') is not null")
if [[ $target == plain ]]; then
  [[ $has_auth == f ]] || die 'the target already has auth.users. For a Supabase project use --target supabase'
else
  [[ $has_auth == t ]] || die 'the target has no auth.users table, so it is not a Supabase project'
  users=$(sql 'select count(*) from auth.users')
  [[ $users == 0 ]] || die "the target already has $users auth user(s). Restore into a new project"
fi

# Both targets already have a public schema, so creating it again would fail.
pg_restore -l "$dump" |
  grep -vE ' (SCHEMA - public|COMMENT - SCHEMA public|ACL - SCHEMA public) |DEFAULT ACL .* supabase_admin$' >"$WORK/toc"

emit_sql() {
  if [[ $target == plain ]]; then
    # Row-level security policies name these Supabase roles.
    cat <<'SQL'
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN', r);
    END IF;
  END LOOP;
END $$;
SQL
    pg_restore --no-owner --no-acl -L "$WORK/toc" -f - "$dump"
  else
    # A new project grants its API roles full access to every new table. Clear
    # that first, so the only grants are the ones recorded in the backup.
    cat <<'SQL'
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated, service_role;
SQL
    # identities has a foreign key to users, so the order matters.
    pg_restore --no-owner --data-only -n auth -t users -f - "$dump"
    pg_restore --no-owner --data-only -n auth -t identities -f - "$dump"
    pg_restore --no-owner -n public -L "$WORK/toc" -f - "$dump"
  fi
}

emit_sql >"$WORK/restore.sql"
run psql -Xq -v ON_ERROR_STOP=1 --single-transaction -f "$WORK/restore.sql" >/dev/null ||
  die 'the restore failed and was rolled back'

log 'restored; comparing row counts with the backup'
mismatches=0
printf '%-34s %10s %10s\n' table backup restored
while IFS=$'\t' read -r table want; do
  if [[ $target == supabase && $table == auth.* && $table != auth.users && $table != auth.identities ]]; then
    ((want == 0)) || printf '%-34s %10s %10s\n' "$table" "$want" 'skipped'
    continue
  fi
  got=$(sql "select count(*) from $table")
  note=''
  [[ $got == "$want" ]] || { note='  MISMATCH'; mismatches=$((mismatches + 1)); }
  printf '%-34s %10s %10s%s\n' "$table" "$want" "$got" "$note"
done <"$WORK/expected"
((mismatches == 0)) || die "$mismatches table(s) do not match the backup"
log 'RESTORE OK'
