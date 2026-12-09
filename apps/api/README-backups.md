# Database backups and recovery

The API's SQLite backup command uses SQLite `VACUUM INTO` to produce a consistent database snapshot.

## Local backup mode

Without remote credentials, `npm run backup` preserves local-backup behavior and writes a plaintext snapshot under the database directory's `backups/` folder (or to `BACKUP_PATH`). This is useful for development, but it is **not disaster recovery** when the database and backup share the same Railway volume.

## Encrypted S3-compatible remote backups

Configure these variables on the API service or a dedicated scheduled backup service:

| Variable | Required | Description |
|---|---:|---|
| `BACKUP_S3_BUCKET` | Yes | Private object-storage bucket |
| `BACKUP_S3_ACCESS_KEY_ID` | Yes | Scoped object-storage credential |
| `BACKUP_S3_SECRET_ACCESS_KEY` | Yes | Credential secret |
| `BACKUP_ENCRYPTION_KEY` | Yes | Base64 encoding of exactly 32 random bytes |
| `BACKUP_S3_ENDPOINT` | No | S3-compatible endpoint (needed by some providers) |
| `BACKUP_S3_REGION` | No | Region; defaults to `auto` |
| `BACKUP_S3_PREFIX` | No | Object prefix; defaults to `student-attendance` |
| `BACKUP_REMOTE_REQUIRED` | No | Set to `true` to fail rather than silently fall back to local-only backup |

When all four required credentials are present, `npm run backup` creates a consistent SQLite snapshot in the process temporary directory, encrypts it with AES-256-GCM, uploads only ciphertext, and removes the temporary plaintext snapshot. The object requests provider-side AES256 encryption and stores the GCM IV, authentication tag, and plaintext SHA-256 in object metadata. A partial credential configuration fails instead of silently producing a local-only backup.

Generate the encryption key outside the repository:

```sh
openssl rand -base64 32
```

Store the key and object-storage credentials only in the deployment platform's secret/environment-variable manager. Never commit them, print them in logs, or use a public bucket. Use a dedicated least-privilege credential limited to the backup prefix.

## Scheduling and retention

This change supplies the backup command; it does not create a Railway schedule or configure provider credentials. Configure a Railway Cron service (or another trusted scheduler) to run:

```sh
npm run backup
```

Set `BACKUP_REMOTE_REQUIRED=true` on that scheduled service so missing credentials fail the job. Schedule at least daily and configure bucket lifecycle retention (for example, daily backups for 30 days and monthly recovery points for 12 months) according to recovery requirements. Retention is configured at the storage provider, not by deleting objects from the application.

## Guarded restore command

```sh
npm run restore -- "student-attendance/attendance-<timestamp>.db.enc" "/data/recovery/attendance-restored.db"
```

Run it in an environment with the same remote backup credentials and encryption key used for upload. The object key is the exact key reported by the backup job. Choose a new target path on a filesystem with enough free space.

The command downloads the object, authenticates and decrypts AES-256-GCM ciphertext, verifies the plaintext SHA-256 against object metadata, writes the candidate with restrictive file permissions, checks SQLite integrity and required attendance tables, then atomically creates the target path. It refuses to overwrite an existing file or the configured live database path.

A successful command creates a verified local restore candidate; it does not perform production cutover. Before any cutover, stop writes, preserve a separate copy of the current database, compare expected records and sync state, and follow an approved maintenance procedure. Never point the live service at a restored file until the candidate has been independently inspected.

## Repeatable local recovery drill

Run from `apps/api` after installing dependencies:

```sh
npm run recovery:drill
```

The drill creates disposable SQLite data in a temporary directory, snapshots it with the same `backupDatabase` function used by the backup command, and passes the snapshot bytes through the same guarded `restoreBackupCandidate` workflow used by the restore CLI. It verifies:

- SQLite `PRAGMA integrity_check` returns `ok`.
- Required application tables exist.
- A student profile and its fields survive the snapshot and restore.
- An indexed session and attendance event survive with their transaction/block data.
- The sync-state checkpoint survives.
- Temporary files are removed when the drill exits.

The drill always cleans up its temporary directory. It does not read `DATABASE_PATH`, invoke the S3 client, require credentials, contact Railway, or alter production data. It validates local SQLite backup/restore behavior and the guarded restore workflow, but **does not test a real S3 upload/download, provider durability, Railway volume persistence, or scheduled execution**.

## Operator recovery drill for a configured remote bucket

Only perform this when a private bucket, least-privilege credentials, encryption key custody, and a safe recovery environment have been configured:

1. Record the backup job's successful exit status, timestamp, bucket, and exact object key. Do not record credentials or the encryption key in the evidence log.
2. Confirm the object exists in the private bucket and its metadata includes the AES-GCM fields and plaintext SHA-256. Confirm lifecycle/retention policy in the provider console.
3. In an isolated recovery environment with the same credentials, run the guarded restore command to a new, empty candidate path. Do not target the live database path.
4. Record the restore command's success output, candidate file size, and SHA-256. Keep the output free of secrets and student personal data.
5. Independently inspect the candidate: SQLite integrity, required tables, expected table counts, representative non-sensitive identifiers, and the sync checkpoint. Compare against the source backup job's known evidence.
6. Record elapsed backup and restore time. Compare against the service's approved recovery-point objective (RPO) and recovery-time objective (RTO).
7. Preserve the candidate and evidence according to the data-retention policy. Do not cut over production as part of this drill.

A provider-backed recovery drill is not complete until the object is retrieved from the configured provider and successfully restored in the isolated environment. A local drill cannot substitute for it.

## What this does not prove

A successful upload proves only that an encrypted object was accepted by the configured endpoint. It does not prove independent bucket durability, retention policy, scheduled execution, restore success, or that the live Railway volume is persistent. Those require provider configuration and an end-to-end restore drill.


## Runtime verification endpoint

The Hono API's `GET /health` response includes a `runtime` object intended for
deployment verification:

- `platform`: `railway`, `other`, or `unknown` when the app was constructed
  without runtime metadata.
- `revision`: Railway's `RAILWAY_GIT_COMMIT_SHA` when it is a valid Git SHA;
  otherwise `null`.
- `branch`: Railway's `RAILWAY_GIT_BRANCH` when supplied; otherwise `null`.
- `persistentStoragePathValidated`: `true` on Railway only after startup
  passes the repository's volume-path guard; `null` outside Railway.
- `stableAuthSecretConfigured`: whether a non-empty `AUTH_SECRET` was present
  at startup on Railway; `null` outside Railway.

This endpoint never returns secret values, database paths, volume mount paths,
or deployment identifiers. A validated path does **not** prove that the
provider-mounted disk is durable or that existing data is present. A configured
secret indicator does **not** reveal or validate the secret's strength. A
non-null revision identifies the reported Railway source revision; compare it
with the intended GitHub merge commit when verifying a deployment.
