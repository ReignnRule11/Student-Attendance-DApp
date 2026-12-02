# Database backups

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

## Restore and verification limitation

The uploader is not a complete restore workflow. A recovery operator must retrieve the encrypted object and its metadata, decrypt it with the same key using AES-256-GCM, verify the plaintext SHA-256 against `plaintext-sha256`, and restore the resulting SQLite database during a controlled maintenance window. Test this procedure against a copy before relying on it. Losing the encryption key makes these backups unrecoverable.

## What this does not prove

A successful upload proves only that an encrypted object was accepted by the configured endpoint. It does not prove independent bucket durability, retention policy, scheduled execution, restore success, or that the live Railway volume is persistent. Those require provider configuration and an end-to-end restore drill.
