# Database backups and restore runbook (NSB-65)

A nightly job dumps the primary database, encrypts the dump and stores it in a private Railway bucket. This page covers what is in a backup, how to restore one, and how to set the job up.

> The job is **not running until the [provisioning steps](#provisioning-steps-after-merge) are done.**

| | Railway mirror | Nightly backup |
|---|---|---|
| What | Live copy of the app tables | Encrypted `pg_dump`, one file per night |
| Follows deletes | Yes, within minutes | No |
| Use it when | Supabase Postgres is down | Data was deleted or corrupted, or the Supabase project is lost |
| Logins (`auth` schema) | No | Yes |
| Docs | [database-primary-backup.md](database-primary-backup.md) | This page |

You can lose up to 24 hours of changes: everything since the last nightly run.

## What a backup contains

- **All of `public`:** every app table, with its indexes, constraints, grants and row-level security policies.
- **`auth`, minus live sessions:** users, password hashes and linked identities. Sessions, refresh tokens, one-time tokens and the auth audit log are left out, so after a full restore everyone signs in again with their existing password or provider.

**Not in a backup:**

- **Profile photos.** The files are in the Supabase Storage bucket `profile-photos`, and a database dump cannot hold them. Losing the Supabase project loses the photos. `Member.photoUrl` would still point at the old project, so members would need to upload again.
- **Supabase project settings:** auth providers, email templates, redirect URLs, JWT settings, storage buckets and policies.
- **Railway and Vercel variables.**

Files are named `db-backups/nsbe-<UTC time>.dump.age` and encrypted with [age](https://age-encryption.org) public keys. The job never holds a private key, so access to the bucket alone is not enough to read a backup. **Without a private key, no backup can be read by anyone.**

## Restore

You need a private key file, Docker, and the [Railway CLI](https://docs.railway.com/cli) and AWS CLI to download. Use a trusted machine: the decrypted data is every member's personal information.

Run these in one bash session. In Git Bash on Windows, first run `export MSYS_NO_PATHCONV=1` and use `$(pwd -W)` in place of `$PWD`.

### 1. Download a backup

`railway run` passes the bucket credentials to the command without showing them.

```bash
mkdir -p ~/nsbe-restore && cd ~/nsbe-restore   # keep backups out of the repository
railway link                                   # choose the project, then production

railway run --service db-backup -- sh -c 'aws s3 ls "s3://$AWS_S3_BUCKET_NAME/db-backups/"'
railway run --service db-backup -- sh -c 'aws s3 cp "s3://$AWS_S3_BUCKET_NAME/db-backups/<file>" backup.dump.age'
```

After a bad delete, pick the last backup from **before** it. Copy your private key file into the same folder as `key.txt`.

### 2. Restore into a local throwaway database

Always do this first. It proves that the file is good, and it is the source for a partial recovery. Never use the shared dev project: other developers can read it.

```bash
docker build -t nsbe-db-backup <repository>/ops/db-backup
docker network create nsbe-restore
docker run -d --rm --name nsbe-restore-db --network nsbe-restore -e POSTGRES_PASSWORD=local postgres:17-alpine
sleep 10

docker run --rm --network nsbe-restore --user root -v "$PWD:/work:ro" \
  -e RESTORE_TARGET_URL='postgresql://postgres:local@nsbe-restore-db:5432/postgres?sslmode=disable' \
  nsbe-db-backup /app/restore.sh --target plain --identity /work/key.txt --file /work/backup.dump.age
```

The script prints each table's row count in the backup and after the restore, and ends with `RESTORE OK`. It refuses a database that already has tables, and any error rolls everything back.

Look around with `docker exec -it nsbe-restore-db psql -U postgres`.

### 3a. Recover rows after a bad delete

This copies missing rows back from the local restore. Rows that still exist are left alone, including any changes made since the backup.

It also brings back anything deleted **on purpose** since the backup, so list only the tables you need and read the files before applying them.

```bash
# Only if logins were deleted too:
docker exec nsbe-restore-db pg_dump -U postgres --data-only --column-inserts --on-conflict-do-nothing \
  --table=auth.users --table=auth.identities postgres > auth.sql

docker exec nsbe-restore-db pg_dump -U postgres --data-only --column-inserts --on-conflict-do-nothing \
  --table='public."Member"' --table='public."Attendance"' postgres > public.sql
```

A row also needs the rows it points to: restoring `Attendance` needs its `Member` and `Event`. If one is missing, the whole change is refused and nothing is applied.

Before applying to production, get a second person to check the files, and run the backup job once so that the current state is saved. Then, in one transaction:

```bash
read -rs PROD_URL && export PROD_URL   # paste the session pooler URL (port 5432); it is not shown
docker run --rm -e PROD_URL -v "$PWD:/work:ro" --user root nsbe-db-backup \
  sh -c 'psql "$PROD_URL" -X -v ON_ERROR_STOP=1 --single-transaction -f /work/auth.sql -f /work/public.sql'
unset PROD_URL
```

Drop `-f /work/auth.sql` if you did not make that file. The API caches some data for a few minutes, so allow time or restart it.

### 3b. Rebuild after losing the Supabase project

1. Create a new Supabase project on the same Postgres major version. Do not run `prisma db push`: the backup contains the tables.
2. Restore into it, using its **session pooler** URL (port 5432):

   ```bash
   read -rs RESTORE_TARGET_URL && export RESTORE_TARGET_URL
   docker run --rm --user root -v "$PWD:/work:ro" -e RESTORE_TARGET_URL \
     nsbe-db-backup /app/restore.sh --target supabase --identity /work/key.txt --file /work/backup.dump.age
   unset RESTORE_TARGET_URL
   ```

3. Set up what the backup does not hold: auth providers, redirect URLs, email templates, and the `profile-photos` bucket.
4. Update the backend's `DATABASE_URL`, `DIRECT_URL`, `SUPABASE_URL`, `SUPABASE_JWT_SECRET` and `SUPABASE_SERVICE_ROLE_KEY`, and the frontend's `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY`. All must come from the new project.
5. Redeploy both, sign in as a real member, and check events and attendance.

This mode restores `auth.users` and `auth.identities`. If the chapter later uses MFA or SSO, members would have to enrol again; the script marks those tables as `skipped`.

### 4. Clean up

```bash
docker stop nsbe-restore-db && docker network rm nsbe-restore
rm -f backup.dump.age key.txt auth.sql public.sql   # keep the original key where it is stored
```

## Restore drills

- **Synthetic, any time:** `bash ops/db-backup/test/drill.sh` runs the whole path in throwaway containers, from the job through an encrypted object to both kinds of restore, a login check and a bad-delete recovery. It takes about three minutes.
- **Real backup, every semester and after a Postgres upgrade:** do steps 1, 2 and 4 with the latest production backup, on a local machine only. Check that the newest events are there, then record it here.

| Date | Backup | Who | Result |
|---|---|---|---|
| | | | |

## When the job fails

The last log line names the step: `BACKUP FAILED during: <step>`. A failed run never uploads a partial backup, and old backups are only deleted after a new one is safely stored.

| Message | Fix |
|---|---|
| `could not connect to the source database` | If the source is the direct host (`db.<ref>.supabase.co`), it is IPv6-only: use the pooler URL. Otherwise check for a changed password. |
| `pg_dump N is older than the server` | Raise `PG_MAJOR` in `ops/db-backup/Dockerfile`, and use the same version in step 2. |
| `no matching schemas were found` | The source is not Supabase, for example the Railway mirror. |
| `the dump has no rows for ...` | The source is empty or wrong. Find out why before anything else. |
| `upload failed` | Check the bucket variables. Older buckets need `S3_ADDRESSING_STYLE=path`; the bucket's Credentials tab says which style it uses. |
| Stops with no final line (exit code 124) | The run passed its 30-minute limit. |

`GET /api/health/db` does **not** show whether backups work. Its `backup.configured` only says whether the API has a valid `BACKUP_DATABASE_URL`, which is the live mirror's target.

## Provisioning steps after merge

Do these in the Railway **production** environment, once this code is on `main`.

1. **Keys.** Each key holder runs `age-keygen -o nsbe-backup-key.txt` on their own machine, stores the file in a password manager, and shares only the `age1...` public key. Use at least two people, so one departure does not make every backup unreadable.
2. **Bucket.** Create a bucket named `db-backups`. Do not add a lifecycle rule: the job prunes old files itself, and a rule would go on deleting after the job stopped working.
3. **Service.** Create a service named `db-backup` from this repository, with these settings, **before its first deploy**:

   | Setting | Value |
   |---|---|
   | Branch | `main` |
   | Root directory | `/ops/db-backup` |
   | Config file path | `/ops/db-backup/railway.json` |
   | Builder | Dockerfile |
   | Start command | Empty |
   | Cron schedule | `0 9 * * *` (09:00 UTC, 4 or 5 am in Orlando) |
   | Restart policy | Never |
   | Public networking | None |

   Set the config file path. Without it Railway can use the `railway.json` at the repository root, which would start the API here. Railway stops reading `railway.json` files on 2027-01-01, so the values must be in the service settings as well.

4. **Variables.** Use references, so that no secret is copied. Let the editor's autocomplete fill in the service and bucket names.

   | Variable | Value |
   |---|---|
   | `BACKUP_SOURCE_URL` | `${{<backend service>.DATABASE_URL}}` (the pooler URL; the job switches it to session mode) |
   | `BACKUP_AGE_RECIPIENTS` | The public keys, separated by commas |
   | `AWS_S3_BUCKET_NAME` | `${{<bucket>.BUCKET}}` |
   | `AWS_ENDPOINT_URL` | `${{<bucket>.ENDPOINT}}` |
   | `AWS_DEFAULT_REGION` | `${{<bucket>.REGION}}` |
   | `AWS_ACCESS_KEY_ID` | `${{<bucket>.ACCESS_KEY_ID}}` |
   | `AWS_SECRET_ACCESS_KEY` | `${{<bucket>.SECRET_ACCESS_KEY}}` |

   Optional: `BACKUP_RETENTION_DAYS` (default 30), `BACKUP_MIN_KEEP` (default 7, always kept however old), `BACKUP_PREFIX` (default `db-backups`), `S3_ADDRESSING_STYLE` (default `virtual`).

5. **First run.** Start it with `railway cron run --service db-backup`. Expect `BACKUP OK`, and check that the row counts in the log look right for the chapter.
6. **Real drill.** Restore that backup into a **local** throwaway database (steps 1, 2 and 4 above) and fill in the drill table.
7. **Alerts.** Turn on failure notifications for the service, then test them with one run that has a wrong `AWS_S3_BUCKET_NAME`. A run that never starts sends nothing, so also put a monthly check of the bucket's newest file on someone's calendar.
