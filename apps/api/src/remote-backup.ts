import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

export type RemoteBackupConfig = {
  bucket: string;
  region: string;
  endpoint?: string;
  accessKeyId: string;
  secretAccessKey: string;
  prefix: string;
  encryptionKey: Buffer;
};

export function loadRemoteBackupConfig(
  env: NodeJS.ProcessEnv = process.env,
): RemoteBackupConfig | null {
  const values = {
    bucket: env.BACKUP_S3_BUCKET?.trim(),
    accessKeyId: env.BACKUP_S3_ACCESS_KEY_ID?.trim(),
    secretAccessKey: env.BACKUP_S3_SECRET_ACCESS_KEY?.trim(),
    encryptionKey: env.BACKUP_ENCRYPTION_KEY?.trim(),
  };
  const configured = Object.values(values).filter(Boolean).length;
  if (configured === 0) {
    if (env.BACKUP_REMOTE_REQUIRED === "true") {
      throw new Error("Remote backups are required but S3 backup credentials are not configured.");
    }
    return null;
  }
  if (configured !== 4) {
    throw new Error("Incomplete remote backup configuration. Set bucket, access key, secret key, and encryption key together.");
  }

  let encryptionKey: Buffer;
  try {
    encryptionKey = Buffer.from(values.encryptionKey!, "base64");
  } catch {
    throw new Error("BACKUP_ENCRYPTION_KEY must be a base64-encoded 32-byte key.");
  }
  if (encryptionKey.length !== 32 || encryptionKey.toString("base64").replace(/=+$/, "") !== values.encryptionKey!.replace(/=+$/, "")) {
    throw new Error("BACKUP_ENCRYPTION_KEY must be a valid base64-encoded 32-byte key.");
  }

  const endpoint = env.BACKUP_S3_ENDPOINT?.trim();
  if (endpoint) {
    let parsedEndpoint: URL;
    try { parsedEndpoint = new URL(endpoint); } catch {
      throw new Error("BACKUP_S3_ENDPOINT must be a valid HTTPS URL.");
    }
    if (parsedEndpoint.protocol !== "https:") {
      throw new Error("BACKUP_S3_ENDPOINT must use HTTPS.");
    }
  }
  return {
    bucket: values.bucket!,
    region: env.BACKUP_S3_REGION?.trim() || "auto",
    ...(endpoint ? { endpoint } : {}),
    accessKeyId: values.accessKeyId!,
    secretAccessKey: values.secretAccessKey!,
    prefix: (env.BACKUP_S3_PREFIX?.trim() || "student-attendance").replace(/^\/+|\/+$/g, ""),
    encryptionKey,
  };
}

export function encryptBackup(plaintext: Buffer, key: Buffer): {
  ciphertext: Buffer;
  iv: string;
  authTag: string;
  sha256: string;
} {
  if (key.length !== 32) throw new Error("Backup encryption key must be exactly 32 bytes.");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    ciphertext,
    iv: iv.toString("base64"),
    authTag: cipher.getAuthTag().toString("base64"),
    sha256: createHash("sha256").update(plaintext).digest("hex"),
  };
}

export async function uploadEncryptedBackup(
  filePath: string,
  config: RemoteBackupConfig,
  timestamp = new Date().toISOString().replace(/[:.]/g, "-"),
): Promise<{ bucket: string; key: string; sha256: string }> {
  const plaintext = await readFile(filePath);
  const encrypted = encryptBackup(plaintext, config.encryptionKey);
  const client = new S3Client({
    region: config.region,
    ...(config.endpoint ? { endpoint: config.endpoint } : {}),
    forcePathStyle: Boolean(config.endpoint),
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
  });
  const objectKey = `${config.prefix}/attendance-${timestamp}.db.enc`;
  try {
    await client.send(new PutObjectCommand({
      Bucket: config.bucket,
      Key: objectKey,
      Body: encrypted.ciphertext,
      ContentType: "application/octet-stream",
      ServerSideEncryption: "AES256",
      Metadata: {
        "encryption": "aes-256-gcm",
        "encryption-iv": encrypted.iv,
        "encryption-tag": encrypted.authTag,
        "plaintext-sha256": encrypted.sha256,
      },
    }));
  } finally {
    client.destroy();
  }
  return { bucket: config.bucket, key: objectKey, sha256: encrypted.sha256 };
}
