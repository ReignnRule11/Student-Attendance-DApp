import assert from "node:assert/strict";
import { randomBytes, createDecipheriv, createHash } from "node:crypto";
import { describe, it } from "node:test";
import { decryptBackup, encryptBackup, loadRemoteBackupConfig } from "../src/remote-backup.ts";

describe("encrypted remote backup configuration", () => {
  it("keeps remote upload disabled when no credentials are configured", () => {
    assert.equal(loadRemoteBackupConfig({}), null);
  });

  it("fails closed when remote backups are required but not configured", () => {
    assert.throws(() => loadRemoteBackupConfig({ BACKUP_REMOTE_REQUIRED: "true" }), /Remote backups are required/);
  });

  it("rejects partial credentials and invalid encryption keys", () => {
    assert.throws(() => loadRemoteBackupConfig({ BACKUP_S3_BUCKET: "bucket" }), /Incomplete remote backup configuration/);
    assert.throws(() => loadRemoteBackupConfig({
      BACKUP_S3_BUCKET: "bucket",
      BACKUP_S3_ACCESS_KEY_ID: "access",
      BACKUP_S3_SECRET_ACCESS_KEY: "secret",
      BACKUP_ENCRYPTION_KEY: "not-a-key",
    }), /32-byte key/);
  });

  it("encrypts backup bytes with authenticated AES-256-GCM", () => {
    const key = randomBytes(32);
    const source = Buffer.from("student attendance database fixture");
    const result = encryptBackup(source, key);
    assert.notDeepEqual(result.ciphertext, source);
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(result.iv, "base64"));
    decipher.setAuthTag(Buffer.from(result.authTag, "base64"));
    const restored = Buffer.concat([decipher.update(result.ciphertext), decipher.final()]);
    assert.deepEqual(restored, source);
    assert.equal(result.sha256, createHash("sha256").update(source).digest("hex"));
  });

  it("rejects encryption keys that are not 32 bytes", () => {
    assert.throws(() => encryptBackup(Buffer.from("x"), Buffer.alloc(16)), /exactly 32 bytes/);
  });
});

describe("authenticated backup restoration", () => {
  it("decrypts an uploaded payload and verifies its plaintext checksum", () => {
    const key = randomBytes(32);
    const original = Buffer.from("verified database backup bytes");
    const encrypted = encryptBackup(original, key);
    const restored = decryptBackup(encrypted.ciphertext, key, {
      encryption: "aes-256-gcm",
      "encryption-iv": encrypted.iv,
      "encryption-tag": encrypted.authTag,
      "plaintext-sha256": encrypted.sha256,
    });
    assert.deepEqual(restored, original);
  });

  it("rejects tampered ciphertext through GCM authentication", () => {
    const key = randomBytes(32);
    const encrypted = encryptBackup(Buffer.from("important data"), key);
    const tampered = Buffer.from(encrypted.ciphertext);
    tampered[0] = tampered[0] ^ 1;
    assert.throws(() => decryptBackup(tampered, key, {
      encryption: "aes-256-gcm",
      "encryption-iv": encrypted.iv,
      "encryption-tag": encrypted.authTag,
      "plaintext-sha256": encrypted.sha256,
    }));
  });

  it("rejects missing or invalid object metadata", () => {
    assert.throws(() => decryptBackup(Buffer.from("x"), randomBytes(32), {}), /missing required/);
    assert.throws(() => decryptBackup(Buffer.from("x"), randomBytes(32), {
      encryption: "aes-256-gcm",
      "encryption-iv": "bad",
      "encryption-tag": "bad",
      "plaintext-sha256": "bad",
    }), /invalid encryption or integrity metadata/);
  });

  it("rejects an incorrect encryption key", () => {
    const encrypted = encryptBackup(Buffer.from("important data"), randomBytes(32));
    assert.throws(() => decryptBackup(encrypted.ciphertext, randomBytes(32), {
      encryption: "aes-256-gcm",
      "encryption-iv": encrypted.iv,
      "encryption-tag": encrypted.authTag,
      "plaintext-sha256": encrypted.sha256,
    }));
  });
});
