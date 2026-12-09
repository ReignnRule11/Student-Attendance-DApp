import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig } from "./config.ts";
import { backupDatabase, openDatabase } from "./db.ts";
import { loadRemoteBackupConfig, uploadEncryptedBackup } from "./remote-backup.ts";

const config = loadConfig();
const remoteConfig = loadRemoteBackupConfig();
const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
const temporaryDirectory = remoteConfig ? mkdtempSync(resolve(tmpdir(), "attendance-backup-")) : null;
const targetPath = remoteConfig
  ? resolve(temporaryDirectory!, "attendance.db")
  : resolve(process.env.BACKUP_PATH?.trim() || `${dirname(config.databasePath)}/backups/attendance-${timestamp}.db`);

if (!remoteConfig) mkdirSync(dirname(targetPath), { recursive: true });

const db = openDatabase(config.databasePath);
try {
  backupDatabase(db, targetPath);
} finally {
  db.close();
}

try {
  if (remoteConfig) {
    const uploaded = await uploadEncryptedBackup(targetPath, remoteConfig, timestamp);
    console.log(`Encrypted database backup uploaded to s3://${uploaded.bucket}/${uploaded.key} (SHA-256 ${uploaded.sha256})`);
  } else {
    console.warn("Remote backup is not configured; creating a local plaintext backup only.");
    console.log(`Database backup created at ${targetPath}`);
  }
} finally {
  if (temporaryDirectory) rmSync(temporaryDirectory, { recursive: true, force: true });
}
