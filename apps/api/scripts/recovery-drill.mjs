import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { backupDatabase, openDatabase, setSyncValue } from "../src/db.ts";
import { restoreBackupCandidate } from "../src/restore-core.ts";

const root = mkdtempSync(join(tmpdir(), "attendance-recovery-drill-"));
const sourcePath = join(root, "source", "attendance.db");
const backupPath = join(root, "backup", "attendance-drill.db");
const restoredPath = join(root, "recovered", "attendance-restored.db");
const instructor = "0x1111111111111111111111111111111111111111";
const student = "0x2222222222222222222222222222222222222222";

try {
  mkdirSync(join(root, "backup"), { recursive: true });
  const source = openDatabase(sourcePath);
  try {
    source.prepare(
      "INSERT INTO students (wallet_address, full_name, email, matric_no, created_by, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(student, "Recovery Drill Student", "drill@example.invalid", "DRILL-001", instructor, 1700000000);
    source.prepare(
      "INSERT INTO indexed_sessions (session_id, instructor, starts_at, ends_at, qr_nonce, active, tx_hash, block_number) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("drill-session-1", instructor, 1700000100, 1700003700, 4, 1, "0xdrill-session", 12345);
    source.prepare(
      "INSERT INTO indexed_attendance (session_id, student_address, instructor, recorded_at, tx_hash, block_number) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("drill-session-1", student, instructor, 1700000200, "0xdrill-attendance", 12346);
    setSyncValue(source, "last_synced_block", "12346");
    backupDatabase(source, backupPath);
  } finally {
    source.close();
  }

  const backupBytes = readFileSync(backupPath);
  assert.ok(backupBytes.length > 0, "SQLite snapshot must not be empty");

  await restoreBackupCandidate({
    objectKey: "local-recovery-drill/attendance.db",
    requestedTarget: restoredPath,
    liveDatabasePath: join(root, "production-database-must-not-be-used.db"),
    download: async () => backupBytes,
  });

  const restored = new DatabaseSync(restoredPath);
  try {
    const studentRow = restored.prepare(
      "SELECT full_name, email, matric_no FROM students WHERE wallet_address = ?",
    ).get(student);
    assert.deepEqual({ ...studentRow }, {
      full_name: "Recovery Drill Student",
      email: "drill@example.invalid",
      matric_no: "DRILL-001",
    });

    const sessionRow = restored.prepare(
      "SELECT instructor, tx_hash, block_number FROM indexed_sessions WHERE session_id = ?",
    ).get("drill-session-1");
    assert.deepEqual({ ...sessionRow }, {
      instructor,
      tx_hash: "0xdrill-session",
      block_number: 12345,
    });

    const attendanceRow = restored.prepare(
      "SELECT student_address, tx_hash, block_number FROM indexed_attendance WHERE session_id = ?",
    ).get("drill-session-1");
    assert.deepEqual({ ...attendanceRow }, {
      student_address: student,
      tx_hash: "0xdrill-attendance",
      block_number: 12346,
    });

    const syncState = restored.prepare(
      "SELECT value FROM sync_state WHERE key = ?",
    ).get("last_synced_block");
    assert.equal(syncState.value, "12346");

    const integrity = restored.prepare("PRAGMA integrity_check").get();
    assert.equal(integrity.integrity_check, "ok");
  } finally {
    restored.close();
  }

  console.log("LOCAL RECOVERY DRILL: PASSED");
  console.log("SQLite snapshot: created with VACUUM INTO");
  console.log("Restore candidate: decrypted-download boundary simulated with in-memory local bytes");
  console.log("Integrity: PRAGMA integrity_check = ok");
  console.log("Required tables: validated");
  console.log("Records: student, indexed session, attendance, and sync state verified");
  console.log("Safety: disposable temporary directory only; no live DB, S3, Railway, or production credentials used");
} catch (error) {
  console.error("LOCAL RECOVERY DRILL: FAILED");
  throw error;
} finally {
  rmSync(root, { recursive: true, force: true });
}
