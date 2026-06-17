# Backups & restore

The production database is **Supabase Postgres (free tier)**, which has **no managed
backups or point-in-time recovery**. We back it up ourselves.

## How backups work

`.github/workflows/backup.yml` runs nightly (19:30 UTC ≈ 01:00 IST) and on demand:

1. `pg_dump` the `public` schema (custom/compressed format).
2. Sanity-check the dump contains the core tables' data (fails loudly otherwise).
3. Encrypt with **AES-256** (`BACKUP_PASSPHRASE`).
4. Upload as a **private** GitHub Actions artifact, **90-day** retention.

Two repo secrets drive it (Settings → Secrets and variables → Actions):

| Secret | Value |
|---|---|
| `SUPABASE_DB_URL` | session-pooler string, port **5432**: `postgresql://peoplehub.enbupdfxddmhgvaparaf:<PASSWORD>@aws-1-ap-southeast-1.pooler.supabase.com:5432/postgres` |
| `BACKUP_PASSPHRASE` | the AES passphrase (store a copy in your password manager — **without it backups cannot be decrypted**) |

Run one manually: **Actions → Nightly DB Backup → Run workflow**, or `gh workflow run "Nightly DB Backup"`.
Download: **Actions → the run → Artifacts**, or `gh run download <run-id>`.

## Restore (disaster recovery)

Prereqs: PostgreSQL **17** client (`pg_restore`, `openssl`) and the passphrase.

```bash
# 1. Decrypt the downloaded artifact back to a .dump file
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 \
  -in db-backup-YYYYMMDD-HHMMSS.dump.enc -out backup.dump -pass pass:'<BACKUP_PASSPHRASE>'

# 2a. Restore into a FRESH database (recommended — verify before cutting over)
#     e.g. a new Supabase project or local: createdb recovered
pg_restore --no-owner --no-acl --clean --if-exists \
  -d "postgresql://<user>:<pass>@<host>:5432/<db>" backup.dump

# 2b. Inspect a dump without restoring
pg_restore --list backup.dump | less
```

Notes:
- `--no-owner --no-acl` ignores the original `peoplehub` ownership so the dump restores
  under whatever role you connect as. Re-grant the app role afterward if restoring into a
  brand-new project (`GRANT USAGE, CREATE ON SCHEMA public TO peoplehub;` + recreate the role).
- Restore into a **new** project first and point a staging app at it to verify, **then**
  switch `DATABASE_URL`. Never `--clean` the live DB blind.

## Tuning / upgrade path

- **Retention:** `retention-days: 90` in `backup.yml`. 90 × ~3 MB ≈ 270 MB, inside the
  free 500 MB artifact storage. Lower it if storage gets tight.
- **Longer-term / off-platform copy:** add a step to push the encrypted dump to Cloudflare
  R2 (10 GB free) or Google Drive for retention beyond 90 days.
- **Rotate the DB password:** `ALTER ROLE peoplehub WITH PASSWORD '…'` in the Supabase SQL
  editor, then update both the Render `DATABASE_URL` env var and the `SUPABASE_DB_URL` secret.
