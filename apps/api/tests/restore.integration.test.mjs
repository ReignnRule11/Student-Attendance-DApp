import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { openDatabase } from "../src/db.ts";
import { restoreBackupCandidate, validateSqliteDatabase } from "../src/restore-core.ts";

function makeValidDatabase() {
  const directory = mkdtempSync(join(tmpdir(), "attendance-restore-fixture-"));
  try {
    const path = join(directory, "fixture.db");
    const db = openDatabase(path);
    db.prepare("INSERT INTO students (wallet_address, full_name, created_by, updated_at) VALUES (?, ?, ?, ?)")
      .run("0xstudent", "Test Student", "0xinstructor", 1);
    db.close();
    return readFileSync(path);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

async function withTempDirectory(run) {
  const directory = mkdtempSync(join(tmpdir(), "attendance-restore-test-"));
  try {
    await run(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe("restore candidate integration", () => {
  it("restores a valid SQLite attendance database and preserves its records", async () => {
    await withTempDirectory(async (directory) => {
      const fixture = makeValidDatabase();
      const target = join(directory, "nested", "recovered.db");
      const restored = await restoreBackupCandidate({
        objectKey: "student-attendance/fixture.db.enc",
        requestedTarget: target,
        liveDatabasePath: join(directory, "live.db"),
        download: async () => fixture,
      });
      assert.equal(restored, target);
      const db = new DatabaseSync(target);
      try {
        assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
        assert.equal(db.prepare("SELECT full_name FROM students WHERE wallet_address = ?").get("0xstudent").full_name, "Test Student");
      } finally {
        db.close();
      }
    });
  });

  it("rejects a corrupt SQLite payload and leaves no target or staging directory", async () => {
    await withTempDirectory(async (directory) => {
      const target = join(directory, "recovered.db");
      await assert.rejects(() => restoreBackupCandidate({
        objectKey: "corrupt.db.enc",
        requestedTarget: target,
        liveDatabasePath: join(directory, "live.db"),
        download: async () => Buffer.from("not a SQLite database"),
      }));
      assert.equal(readdirSync(directory).some((name) => name.startsWith(".attendance-restore-")), false);
      assert.equal(readdirSync(directory).includes("recovered.db"), false);
    });
  });

  it("rejects a structurally valid SQLite database missing required tables", async () => {
    await withTempDirectory(async (directory) => {
      const path = join(directory, "incomplete.db");
      const db = new DatabaseSync(path);
      db.exec("CREATE TABLE students (id TEXT)");
      db.close();
      assert.throws(() => validateSqliteDatabase(path), /missing required application tables/);
    });
  });

  it("refuses to overwrite an existing target and preserves its bytes", async () => {
    await withTempDirectory(async (directory) => {
      const target = join(directory, "existing.db");
      const original = Buffer.from("do not overwrite");
      writeFileSync(target, original);
      let downloaded = false;
      await assert.rejects(() => restoreBackupCandidate({
        objectKey: "backup.db.enc",
        requestedTarget: target,
        liveDatabasePath: join(directory, "live.db"),
        download: async () => { downloaded = true; return makeValidDatabase(); },
      }), /already exists/);
      assert.equal(downloaded, false);
      assert.deepEqual(readFileSync(target), original);
    });
  });

  it("refuses the configured live database path before downloading", async () => {
    await withTempDirectory(async (directory) => {
      const livePath = join(directory, "live.db");
      let downloaded = false;
      await assert.rejects(() => restoreBackupCandidate({
        objectKey: "backup.db.enc",
        requestedTarget: livePath,
        liveDatabasePath: livePath,
        download: async () => { downloaded = true; return makeValidDatabase(); },
      }), /Refusing to restore directly over DATABASE_PATH/);
      assert.equal(downloaded, false);
    });
  });

  it("cleans the staging directory after successful publication and restricts file permissions", async () => {
    await withTempDirectory(async (directory) => {
      const target = join(directory, "recovered.db");
      await restoreBackupCandidate({
        objectKey: "backup.db.enc",
        requestedTarget: target,
        liveDatabasePath: join(directory, "live.db"),
        download: async () => makeValidDatabase(),
      });
      assert.equal(readdirSync(directory).some((name) => name.startsWith(".attendance-restore-")), false);
      assert.equal(statSync(target).mode & 0o777, 0o600);
    });
  });
  it("executes the documented recovery drill command end to end", async () => {
    const { execFileSync } = await import("node:child_process");
    const { fileURLToPath } = await import("node:url");
    const apiDirectory = fileURLToPath(new URL("..", import.meta.url));
    const output = execFileSync(process.execPath, ["scripts/recovery-drill.mjs"], {
      cwd: apiDirectory,
      encoding: "utf8",
    });
    assert.match(output, /LOCAL RECOVERY DRILL: PASSED/);
    assert.match(output, /student, indexed session, attendance, and sync state verified/);
  });

});
