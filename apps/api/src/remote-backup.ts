import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";

export type RemoteBackupConfig = {
  bucket: string;
  region: string;
  endpoint?: string;
  accessKeyId: string;
  secretAccessKey: string;
  prefix: string;
  encryptionKey: Buffer;
};

type BackupS3Client = Pick<S3Client, "send" | "destroy">;
type BackupS3ClientFactory = (config: RemoteBackupConfig) => BackupS3Client;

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
    prefix: (env.BACKUP_S3_PREFIX?.trim() || "student-attendance").replace(/^\\/+|\\/+$/g, ""),
    encryptionKey,
  };
}

function createClient(config: RemoteBackupConfig): S3Client {
  return new S3Client({
    region: config.region,
    ...(config.endpoint ? { endpoint: config.endpoint } : {}),
    forcePathStyle: Boolean(config.endpoint),
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
  });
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

export function decryptBackup(
  ciphertext: Buffer,
  key: Buffer,
  metadata: Record<string, string | undefined>,
): Buffer {
  if (key.length !== 32) throw new Error("Backup encryption key must be exactly 32 bytes.");
  const iv = metadata["encryption-iv"];
  const authTag = metadata["encryption-tag"];
  const expectedHash = metadata["plaintext-sha256"];
  if (metadata.encryption !== "aes-256-gcm" || !iv || !authTag || !expectedHash) {
    throw new Error("Backup object is missing required encryption or integrity metadata.");
  }
  const ivBytes = Buffer.from(iv, "base64");
  const tagBytes = Buffer.from(authTag, "base64");
  if (ivBytes.length !== 12 || tagBytes.length !== 16 || !/^[a-f0-9]{64}$/i.test(expectedHash)) {
    throw new Error("Backup object contains invalid encryption or integrity metadata.");
  }
  const decipher = createDecipheriv("aes-256-gcm", key, ivBytes);
  decipher.setAuthTag(tagBytes);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  const actualHash = createHash("sha256").update(plaintext).digest("hex");
  if (actualHash !== expectedHash.toLowerCase()) {
    throw new Error("Restored backup SHA-256 does not match its recorded checksum.");
  }
  return plaintext;
}

export async function uploadEncryptedBackup(
  filePath: string,
  config: RemoteBackupConfig,
  timestamp = new Date().toISOString().replace(/[:.]/g, "-"),
  clientFactory: BackupS3ClientFactory = createClient,
): Promise<{ bucket: string; key: string; sha256: string }> {
  const plaintext = await readFile(filePath);
  const encrypted = encryptBackup(plaintext, config.encryptionKey);
  const client = clientFactory(config);
  const objectKey = `${config.prefix}/attendance-${timestamp}.db.enc`;
  try {
    await client.send(new PutObjectCommand({
      Bucket: config.bucket,
      Key: objectKey,
      Body: encrypted.ciphertext,
      ContentType: "application/octet-stream",
      ServerSideEncryption: "AES256",
      Metadata: {
        encryption: "aes-256-gcm",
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

export async function downloadAndDecryptBackup(
  objectKey: string,
  config: RemoteBackupConfig,
  clientFactory: BackupS3ClientFactory = createClient,
): Promise<Buffer> {
  if (!objectKey.trim() || objectKey.startsWith("/") || objectKey.split("/").includes("..")) {
    throw new Error("A valid object key inside the configured backup bucket is required.");
  }
  const client = clientFactory(config);
  try {
    const response = await client.send(new GetObjectCommand({
      Bucket: config.bucket,
      Key: objectKey,
    }));
    if (!response.Body) throw new Error("Backup object has an empty response body.");
    const ciphertext = Buffer.from(await response.Body.transformToByteArray());
    const metadata = Object.fromEntries(
      Object.entries(response.Metadata ?? {}).map(([key, value]) => [key.toLowerCase(), value]),
    );
    return decryptBackup(ciphertext, config.encryptionKey, metadata);
  } finally {
    client.destroy();
  }
}
