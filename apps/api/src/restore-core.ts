import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function validateSqliteDatabase(path: string): void {
  const db = new DatabaseSync(path);
  try {
    const integrity = db.prepare("PRAGMA integrity_check").all() as Array<{ integrity_check: string }>;
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== "ok") {
      throw new Error("SQLite integrity_check failed for the downloaded backup.");
    }
    const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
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

export async function restoreBackupCandidate(args: {
  objectKey: string;
  requestedTarget: string;
  liveDatabasePath: string;
  download: (objectKey: string) => Promise<Buffer>;
}): Promise<string> {
  const { objectKey, requestedTarget, liveDatabasePath, download } = args;
  if (!objectKey.trim()) throw new Error("A backup object key is required.");
  if (!requestedTarget.trim()) throw new Error("A restore target path is required.");

  const targetPath = resolve(requestedTarget);
  const configuredLivePath = resolve(liveDatabasePath);
  if (targetPath === configuredLivePath) {
    throw new Error("Refusing to restore directly over DATABASE_PATH. Restore to a separate path and perform a reviewed maintenance cutover.");
  }
  if (existsSync(targetPath)) {
    throw new Error("Restore target already exists. Choose a new, empty path; existing databases are never overwritten.");
  }

  const plaintext = await download(objectKey);
  const parentDirectory = dirname(targetPath);
  mkdirSync(parentDirectory, { recursive: true });
  const temporaryDirectory = mkdtempSync(resolve(parentDirectory, ".attendance-restore-"));
  const temporaryDatabase = resolve(temporaryDirectory, "restored.db");
  try {
    writeFileSync(temporaryDatabase, plaintext, { flag: "wx", mode: 0o600 });
    validateSqliteDatabase(temporaryDatabase);
    // A hard link creates the final name atomically and fails if another file already exists.
    linkSync(temporaryDatabase, targetPath);
    return targetPath;
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}
