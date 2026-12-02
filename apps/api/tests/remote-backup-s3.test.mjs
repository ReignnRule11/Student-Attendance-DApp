import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import {
  downloadAndDecryptBackup,
  uploadEncryptedBackup,
} from "../src/remote-backup.ts";

function createFakeS3() {
  const objects = new Map();
  const calls = [];
  let destroyed = 0;

  const clientFactory = () => ({
    async send(command) {
      calls.push(command);
      if (command instanceof PutObjectCommand) {
        const input = command.input;
        objects.set(`${input.Bucket}/${input.Key}`, {
          body: Buffer.from(input.Body),
          metadata: input.Metadata,
        });
        return {};
      }
      if (command instanceof GetObjectCommand) {
        const object = objects.get(`${command.input.Bucket}/${command.input.Key}`);
        if (!object) throw new Error("NoSuchKey");
        return {
          Metadata: object.metadata,
          Body: {
            async transformToByteArray() {
              return Uint8Array.from(object.body);
            },
          },
        };
      }
      throw new Error("Unexpected S3 command");
    },
    destroy() {
      destroyed += 1;
    },
  });

  return { objects, calls, clientFactory, get destroyed() { return destroyed; } };
}

const config = {
  bucket: "attendance-test-bucket",
  region: "auto",
  accessKeyId: "test-access",
  secretAccessKey: "test-secret",
  prefix: "test-prefix",
  encryptionKey: Buffer.alloc(32, 7),
};

describe("S3 backup transport integration", () => {
  it("uploads ciphertext with authenticated metadata and downloads the verified original bytes", async () => {
    const directory = mkdtempSync(join(tmpdir(), "attendance-s3-test-"));
    const sourcePath = join(directory, "fixture.db");
    const source = Buffer.from("isolated SQLite backup fixture; not production data");
    writeFileSync(sourcePath, source);
    const fakeS3 = createFakeS3();

    try {
      const uploaded = await uploadEncryptedBackup(
        sourcePath,
        config,
        "2026-12-02T12-00-00-000Z",
        fakeS3.clientFactory,
      );

      assert.equal(uploaded.bucket, config.bucket);
      assert.equal(uploaded.key, "test-prefix/attendance-2026-12-02T12-00-00-000Z.db.enc");
      assert.equal(uploaded.sha256.length, 64);

      const stored = fakeS3.objects.get(`${config.bucket}/${uploaded.key}`);
      assert.ok(stored);
      assert.notDeepEqual(stored.body, source);
      assert.equal(stored.metadata.encryption, "aes-256-gcm");
      assert.equal(stored.metadata["plaintext-sha256"], uploaded.sha256);
      assert.equal(fakeS3.calls[0].input.ServerSideEncryption, "AES256");

      const restored = await downloadAndDecryptBackup(
        uploaded.key,
        config,
        fakeS3.clientFactory,
      );
      assert.deepEqual(restored, source);
      assert.equal(fakeS3.calls.length, 2);
      assert.equal(fakeS3.destroyed, 2);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects unsafe object keys before making an S3 request", async () => {
    const fakeS3 = createFakeS3();
    await assert.rejects(
      downloadAndDecryptBackup("../outside.db.enc", config, fakeS3.clientFactory),
      /valid object key/,
    );
    assert.equal(fakeS3.calls.length, 0);
  });

  it("rejects a downloaded object whose authenticated metadata is missing", async () => {
    const fakeS3 = createFakeS3();
    fakeS3.objects.set("attendance-test-bucket/test-prefix/bad.db.enc", {
      body: Buffer.from("not encrypted"),
      metadata: {},
    });

    await assert.rejects(
      downloadAndDecryptBackup("test-prefix/bad.db.enc", config, fakeS3.clientFactory),
      /missing required encryption or integrity metadata/,
    );
    assert.equal(fakeS3.destroyed, 1);
  });
});
