# Nightly encrypted database backup, run as a Railway cron service.
# See docs/backup-restore-runbook.md.
FROM alpine:3.22 AS base

# Must be >= the Supabase server's major version. backup.sh checks this on every
# run and fails with a clear message if Supabase has moved ahead.
ARG PG_MAJOR=17

RUN apk add --no-cache \
      bash coreutils openssl ca-certificates age aws-cli \
      "postgresql${PG_MAJOR}-client"

WORKDIR /app
COPY lib.sh backup.sh restore.sh ./
RUN chmod 0755 backup.sh restore.sh

# Unit tests: docker build --target test ops/db-backup
FROM base AS test
RUN apk add --no-cache bats shellcheck
COPY test ./test
RUN chmod 0755 test/stubs/* \
  && shellcheck -x lib.sh backup.sh restore.sh test/stubs/* \
  && bats test

FROM base AS runner
RUN adduser -D -u 10001 backup
USER backup

# Railway does not stop a hung cron run, and it skips every later run while one
# is still active, so the job has to enforce its own time limit.
CMD ["timeout", "--kill-after=30", "1800", "/app/backup.sh"]
