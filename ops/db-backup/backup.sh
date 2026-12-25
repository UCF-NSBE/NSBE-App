#!/usr/bin/env bash
# Dumps the primary database, checks the dump, encrypts it and uploads it to a
# private bucket, then prunes old backups. Exits non-zero on any failure, and
# uploads only a dump that has passed every check.
#
# Setup, variables and restore steps: docs/backup-restore-runbook.md
set -euo pipefail
umask 077

# shellcheck source=lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

STEP='startup'
WORK=$(mktemp -d)

# shellcheck disable=SC2317,SC2329 # called by the trap
on_exit() {
  local rc=$?
  rm -rf "$WORK"
  ((rc == 0)) || log "BACKUP FAILED during: $STEP (exit $rc)" >&2
}
trap on_exit EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

# Live credentials or short-lived state. Leaving their rows out means a restore
# signs everyone out, and a leaked backup holds no usable sessions.
AUTH_TABLES_WITHOUT_DATA=(
  sessions refresh_tokens one_time_tokens flow_state audit_log_entries
  mfa_amr_claims mfa_challenges saml_relay_states webauthn_challenges
  oauth_authorizations oauth_client_states
)

# An empty one of these means the wrong or a broken source, not a valid backup.
TABLES_THAT_MUST_HAVE_ROWS=('public."Member"' 'auth.users')

s3() { run aws s3api "$@" --bucket "$AWS_S3_BUCKET_NAME"; }

STEP='configuration'
require_env BACKUP_SOURCE_URL BACKUP_AGE_RECIPIENTS \
  AWS_ENDPOINT_URL AWS_S3_BUCKET_NAME AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY
retention_days=${BACKUP_RETENTION_DAYS:-30}
min_keep=${BACKUP_MIN_KEEP:-7}
prefix=${BACKUP_PREFIX:-db-backups}
[[ $retention_days =~ ^[1-9][0-9]*$ ]] || die 'BACKUP_RETENTION_DAYS must be a positive whole number'
[[ $min_keep =~ ^[1-9][0-9]*$ ]] || die 'BACKUP_MIN_KEEP must be a positive whole number'

[[ $BACKUP_AGE_RECIPIENTS != *AGE-SECRET-KEY* ]] ||
  die 'BACKUP_AGE_RECIPIENTS contains a PRIVATE key. Remove it, treat that key as leaked and generate a new pair'
tr -s ', ' '\n' <<<"$BACKUP_AGE_RECIPIENTS" | sed '/^$/d' >"$WORK/recipients"
run age -R "$WORK/recipients" -o /dev/null </dev/null ||
  die 'BACKUP_AGE_RECIPIENTS is not a valid list of age public keys'

export AWS_DEFAULT_REGION=${AWS_DEFAULT_REGION:-auto}
export AWS_CONFIG_FILE="$WORK/aws-config" AWS_PAGER='' AWS_EC2_METADATA_DISABLED=true
# Not every S3-compatible store accepts the CLI's newer default checksums. The
# upload sends Content-MD5 instead, which the server verifies.
export AWS_REQUEST_CHECKSUM_CALCULATION=when_required AWS_RESPONSE_CHECKSUM_VALIDATION=when_required
printf '[default]\ns3 =\n  addressing_style = %s\n' "${S3_ADDRESSING_STYLE:-virtual}" >"$AWS_CONFIG_FILE"

parse_db_url "$BACKUP_SOURCE_URL"
unset BACKUP_SOURCE_URL

STEP='connecting to the source database'
server_num=$(run psql -XAtqc 'show server_version_num') || die 'could not connect to the source database'
[[ $server_num =~ ^[0-9]+$ ]] || die 'could not read the server version'
client_version=$(pg_dump --version)
[[ $client_version =~ \ ([0-9]+) ]] || die 'could not read the pg_dump version'
client_major=${BASH_REMATCH[1]}
server_major=$((server_num / 10000))
((client_major >= server_major)) ||
  die "pg_dump $client_major is older than the server (Postgres $server_major). Raise PG_MAJOR in ops/db-backup/Dockerfile"
log "source is Postgres $server_major, pg_dump is $client_major"

STEP='dumping'
dump="$WORK/db.dump"
exclude=()
for table in "${AUTH_TABLES_WITHOUT_DATA[@]}"; do exclude+=("--exclude-table-data=auth.$table"); done
# --strict-names: fail if either schema is missing, for example when the source
# is the Railway mirror, which has no auth schema.
run pg_dump --format=custom --no-password --lock-wait-timeout=60000 --strict-names \
  --schema=public --schema=auth "${exclude[@]}" --file="$dump" || die 'pg_dump failed'

STEP='checking the dump'
[[ -s $dump ]] || die 'pg_dump produced an empty file'
run dump_row_counts "$dump" >"$WORK/counts" || die 'the dump cannot be read back'
for table in "${TABLES_THAT_MUST_HAVE_ROWS[@]}"; do
  rows=$(awk -F'\t' -v t="$table" '$1 == t { print $2 }' "$WORK/counts")
  ((${rows:-0} > 0)) || die "the dump has no rows for $table"
done
log "dump checked: $(awk -F'\t' '$2 > 0 { printf "%s%s=%d", s, $1, $2; s = ", " }' "$WORK/counts")"

STEP='encrypting'
encrypted="$WORK/db.dump.age"
run age -R "$WORK/recipients" -o "$encrypted" "$dump" || die 'encryption failed'
dump_size=$(stat -c %s "$dump")
size=$(stat -c %s "$encrypted")
((size > dump_size)) || die 'the encrypted file is smaller than the dump'
rm -f "$dump"

STEP='uploading'
key="$prefix/nsbe-$(date -u +%Y%m%dT%H%M%SZ).dump.age"
md5=$(openssl md5 -binary "$encrypted" | base64)
s3 put-object --key "$key" --body "$encrypted" --content-md5 "$md5" >/dev/null || die 'upload failed'
stored=$(s3 head-object --key "$key" --query ContentLength --output text) || die 'could not confirm the upload'
[[ $stored == "$size" ]] || die "the stored object is $stored bytes, expected $size"
log "uploaded $key ($size bytes, encrypted)"

# Runs only after a confirmed upload, so a job that keeps failing never removes
# the last good backups. A bucket lifecycle rule would.
STEP='pruning old backups (the new backup was uploaded and is safe)'
cutoff=$(date -u -d "@$(($(date +%s) - retention_days * 86400))" +%Y%m%dT%H%M%SZ)
s3 list-objects-v2 --prefix "$prefix/nsbe-" --query 'Contents[].Key' --output text >"$WORK/keys" ||
  die 'could not list backups'
# Timestamps in the names sort as text. Anything not named by this job is ignored.
tr '\t' '\n' <"$WORK/keys" | { grep -E '/nsbe-[0-9]{8}T[0-9]{6}Z\.dump\.age$' || true; } | sort -r >"$WORK/sorted"
pruned=0
while IFS= read -r old; do
  stamp=${old##*/nsbe-}
  stamp=${stamp%.dump.age}
  [[ $stamp < $cutoff ]] || continue
  s3 delete-object --key "$old" >/dev/null || die "could not delete $old"
  pruned=$((pruned + 1))
done < <(tail -n "+$((min_keep + 1))" "$WORK/sorted")
log "pruned $pruned backup(s) older than $retention_days days; $(($(wc -l <"$WORK/sorted") - pruned)) kept"

log 'BACKUP OK'
