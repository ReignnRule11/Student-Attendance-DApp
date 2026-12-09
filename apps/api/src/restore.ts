import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { downloadAndDecryptBackup, loadRemoteBackupConfig } from "./remote-backup.ts";
import { restoreBackupCandidate } from "./restore-core.ts";

export async function main(): Promise<void> {
  const [objectKey, requestedTarget] = process.argv.slice(2);
  if (!objectKey || !requestedTarget) {
    throw new Error("Usage: npm run restore -- <backup-object-key> <new-target-database-path>");
  }
  const remoteConfig = loadRemoteBackupConfig();
  if (!remoteConfig) throw new Error("Remote backup credentials are required for restore.");

  const configuredLivePath = process.env.DATABASE_PATH
    ? resolve(process.env.DATABASE_PATH)
    : resolve("/data/attendance.db");
  const targetPath = resolve(requestedTarget);
  if (existsSync(targetPath)) {
    throw new Error("Restore target already exists. Choose a new, empty path; existing databases are never overwritten.");
  }

  const restoredPath = await restoreBackupCandidate({
    objectKey,
    requestedTarget: targetPath,
    liveDatabasePath: configuredLivePath,
    download: (key) => downloadAndDecryptBackup(key, remoteConfig),
  });
  console.log(`Backup restored and validated at ${restoredPath}`);
  console.log("SQLite integrity_check: ok");
  console.log("Required attendance tables: present");
  console.log("The live database was not modified.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "Unknown restore failure";
    console.error(`Restore failed: ${message}`);
    process.exitCode = 1;
  });
}
