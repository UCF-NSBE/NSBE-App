#!/usr/bin/env bash
# Shared helpers for backup.sh and restore.sh. Sourced, not executed.

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

die() {
  log "ERROR: $*" >&2
  exit 1
}

require_env() {
  local name
  for name in "$@"; do
    [[ -n "${!name:-}" ]] || die "$name is not set (or its Railway reference resolved to nothing)"
  done
}

urldecode() {
  local s=${1//\\/\\\\}
  printf '%b' "${s//%/\\x}"
}

# Turns a Postgres URL into PG* variables. This keeps the password out of
# process arguments, and drops Prisma-only query parameters (pgbouncer, schema,
# connection_limit, ...) that libpq rejects. Only sslmode is honoured.
# Errors never include the URL.
parse_db_url() {
  local url=$1 re query
  re='^postgres(ql)?://([^:/@]+):([^@/]*)@([^:/?@]+)(:([0-9]+))?/([^?]+)(\?(.*))?$'
  [[ $url =~ $re ]] || die "the database URL is not in the form postgresql://user:password@host:port/database (value not shown)"
  # urldecode runs in subshells, so BASH_REMATCH survives these lines.
  PGUSER=$(urldecode "${BASH_REMATCH[2]}")
  PGPASSWORD=$(urldecode "${BASH_REMATCH[3]}")
  PGHOST=${BASH_REMATCH[4]}
  PGPORT=${BASH_REMATCH[6]:-5432}
  PGDATABASE=$(urldecode "${BASH_REMATCH[7]}")
  query="&${BASH_REMATCH[9]}"
  PGSSLMODE=require
  [[ $query =~ \&sslmode=([a-z-]+) ]] && PGSSLMODE=${BASH_REMATCH[1]}

  # pg_dump needs one session. On Supabase's shared pooler, port 6543 is
  # transaction mode and 5432 on the same host is session mode.
  if [[ $PGHOST == *.pooler.supabase.com && $PGPORT == 6543 ]]; then
    log "source is the transaction pooler; using session mode (port 5432) instead"
    PGPORT=5432
  fi
  export PGUSER PGPASSWORD PGHOST PGPORT PGDATABASE PGSSLMODE
  export PGCONNECT_TIMEOUT=${PGCONNECT_TIMEOUT:-30}
}

# Filters stdin, hiding connection details that Postgres tools put in errors.
redact() {
  local line secret
  while IFS= read -r line || [[ -n $line ]]; do
    for secret in "${PGPASSWORD:-}" "${PGHOST:-}" "${PGUSER:-}" "${AWS_SECRET_ACCESS_KEY:-}" "${AWS_ACCESS_KEY_ID:-}"; do
      # "postgres" alone is a role name, not a secret, and hiding it garbles errors.
      [[ -n $secret && $secret != postgres ]] && line=${line//"$secret"/[redacted]}
    done
    printf '%s\n' "$line"
  done
}

# Runs a command and shows its stderr, redacted, only if it fails.
run() {
  local err rc=0
  err=$(mktemp "$WORK/err.XXXXXX")
  "$@" 2>"$err" || rc=$?
  ((rc == 0)) || redact <"$err" >&2
  rm -f "$err"
  return "$rc"
}

# Prints "table<TAB>rows" for every table in a custom-format dump. It reads all
# of the data, so it also proves that the archive is complete.
dump_row_counts() {
  pg_restore --data-only -f - "$1" | awk '
    !in_copy && /^COPY .* FROM stdin;$/ { t = $2; n = 0; in_copy = 1; next }
    in_copy && /^\\\.$/ { printf "%s\t%d\n", t, n; in_copy = 0; next }
    in_copy { n++ }
  '
}
