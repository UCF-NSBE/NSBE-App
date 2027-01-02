#!/usr/bin/env bats
# Unit tests for backup.sh. Postgres and S3 are stubs; age is real.
# Run: docker build --target test ops/db-backup

setup() {
  export STUB_DIR="$BATS_TEST_TMPDIR/stub"
  mkdir -p "$STUB_DIR/bucket"
  touch "$STUB_DIR/aws.log"
  export PATH="$BATS_TEST_DIRNAME/stubs:$PATH"
  export TMPDIR="$BATS_TEST_TMPDIR/tmp"
  mkdir -p "$TMPDIR"

  age-keygen -o "$BATS_TEST_TMPDIR/key" 2>/dev/null
  BACKUP_AGE_RECIPIENTS=$(age-keygen -y "$BATS_TEST_TMPDIR/key")
  export BACKUP_AGE_RECIPIENTS
  export BACKUP_SOURCE_URL='postgresql://postgres.projref:s3cr%40t%2Fpw@db.example.test:5432/postgres'
  export AWS_ENDPOINT_URL=https://s3.example.test AWS_S3_BUCKET_NAME=bucket
  export AWS_ACCESS_KEY_ID=AKIDSTUB AWS_SECRET_ACCESS_KEY=stubsecret

  export STUB_DUMP="$BATS_TEST_TMPDIR/dump.sql"
  printf '%s\n' 'COPY auth.users (id) FROM stdin;' u1 u2 '\.' \
    'COPY public."Member" (id) FROM stdin;' m1 m2 m3 '\.' \
    'COPY public."Event" (id) FROM stdin;' '\.' >"$STUB_DUMP"
}

backup() {
  run "$BATS_TEST_DIRNAME/../backup.sh"
  echo "$output" # shown by bats only when the test fails
}

# A failed run must exit non-zero, say why, upload nothing and leave no files.
assert_failed_without_upload() {
  [ "$status" -ne 0 ]
  [[ $output == *"$1"* ]]
  [[ $output == *'BACKUP FAILED'* ]]
  [[ $output != *'BACKUP OK'* ]]
  [ -z "$(find "$STUB_DIR/bucket" -type f)" ]
  [ -z "$(ls -A "$TMPDIR")" ]
}

put_backup() { # creates a backup taken $1 days ago and prints its name
  local name
  name="db-backups/nsbe-$(date -u -d "$1 days ago" +%Y%m%dT%H%M%SZ).dump.age"
  mkdir -p "$STUB_DIR/bucket/db-backups"
  touch "$STUB_DIR/bucket/$name"
  echo "$name"
}

@test "uploads one encrypted backup that decrypts to the original dump" {
  backup
  [ "$status" -eq 0 ]
  [[ $output == *'auth.users=2, public."Member"=3'* ]]
  [[ $output == *'BACKUP OK'* ]]
  file=$(find "$STUB_DIR/bucket" -type f)
  [[ $file =~ /db-backups/nsbe-[0-9]{8}T[0-9]{6}Z\.dump\.age$ ]]
  [ "$(grep -c Member "$file")" = 0 ]
  age -d -i "$BATS_TEST_TMPDIR/key" "$file" | cmp - "$STUB_DUMP"
  [ -z "$(ls -A "$TMPDIR")" ]
}

@test "every recipient can decrypt" {
  age-keygen -o "$BATS_TEST_TMPDIR/key2" 2>/dev/null
  export BACKUP_AGE_RECIPIENTS="$BACKUP_AGE_RECIPIENTS, $(age-keygen -y "$BATS_TEST_TMPDIR/key2")"
  backup
  [ "$status" -eq 0 ]
  file=$(find "$STUB_DIR/bucket" -type f)
  age -d -i "$BATS_TEST_TMPDIR/key" "$file" | cmp - "$STUB_DUMP"
  age -d -i "$BATS_TEST_TMPDIR/key2" "$file" | cmp - "$STUB_DUMP"
}

@test "dumps public and auth, without rows of live sessions" {
  backup
  [ "$status" -eq 0 ]
  for arg in --strict-names --schema=public --schema=auth \
    --exclude-table-data=auth.sessions --exclude-table-data=auth.refresh_tokens; do
    grep -qxF -- "$arg" "$STUB_DIR/pg_dump.args"
  done
  [ "$(grep -cE 'exclude-table-data=auth\.(users|identities)$' "$STUB_DIR/pg_dump.args")" = 0 ]
}

@test "decodes the URL and requires TLS by default" {
  backup
  [ "$(cat "$STUB_DIR/psql.env")" = 'db.example.test|5432|postgres.projref|s3cr@t/pw|postgres|require' ]
}

@test "moves the Supabase transaction pooler to session mode and drops Prisma parameters" {
  export BACKUP_SOURCE_URL='postgresql://u:p@region.pooler.supabase.com:6543/postgres?pgbouncer=true&connection_limit=1'
  backup
  [ "$status" -eq 0 ]
  [ "$(cat "$STUB_DIR/psql.env")" = 'region.pooler.supabase.com|5432|u|p|postgres|require' ]
}

@test "honours sslmode" {
  export BACKUP_SOURCE_URL='postgresql://u:p@h/db?schema=public&sslmode=verify-full'
  backup
  [ "$(cat "$STUB_DIR/psql.env")" = 'h|5432|u|p|db|verify-full' ]
}

@test "fails when a variable is missing" {
  for name in BACKUP_SOURCE_URL BACKUP_AGE_RECIPIENTS AWS_ENDPOINT_URL AWS_S3_BUCKET_NAME AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY; do
    run env "$name=" "$BATS_TEST_DIRNAME/../backup.sh"
    assert_failed_without_upload "$name is not set"
  done
}

@test "refuses a private key as recipient, without printing it" {
  BACKUP_AGE_RECIPIENTS=$(grep AGE-SECRET-KEY "$BATS_TEST_TMPDIR/key")
  backup
  assert_failed_without_upload 'contains a PRIVATE key'
  [[ $output != *AGE-SECRET-KEY* ]]
}

@test "refuses an invalid recipient" {
  export BACKUP_AGE_RECIPIENTS=age1notakey
  backup
  assert_failed_without_upload 'not a valid list of age public keys'
}

@test "a malformed URL is reported without its value" {
  export BACKUP_SOURCE_URL='mysql://root:hunter2@secret-host/db'
  backup
  assert_failed_without_upload 'not in the form postgresql://'
  [[ $output != *hunter2* && $output != *secret-host* ]]
}

@test "a connection failure prints no host, user or password" {
  export STUB_PSQL_FAIL=1
  backup
  assert_failed_without_upload 'could not connect to the source database'
  [[ $output == *'[redacted]'* ]]
  [[ $output != *db.example.test* && $output != *projref* && $output != *'s3cr@t'* ]]
}

@test "fails when the server is newer than pg_dump" {
  export STUB_SERVER_VERSION=180001
  backup
  assert_failed_without_upload 'pg_dump 17 is older than the server (Postgres 18)'
}

@test "a pg_dump failure uploads nothing, even with partial output" {
  export STUB_PG_DUMP_FAIL=1
  backup
  assert_failed_without_upload 'pg_dump failed'
  [[ $output != *db.example.test* ]]
}

@test "an empty dump uploads nothing" {
  : >"$STUB_DUMP"
  backup
  assert_failed_without_upload 'empty file'
}

@test "an unreadable dump uploads nothing" {
  export STUB_PG_RESTORE_FAIL=1
  backup
  assert_failed_without_upload 'cannot be read back'
}

@test "a dump with no members or no users uploads nothing" {
  printf '%s\n' 'COPY auth.users (id) FROM stdin;' u1 '\.' 'COPY public."Member" (id) FROM stdin;' '\.' >"$STUB_DUMP"
  backup
  assert_failed_without_upload 'no rows for public."Member"'
  printf '%s\n' 'COPY public."Member" (id) FROM stdin;' m1 '\.' >"$STUB_DUMP"
  backup
  assert_failed_without_upload 'no rows for auth.users'
}

@test "an upload failure fails the run and prunes nothing" {
  old=$(put_backup 90)
  export STUB_AWS_FAIL=put-object BACKUP_MIN_KEEP=1
  backup
  [ "$status" -ne 0 ]
  [[ $output == *'upload failed'* && $output != *AKIDSTUB* ]]
  [ -f "$STUB_DIR/bucket/$old" ]
}

@test "a stored object of the wrong size fails the run and prunes nothing" {
  old=$(put_backup 90)
  export STUB_STORED_SIZE=1 BACKUP_MIN_KEEP=1
  backup
  [ "$status" -ne 0 ]
  [[ $output == *'the stored object is 1 bytes'* ]]
  [ -f "$STUB_DIR/bucket/$old" ]
}

@test "prunes only this job's backups that are past retention" {
  old=$(put_backup 31)
  recent=$(put_backup 29)
  touch "$STUB_DIR/bucket/db-backups/nsbe-notes.txt" "$STUB_DIR/bucket/other"
  export BACKUP_MIN_KEEP=1
  backup
  [ "$status" -eq 0 ]
  [ ! -e "$STUB_DIR/bucket/$old" ]
  [ -f "$STUB_DIR/bucket/$recent" ]
  [ -f "$STUB_DIR/bucket/db-backups/nsbe-notes.txt" ]
  [ -f "$STUB_DIR/bucket/other" ]
  [[ $output == *'pruned 1 backup(s) older than 30 days; 2 kept'* ]]
}

@test "always keeps the newest BACKUP_MIN_KEEP backups, however old" {
  d90=$(put_backup 90)
  d80=$(put_backup 80)
  d70=$(put_backup 70)
  export BACKUP_MIN_KEEP=3
  backup
  [ "$status" -eq 0 ]
  [ ! -e "$STUB_DIR/bucket/$d90" ]
  [ -f "$STUB_DIR/bucket/$d80" ]
  [ -f "$STUB_DIR/bucket/$d70" ]
}

@test "a failed prune fails the run but says the new backup is safe" {
  put_backup 90
  export STUB_AWS_FAIL=delete-object BACKUP_MIN_KEEP=1
  backup
  [ "$status" -ne 0 ]
  [[ $output == *'the new backup was uploaded and is safe'* ]]
}

@test "rejects a retention of zero" {
  export BACKUP_RETENTION_DAYS=0
  backup
  assert_failed_without_upload 'BACKUP_RETENTION_DAYS'
}
