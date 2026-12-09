import { isAbsolute, relative, resolve, sep } from "node:path";
import { getAddress, isAddress, type Address } from "viem";

export type ApiConfig = {
  port: number;
  corsOrigin: string;
  databasePath: string;
  sepoliaRpcUrl: string;
  contractAddress: Address;
  authSecret: string;
  enableIndexer: boolean;
  indexerIntervalMs: number;
  startBlock: bigint;
  runtime?: {
    platform: "railway" | "other";
    revision: string | null;
    branch: string | null;
    persistentStoragePathValidated: boolean | null;
    stableAuthSecretConfigured: boolean | null;
  };
};

/**
 * Fail closed on Railway when SQLite is not located on the attached volume.
 * Railway injects RAILWAY_DEPLOYMENT_ID for deployed services and
 * RAILWAY_VOLUME_MOUNT_PATH when a volume is attached.
 */
export function assertRailwayPersistentStorage(
  databasePath: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (!env.RAILWAY_DEPLOYMENT_ID) return;

  const mountPath = env.RAILWAY_VOLUME_MOUNT_PATH?.trim();
  if (!mountPath || !isAbsolute(mountPath)) {
    throw new Error(
      "Persistent storage is not configured: Railway deployment has no valid RAILWAY_VOLUME_MOUNT_PATH. Attach a Railway volume mounted at /data before starting the API.",
    );
  }

  const resolvedMount = resolve(mountPath);
  const resolvedDatabase = resolve(databasePath);
  const databaseRelativePath = relative(resolvedMount, resolvedDatabase);

  if (
    !databaseRelativePath ||
    databaseRelativePath === ".." ||
    databaseRelativePath.startsWith(`..${sep}`) ||
    isAbsolute(databaseRelativePath)
  ) {
    throw new Error(
      `Persistent storage path mismatch: DATABASE_PATH must be inside the attached Railway volume at ${resolvedMount}. Current DATABASE_PATH resolves to ${resolvedDatabase}.`,
    );
  }
}

/**
 * Require a stable token-signing secret on deployed Railway services.
 * A generated fallback is retained only for local development and tests.
 */
export function assertRailwayAuthSecret(
  secret: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (!env.RAILWAY_DEPLOYMENT_ID) return;
  if (!secret?.trim()) {
    throw new Error(
      "AUTH_SECRET is required on Railway. Configure a stable secret before starting the API; generated secrets invalidate sessions after restarts.",
    );
  }
}

export function loadConfig(): ApiConfig {
  const rawContract =
    process.env.CONTRACT_ADDRESS?.trim() ||
    "0x66d5E20AFEA78C97BefC47FaCd462D93b888C703";

  if (!isAddress(rawContract)) {
    throw new Error(`Invalid CONTRACT_ADDRESS: ${rawContract}`);
  }

  const databasePath = process.env.DATABASE_PATH?.trim() || "./data/attendance.db";
  assertRailwayPersistentStorage(databasePath);

  const configuredAuthSecret = process.env.AUTH_SECRET?.trim();
  assertRailwayAuthSecret(configuredAuthSecret);
  const authSecret = configuredAuthSecret || "local-development-only-secret";

  return {
    port: Number(process.env.PORT || 4000),
    corsOrigin: process.env.CORS_ORIGIN?.trim() || "http://localhost:3000",
    databasePath,
    sepoliaRpcUrl:
      process.env.SEPOLIA_RPC_URL?.trim() ||
      "https://ethereum-sepolia-rpc.publicnode.com",
    contractAddress: getAddress(rawContract),
    authSecret,
    enableIndexer: process.env.ENABLE_INDEXER !== "false",
    indexerIntervalMs: Number(process.env.INDEXER_INTERVAL_MS || 30_000),
    startBlock: BigInt(process.env.INDEXER_START_BLOCK || "0"),
    runtime: {
      platform: process.env.RAILWAY_DEPLOYMENT_ID ? "railway" : "other",
      revision: /^[a-f0-9]{7,40}$/i.test(process.env.RAILWAY_GIT_COMMIT_SHA || "")
        ? process.env.RAILWAY_GIT_COMMIT_SHA!
        : null,
      branch: process.env.RAILWAY_GIT_BRANCH?.trim() || null,
      // Startup has already passed the fail-closed guard above. This reports
      // path validation, not proof that the provider's underlying disk is durable.
      persistentStoragePathValidated: process.env.RAILWAY_DEPLOYMENT_ID ? true : null,
      stableAuthSecretConfigured: process.env.RAILWAY_DEPLOYMENT_ID
        ? Boolean(configuredAuthSecret)
        : null,
    },
  };
}
