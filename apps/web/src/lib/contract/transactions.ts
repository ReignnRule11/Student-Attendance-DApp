import type { TransactionReceipt } from "viem";

export type PendingTransactionRecord = {
  hash: `0x${string}`;
  address: `0x${string}`;
  label: string;
  createdAt?: number;
};

const STORAGE_PREFIX = "student-attendance-pending-tx:";

export function assertSuccessfulReceipt(
  receipt: Pick<TransactionReceipt, "status">,
  revertedMessage = "Transaction reverted on-chain. No state change was recorded.",
): void {
  if (receipt.status !== "success") {
    throw new Error(revertedMessage);
  }
}

export function savePendingTransaction(
  scope: string,
  record: PendingTransactionRecord,
): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(
      `${STORAGE_PREFIX}${scope}`,
      JSON.stringify({ ...record, createdAt: record.createdAt ?? Date.now() }),
    );
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

export function loadPendingTransaction(
  scope: string,
): PendingTransactionRecord | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(`${STORAGE_PREFIX}${scope}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingTransactionRecord>;
    if (
      typeof parsed.hash === "string" &&
      parsed.hash.startsWith("0x") &&
      typeof parsed.address === "string" &&
      parsed.address.startsWith("0x") &&
      typeof parsed.label === "string"
    ) {
      return parsed as PendingTransactionRecord;
    }
    return null;
  } catch {
    return null;
  }
}

export function clearPendingTransaction(scope: string): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(`${STORAGE_PREFIX}${scope}`);
  } catch {
    // Ignore storage access errors.
  }
}

const CONTRACT_ERROR_MESSAGES: Array<[RegExp, string]> = [
  [/\bStudentNotRegistered\b/i, "This wallet is not registered as a student."],
  [/\bAlreadyAttended\b/i, "This wallet has already recorded attendance for this session."],
  [/\bAuthorizationExpired\b/i, "This attendance QR code has expired."],
  [/\bInvalidQrNonce\b/i, "This QR code is no longer valid because its nonce was rotated."],
  [/\bInvalidSignature\b/i, "Invalid instructor QR signature."],
  [/\bSessionNotActive\b/i, "This session is paused or outside its active time window."],
  [/\bInvalidSession\b/i, "This attendance session does not exist."],
  [/\bInvalidTimeRange\b/i, "Invalid session time range. End time must be in the future and after start time."],
  [/\bAlreadyAuthorized\b/i, "This wallet is already authorized or registered."],
  [/\bNotAuthorized\b/i, "This wallet is not currently authorized or registered."],
  [/\bNoPendingAdmin\b/i, "No pending administrator transfer exists for this wallet."],
  [/\bInvalidAdminProposal\b/i, "Invalid administrator address proposed."],
  [/\bZeroAddress\b/i, "Wallet address cannot be the zero address."],
  [/\bUnauthorized\b/i, "Your wallet is not authorized to perform this action."],
];

function collectErrorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (!error || typeof error !== "object") return "";
  const err = error as {
    message?: unknown;
    shortMessage?: unknown;
    details?: unknown;
    cause?: unknown;
  };
  const parts = [
    typeof err.shortMessage === "string" ? err.shortMessage : "",
    typeof err.details === "string" ? err.details : "",
    typeof err.message === "string" ? err.message : "",
    err.cause ? collectErrorText(err.cause) : "",
  ].filter(Boolean);
  return parts.join(" | ");
}

export function formatUserError(
  error: unknown,
  fallback = "Something went wrong. Please try again.",
): string {
  const combined = collectErrorText(error);
  if (!combined) return fallback;

  if (/user rejected|user denied|denied transaction|rejected the request|code=4001/i.test(combined)) {
    return "Request was cancelled in your wallet.";
  }
  if (/already processing|resource unavailable|code=-32002/i.test(combined)) {
    return "A wallet prompt is already open. Check your wallet extension and try again.";
  }
  if (/insufficient funds|exceeds the balance|intrinsic gas too low/i.test(combined)) {
    return "Insufficient Sepolia ETH for gas. Add test ETH to your wallet and try again.";
  }

  for (const [pattern, friendly] of CONTRACT_ERROR_MESSAGES) {
    if (pattern.test(combined)) {
      return friendly;
    }
  }

  if (/code=-32603|an internal error was received|unexpected error/i.test(combined)) {
    return "Your wallet couldn't submit this transaction. Check that you're on Sepolia, have enough Sepolia ETH for gas, and try again.";
  }
  if (/failed to fetch|network|timed out|timeout|http request failed|econnrefused/i.test(combined)) {
    return "Could not reach the Sepolia network. Check your connection and try again.";
  }

  // If it's a clean app-level error without viem debug noise, return it as-is.
  if (
    error instanceof Error &&
    error.message &&
    !/Version:\s*viem@|Request Arguments:|Contract Call:|Raw Call Arguments:|Docs:\s*https:\/\/viem\.sh/i.test(
      error.message,
    )
  ) {
    return error.message;
  }

  const short =
    error && typeof error === "object" && "shortMessage" in error && typeof (error as { shortMessage?: unknown }).shortMessage === "string"
      ? (error as { shortMessage: string }).shortMessage
      : "";
  if (short && !/unexpected error|internal error/i.test(short)) {
    return short;
  }

  return fallback;
}
