import { DatabaseSync } from "node:sqlite";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { downloadAndDecryptBackup, loadRemoteBackupConfig } from "./remote-backup.ts";

function validateSqliteDatabase(path: string): void {
  const db = new DatabaseSync(path);
  try {
    const integrity = db.prepare("PRAGMA integrity_check").all() as Array<{ integrity_check: string }>;
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== "ok") {
      throw new Error("SQLite integrity_check failed for the downloaded backup.");
    }
    const rows = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table'",
    ).all() as Array<{ name: string }>;
    const tables = new Set(rows.map((row) => row.name));
    const requiredTables = ["students", "indexed_sessions", "indexed_attendance", "sync_state"];
    const missing = requiredTables.filter((table) => !tables.has(table));
    if (missing.length) {
      throw new Error(`Backup is missing required application tables: ${missing.join(", ")}`);
    }
  } finally {
    db.close();
  }
}

async function main(): Promise<void> {
  const [objectKey, requestedTarget] = process.argv.slice(2);
  if (!objectKey || !requestedTarget) {
    throw new Error("Usage: npm run restore -- <backup-object-key> <new-target-database-path>");
  }
  const remoteConfig = loadRemoteBackupConfig();
  if (!remoteConfig) throw new Error("Remote backup credentials are required for restore.");

  const targetPath = resolve(requestedTarget);
  const configuredLivePath = process.env.DATABASE_PATH
    ? resolve(process.env.DATABASE_PATH)
    : resolve("/data/attendance.db");
  if (targetPath === configuredLivePath) {
    throw new Error("Refusing to restore directly over DATABASE_PATH. Restore to a separate path and perform a reviewed maintenance cutover.");
  }
  if (existsSync(targetPath)) {
    throw new Error("Restore target already exists. Choose a new, empty path; existing databases are never overwritten.");
  }

  const plaintext = await downloadAndDecryptBackup(objectKey, remoteConfig);
  const parentDirectory = dirname(targetPath);
  mkdirSync(parentDirectory, { recursive: true });
  const temporaryDirectory = mkdtempSync(resolve(parentDirectory, ".attendance-restore-"));
  const temporaryDatabase = resolve(temporaryDirectory, "restored.db");
  try {
    writeFileSync(temporaryDatabase, plaintext, { flag: "wx", mode: 0o600 });
    validateSqliteDatabase(temporaryDatabase);
    // A hard link creates the final name atomically and fails if another file already exists.
    linkSync(temporaryDatabase, targetPath);
    console.log(`Backup restored and validated at ${targetPath}`);
    console.log("SQLite integrity_check: ok");
    console.log("Required attendance tables: present");
    console.log("The live database was not modified.");
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "Unknown restore failure";
  console.error(`Restore failed: ${message}`);
  process.exitCode = 1;
});
