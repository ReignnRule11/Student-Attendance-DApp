"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { decodeEventLog, isAddress } from "viem";
import { useAccount, useChainId, usePublicClient, useSwitchChain, useWriteContract, type Connector } from "wagmi";
import { sepolia } from "wagmi/chains";
import { studentAttendanceAbi } from "../lib/contract/abi";
import { isStudentAttendanceConfigured, studentAttendanceAddress } from "../lib/contract/deployment";
import {
  assertSuccessfulReceipt,
  clearPendingTransaction,
  formatUserError,
  loadPendingTransaction,
  savePendingTransaction,
} from "../lib/contract/transactions";
import { AuthorizationSigner } from "./AuthorizationSigner";
import { InstructorBackendPanel } from "./InstructorBackendPanel";
import { StudentAttendanceScanner } from "./StudentAttendanceScanner";

type WorkspaceTab = "checkin" | "instructor" | "admin";

type SessionView = {
  id: string;
  instructor: `0x${string}`;
  startsAt: bigint;
  endsAt: bigint;
  qrNonce: bigint;
  active: boolean;
};

const DASHBOARD_TX_SCOPE = "role-dashboard";
const subscribeNoop = () => () => {};

function useHasPendingScannerTx(): boolean {
  return useSyncExternalStore(
    subscribeNoop,
    () => loadPendingTransaction("student-attendance") !== null,
    () => false,
  );
}

function dateLabel(timestamp: bigint) {
  return new Date(Number(timestamp) * 1000).toLocaleString();
}

function shortAddress(value: string) {
  return `${value.slice(0, 6)}…${value.slice(-4)}`;
}

function describeWalletError(error: unknown, depth = 0): string {
  if (depth > 3) return "";
  if (!error || typeof error !== "object") return String(error);

  const value = error as {
    message?: unknown;
    code?: unknown;
    shortMessage?: unknown;
    details?: unknown;
    data?: unknown;
    cause?: unknown;
  };
  const parts: string[] = [];
  if (value.code !== undefined) parts.push(`code=${String(value.code)}`);
  if (typeof value.shortMessage === "string") parts.push(value.shortMessage);
  if (typeof value.details === "string") parts.push(value.details);
  if (typeof value.message === "string") parts.push(value.message);
  if (value.data !== undefined) {
    let dataText: string;
    try { dataText = typeof value.data === "string" ? value.data : JSON.stringify(value.data); }
    catch { dataText = String(value.data); }
    if (dataText) parts.push(`data=${dataText.slice(0, 800)}`);
  }
  if (value.cause && value.cause !== error) {
    const causeText = describeWalletError(value.cause, depth + 1);
    if (causeText) parts.push(`cause: ${causeText}`);
  }
  return [...new Set(parts)].join(" | ").slice(0, 2400) || String(error);
}

async function inspectWalletProvider(connector: Connector | undefined, expectedAddress: string): Promise<string> {
  if (typeof window === "undefined") return "wallet provider diagnostics unavailable (server context)";
  const connectorLabel = connector ? `${connector.name} (${connector.id})` : "unknown connector";
  let provider: unknown;
  let providerSource = "connector.getProvider";
  try {
    provider = await connector?.getProvider();
  } catch (providerError) {
    return `connector=${connectorLabel} | provider acquisition failed: ${describeWalletError(providerError)}`;
  }
  // WalletConnect providers are not required to be exposed as window.ethereum.
  // Inspect the provider belonging to the active Wagmi connector first.
  if (!provider || typeof (provider as { request?: unknown }).request !== "function") {
    providerSource = "window.ethereum fallback";
    provider = (window as Window & { ethereum?: unknown }).ethereum;
  }
  const request = (provider as { request?: (args: { method: string; params?: unknown[] }) => Promise<unknown> } | undefined)?.request;
  if (typeof request !== "function") {
    return `connector=${connectorLabel} | provider=${providerSource} unavailable | no EIP-1193 request method`;
  }
  const [chainResult, accountsResult] = await Promise.allSettled([
    request.call(provider, { method: "eth_chainId" }),
    request.call(provider, { method: "eth_accounts" }),
  ]);
  const chainId = chainResult.status === "fulfilled" ? String(chainResult.value) : "unavailable: " + describeWalletError(chainResult.reason);
  const accounts = accountsResult.status === "fulfilled" && Array.isArray(accountsResult.value)
    ? accountsResult.value.filter((value): value is string => typeof value === "string")
    : [];
  const accountsError = accountsResult.status === "rejected" ? "unavailable: " + describeWalletError(accountsResult.reason) : "";
  const activeAccountMatches = accounts.some((value) => value.toLowerCase() === expectedAddress.toLowerCase());
  const session = (provider as { session?: { topic?: string; namespaces?: Record<string, { chains?: string[]; accounts?: string[] }> } }).session;
  const sessionChains = session?.namespaces ? Object.values(session.namespaces).flatMap((item) => item.chains ?? []) : [];
  const sessionAccounts = session?.namespaces ? Object.values(session.namespaces).flatMap((item) => item.accounts ?? []) : [];
  return [
    `connector=${connectorLabel}`,
    `provider=${providerSource}`,
    `sessionTopic=${session?.topic ? "present" : "not exposed"}`,
    `sessionChains=${sessionChains.join(",") || "not exposed"}`,
    `sessionAccounts=${sessionAccounts.join(",") || "not exposed"}`,
    `eth_chainId=${chainId}`,
    `eth_accounts=${accounts.length ? accounts.join(",") : accountsError || "empty"}`,
    `connectedAccountMatches=${activeAccountMatches}`,
  ].join(" | ").slice(0, 1800);
}
export function AttendanceWorkspace() {
  const { address, isConnected, connector: activeConnector } = useAccount();
  const chainId = useChainId();
  const publicClient = usePublicClient();
  const { switchChain, isPending: isSwitching } = useSwitchChain();
  const { writeContractAsync, isPending } = useWriteContract();
  const isSubmittingRef = useRef(false);
  const activeAddressRef = useRef(address);

  useEffect(() => {
    activeAddressRef.current = address;
  }, [address]);

  const contractAddress = studentAttendanceAddress;
  const configured = isStudentAttendanceConfigured;
  const onSepolia = chainId === sepolia.id;
  const hasPendingCheckIn = useHasPendingScannerTx();

  const [selectedTabState, setSelectedTabState] = useState<{
    address: string | undefined;
    tab: WorkspaceTab;
  } | null>(null);
  const selectedTab =
    selectedTabState && selectedTabState.address === address ? selectedTabState.tab : null;
  const [isSubmitting, setIsSubmitting] = useState(false);
  const txBusy = isPending || isSubmitting;

  const [adminAddress, setAdminAddress] = useState("");
  const [pendingAdminAddress, setPendingAdminAddress] = useState("");
  const [newAdminAddress, setNewAdminAddress] = useState("");
  const [isAdmin, setIsAdmin] = useState(false);
  const [isInstructor, setIsInstructor] = useState(false);
  const [isStudent, setIsStudent] = useState(false);
  const [rolesLoading, setRolesLoading] = useState(false);
  const [rolesLoaded, setRolesLoaded] = useState(false);
  const [roleCheckError, setRoleCheckError] = useState("");

  const [startsAt, setStartsAt] = useState("");
  const [endsAt, setEndsAt] = useState("");
  const [studentAddress, setStudentAddress] = useState("");
  const [instructorAddress, setInstructorAddress] = useState("");
  const [instructorAuthorization, setInstructorAuthorization] = useState<boolean | null>(null);
  const [instructorCheckLoading, setInstructorCheckLoading] = useState(false);
  const [sessionIdInput, setSessionIdInput] = useState("");
  const [session, setSession] = useState<SessionView | null>(null);

  const [studentLookupAddress, setStudentLookupAddress] = useState("");
  const [lookupRegistered, setLookupRegistered] = useState<boolean | null>(null);
  const [lookupAttended, setLookupAttended] = useState<boolean | null>(null);

  const [studentSessionId, setStudentSessionId] = useState("");
  const [ownAttendance, setOwnAttendance] = useState<boolean | null>(null);

  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [lastTransaction, setLastTransaction] = useState("");

  const loadRoles = useCallback(async () => {
    if (!address || !publicClient || !contractAddress || !configured || !onSepolia) {
      setIsAdmin(false);
      setIsInstructor(false);
      setIsStudent(false);
      setAdminAddress("");
      setPendingAdminAddress("");
      setRoleCheckError("");
      setRolesLoaded(false);
      setRolesLoading(false);
      return;
    }
    const targetAddress = address;
    setRolesLoading(true);
    setRoleCheckError("");
    try {
      // Keep each read independent: an RPC/provider failure must not turn all roles
      // into a false "unregistered" result, and multicall gateways can time out.
      const results = await Promise.allSettled([
        publicClient.readContract({ address: contractAddress as `0x${string}`, abi: studentAttendanceAbi, functionName: "admin" }),
        publicClient.readContract({ address: contractAddress as `0x${string}`, abi: studentAttendanceAbi, functionName: "admins", args: [targetAddress] }),
        publicClient.readContract({ address: contractAddress as `0x${string}`, abi: studentAttendanceAbi, functionName: "pendingAdmin" }),
        publicClient.readContract({ address: contractAddress as `0x${string}`, abi: studentAttendanceAbi, functionName: "instructors", args: [targetAddress] }),
        publicClient.readContract({ address: contractAddress as `0x${string}`, abi: studentAttendanceAbi, functionName: "registeredStudents", args: [targetAddress] }),
      ]);
      if (activeAddressRef.current?.toLowerCase() !== targetAddress.toLowerCase()) return;

      const failures: string[] = [];
      const [admin, adminRole, pendingAdmin, instructor, student] = results;

      if (admin.status === "fulfilled") {
        setAdminAddress(admin.value);
      } else failures.push("administrator reference");

      if (adminRole.status === "fulfilled") {
        setIsAdmin(adminRole.value);
      } else failures.push("administrator role");

      if (pendingAdmin.status === "fulfilled") {
        setPendingAdminAddress(pendingAdmin.value);
      } else failures.push("pending administrator");

      if (instructor.status === "fulfilled") {
        setIsInstructor(instructor.value);
      } else failures.push("instructor");

      if (student.status === "fulfilled") {
        setIsStudent(student.value);
      } else failures.push("student");

      if (failures.length) {
        setRoleCheckError(`Sepolia RPC could not load: ${failures.join(", ")}. Check your network and retry. Permissions have not been changed.`);
      } else {
        setRolesLoaded(true);
      }
    } finally {
      if (activeAddressRef.current?.toLowerCase() === targetAddress.toLowerCase()) {
        setRolesLoading(false);
      }
    }
  }, [address, publicClient, contractAddress, configured, onSepolia]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadRoles();
  }, [loadRoles]);

  useEffect(() => {
    if (!publicClient || !address || !onSepolia || !configured) return;
    const pending = loadPendingTransaction(DASHBOARD_TX_SCOPE);
    if (!pending || pending.address.toLowerCase() !== address.toLowerCase()) return;

    let cancelled = false;
    void (async () => {
      await Promise.resolve();
      if (cancelled) return;
      setLastTransaction(pending.hash);
      setStatus(`Recovering pending transaction (${pending.label})…`);
      try {
        const receipt = await publicClient.waitForTransactionReceipt({ hash: pending.hash, timeout: 60_000 });
        if (cancelled) return;
        clearPendingTransaction(DASHBOARD_TX_SCOPE);
        assertSuccessfulReceipt(receipt, `Recovered transaction (${pending.label}) reverted on-chain.`);
        setStatus(`Recovered transaction confirmed: ${pending.label}.`);
        await loadRoles();
      } catch (recoveryError) {
        if (cancelled) return;
        // Keep pending state when confirmation is unavailable for later recovery.
        setStatus("Transaction confirmation is still unknown. The pending record was kept for recovery.");
        setError(
          recoveryError instanceof Error
            ? recoveryError.message
            : "Could not confirm pending transaction. Check Sepolia Etherscan.",
        );
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [address, configured, loadRoles, onSepolia, publicClient]);

  const loadSession = async (rawId: string) => {
    if (!publicClient || !contractAddress || !configured || !/^[1-9][0-9]*$/.test(rawId)) {
      setError("Enter a valid positive session ID.");
      return;
    }
    setError("");
    setSession(null);
    try {
      const result = await publicClient.readContract({
        address: contractAddress as `0x${string}`,
        abi: studentAttendanceAbi,
        functionName: "sessions",
        args: [BigInt(rawId)],
      });
      if (result[0] === "0x0000000000000000000000000000000000000000") {
        throw new Error("No session exists with that ID.");
      }
      setSession({
        id: rawId,
        instructor: result[0],
        startsAt: result[1],
        endsAt: result[2],
        qrNonce: result[3],
        active: result[4],
      });
      setStatus(`Session #${rawId} loaded.`);
    } catch (readError) {
      setError(formatUserError(readError, "Could not load this session."));
    }
  };

  const sendTransaction = async (
    functionName:
      | "registerStudent"
      | "revokeStudent"
      | "authorizeInstructor"
      | "revokeInstructor"
      | "setSessionActive"
      | "rotateQrNonce"
      | "proposeAdmin"
      | "acceptAdmin"
      | "addAdmin"
      | "removeAdmin",
    args: readonly unknown[],
    successMessage: string,
  ): Promise<boolean> => {
    if (isSubmittingRef.current) return false;
    if (!address || !contractAddress || !configured || !publicClient || !onSepolia) {
      setError("Connect a wallet on Sepolia first.");
      return false;
    }
    const submittingAddress = address;
    isSubmittingRef.current = true;
    setIsSubmitting(true);
    setError("");
    setStatus("");
    setLastTransaction("");
    try {
      // Estimate against the DApp's Sepolia public RPC before invoking the wallet.
      // Passing the estimate to the wallet avoids relying on the injected provider's
      // own eth_estimateGas implementation and surfaces contract reverts clearly.
      setStatus("Checking transaction on Sepolia before opening your wallet…");
      const transactionRequest = {
        account: submittingAddress,
        address: contractAddress as `0x${string}`,
        abi: studentAttendanceAbi,
        functionName,
        args,
      } as const;
      // Avoid simulating student registration/revocation when the target
      // already has the requested state. These checks are read-only and prevent
      // expected custom-error reverts from being misreported as RPC failures.
      if (functionName === "registerStudent" || functionName === "revokeStudent") {
        const targetAddress = args[0] as `0x${string}`;
        const targetIsRegistered = await publicClient.readContract({
          address: contractAddress as `0x${string}`,
          abi: studentAttendanceAbi,
          functionName: "registeredStudents",
          args: [targetAddress],
        });
        if (functionName === "registerStudent" && targetIsRegistered) {
          setStatus("This wallet is already registered as a student. No transaction was sent.");
          return false;
        }
        if (functionName === "revokeStudent" && !targetIsRegistered) {
          setStatus("This wallet is not registered as a student. No transaction was sent.");
          return false;
        }
      }
      // Avoid simulating addAdmin when the target already has the role.
      // This is a read-only guard: it prevents an expected AlreadyAuthorized()
      // revert from being presented as an RPC failure or opening the wallet.
      if (functionName === "addAdmin") {
        const targetAddress = args[0] as `0x${string}`;
        const targetIsAdmin = await publicClient.readContract({
          address: contractAddress as `0x${string}`,
          abi: studentAttendanceAbi,
          functionName: "admins",
          args: [targetAddress],
        });
        if (targetIsAdmin) {
          setStatus("This wallet is already an administrator. No transaction was sent.");
          return false;
        }
      }
      try {
        await publicClient.estimateContractGas(transactionRequest as never);
      } catch (preflightError) {
        const detail = describeWalletError(preflightError) || String(preflightError);
        if (functionName === "addAdmin" && /AlreadyAuthorized/i.test(detail)) {
          const targetAddress = args[0] as `0x${string}`;
          const targetIsAdmin = await publicClient.readContract({
            address: contractAddress as `0x${string}`,
            abi: studentAttendanceAbi,
            functionName: "admins",
            args: [targetAddress],
          });
          if (targetIsAdmin) {
            setStatus("This wallet is already an administrator. No transaction was sent.");
            return false;
          }
          throw new Error("The contract returned AlreadyAuthorized(), but the target administrator read is false. No transaction was sent. Verify the deployed contract and role state before retrying.");
        }
        if (/0x6027d27e/i.test(detail)) {
          throw new Error("This instructor is already authorized on Sepolia. No transaction was sent.");
        }
        if (functionName === "revokeInstructor" && /0xea8e4eb5/i.test(detail)) {
          // NotAuthorized() is the contract's guard for an instructor who is
          // already inactive. Re-read both roles to distinguish that state
          // from an unexpected deployment/authorization mismatch.
          const [stillInstructor, callerIsAdmin] = await Promise.all([
            publicClient.readContract({
              address: contractAddress as `0x${string}`,
              abi: studentAttendanceAbi,
              functionName: "instructors",
              args: [args[0] as `0x${string}`],
            }),
            publicClient.readContract({
              address: contractAddress as `0x${string}`,
              abi: studentAttendanceAbi,
              functionName: "admins",
              args: [submittingAddress],
            }),
          ]);
          setInstructorAuthorization(stillInstructor);
          if (!stillInstructor) {
            setStatus("Instructor access is already revoked. No transaction was sent.");
            return false;
          }
          if (!callerIsAdmin) {
            throw new Error("The connected wallet is not an administrator on the deployed Sepolia contract. No transaction was sent.");
          }
          throw new Error("Sepolia returned NotAuthorized() even though the instructor and administrator role reads are both active. No transaction was sent. Verify the deployed contract address and bytecode before retrying.");
        }
        throw new Error(
          `Sepolia RPC preflight failed before MetaMask was opened. The transaction was not sent. RPC/simulation detail: ${detail}`,
        );
      }
      // Use the external estimate as a preflight check, but do not force that
      // gas value into eth_sendTransaction. The injected wallet must perform its
      // own final estimation and construct the user-reviewed transaction request.
      // This avoids carrying a potentially provider-incompatible gas override from
      // a separate RPC into MetaMask's mobile submission path.
      setStatus("Sepolia preflight passed. Opening MetaMask to estimate and review the transaction…");

      let hash: `0x${string}`;
      try {
        hash = await writeContractAsync({
          ...transactionRequest,
          chainId: sepolia.id,
        } as never);
      } catch (walletError) {
        const detail = describeWalletError(walletError);
        const providerContext = await inspectWalletProvider(activeConnector, submittingAddress);
        throw new Error(
          `Wallet submission failed after Sepolia gas estimation succeeded. The wallet/provider rejected the request. Inspect the provider code, nested cause, and read-only provider state below. Wallet detail: ${detail}. Provider context: ${providerContext}`,
        );
      }
      setLastTransaction(hash);
      savePendingTransaction(DASHBOARD_TX_SCOPE, {
        hash,
        address: submittingAddress,
        label: functionName,
      });
      setStatus("Transaction submitted. Waiting for Sepolia confirmation…");
      const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 60_000 });
      clearPendingTransaction(DASHBOARD_TX_SCOPE);
      assertSuccessfulReceipt(receipt);
      if (activeAddressRef.current?.toLowerCase() !== submittingAddress.toLowerCase()) {
        setStatus("");
        setError("Wallet changed while the transaction was confirming. Verify the result on Etherscan.");
        return false;
      }
      setStatus(successMessage);
      await loadRoles();
      if (sessionIdInput.trim()) await loadSession(sessionIdInput.trim());
      return true;
    } catch (txError) {
      setStatus("");
      setError(txError instanceof Error ? txError.message : "Transaction failed.");
      return false;
    } finally {
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  const createSession = async () => {
    if (isSubmittingRef.current) return;
    if (!address || !contractAddress || !publicClient || !configured || !onSepolia) {
      setError("Connect an instructor wallet on Sepolia first.");
      return;
    }
    const startSeconds = Math.floor(new Date(startsAt).getTime() / 1000);
    const endSeconds = Math.floor(new Date(endsAt).getTime() / 1000);
    const now = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(startSeconds) || !Number.isFinite(endSeconds) || startSeconds < now || endSeconds <= startSeconds) {
      setError("Choose a future start time and an end time later than the start.");
      return;
    }
    const submittingAddress = address;
    isSubmittingRef.current = true;
    setIsSubmitting(true);
    setError("");
    setStatus("");
    setLastTransaction("");
    try {
      const hash = await writeContractAsync({
        account: submittingAddress,
        address: contractAddress as `0x${string}`,
        abi: studentAttendanceAbi,
        functionName: "createSession",
        args: [BigInt(startSeconds), BigInt(endSeconds)],
      });
      setLastTransaction(hash);
      savePendingTransaction(DASHBOARD_TX_SCOPE, {
        hash,
        address: submittingAddress,
        label: "createSession",
      });
      setStatus("Session transaction submitted. Waiting for confirmation…");
      const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 60_000 });
      clearPendingTransaction(DASHBOARD_TX_SCOPE);
      assertSuccessfulReceipt(receipt, "Session creation transaction reverted on-chain.");
      if (activeAddressRef.current?.toLowerCase() !== submittingAddress.toLowerCase()) {
        setStatus("");
        setError("Wallet changed while creating the session. Verify on Etherscan.");
        return;
      }
      let createdId = "";
      for (const log of receipt.logs) {
        try {
          const decoded = decodeEventLog({ abi: studentAttendanceAbi, eventName: "SessionCreated", data: log.data, topics: log.topics });
          createdId = decoded.args.sessionId.toString();
          break;
        } catch {
          // Ignore logs emitted by other contracts.
        }
      }
      if (createdId) {
        setSessionIdInput(createdId);
        await loadSession(createdId);
        setStatus(`Session #${createdId} created. You can now generate its QR code.`);
      } else {
        setStatus("Session confirmed. Enter its session ID to inspect it.");
      }
      setStartsAt("");
      setEndsAt("");
    } catch (txError) {
      setStatus("");
      setError(formatUserError(txError, "Session creation failed."));
    } finally {
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  const authorizeInstructor = async () => {
    if (!publicClient || !contractAddress || !configured || !onSepolia || !isAddress(instructorAddress)) {
      setError("Enter a valid instructor wallet address and connect to Sepolia.");
      return;
    }
    setInstructorCheckLoading(true);
    setInstructorAuthorization(null);
    setError("");
    setStatus("Checking the instructor authorization state on Sepolia…");
    try {
      const authorized = await publicClient.readContract({
        address: contractAddress as `0x${string}`,
        abi: studentAttendanceAbi,
        functionName: "instructors",
        args: [instructorAddress],
      });
      setInstructorAuthorization(authorized);
      if (authorized) {
        setStatus("This instructor is already authorized on Sepolia. No transaction is needed.");
        return;
      }
      setStatus("Instructor is not yet authorized. Starting transaction preflight…");
      await sendTransaction("authorizeInstructor", [instructorAddress], "Instructor authorized.");
      const refreshedAuthorization = await publicClient.readContract({
        address: contractAddress as `0x${string}`,
        abi: studentAttendanceAbi,
        functionName: "instructors",
        args: [instructorAddress],
      });
      setInstructorAuthorization(refreshedAuthorization);
    } catch (readError) {
      setStatus("");
      setError(readError instanceof Error ? readError.message : "Could not verify instructor authorization on Sepolia.");
    } finally {
      setInstructorCheckLoading(false);
    }
  };

  const revokeInstructor = async () => {
    if (!publicClient || !contractAddress || !configured || !onSepolia || !isAddress(instructorAddress)) {
      setError("Enter a valid instructor wallet address and connect to Sepolia.");
      return;
    }
    setInstructorCheckLoading(true);
    setError("");
    setStatus("Checking instructor access on Sepolia…");
    try {
      const authorized = await publicClient.readContract({
        address: contractAddress as `0x${string}`,
        abi: studentAttendanceAbi,
        functionName: "instructors",
        args: [instructorAddress],
      });
      setInstructorAuthorization(authorized);
      if (!authorized) {
        setStatus("Instructor access is already revoked. No transaction is needed.");
        return;
      }

      setStatus("Instructor access is active. Preparing the revocation transaction…");
      const transactionConfirmed = await sendTransaction("revokeInstructor", [instructorAddress], "Instructor access revoked.");
      if (!transactionConfirmed) {
        const currentAuthorization = await publicClient.readContract({
          address: contractAddress as `0x${string}`,
          abi: studentAttendanceAbi,
          functionName: "instructors",
          args: [instructorAddress],
        });
        setInstructorAuthorization(currentAuthorization);
        if (!currentAuthorization) {
          setStatus("Instructor access is already revoked. No transaction was needed.");
          setError("");
        }
        return;
      }
      const refreshedAuthorization = await publicClient.readContract({
        address: contractAddress as `0x${string}`,
        abi: studentAttendanceAbi,
        functionName: "instructors",
        args: [instructorAddress],
      });
      setInstructorAuthorization(refreshedAuthorization);
      if (refreshedAuthorization) {
        setStatus("");
        setError("The transaction did not revoke instructor access. Check the transaction result on Sepolia Etherscan.");
      } else {
        setStatus("Instructor access is revoked on Sepolia.");
      }
    } catch (readError) {
      setStatus("");
      setError(readError instanceof Error ? readError.message : "Could not verify or revoke instructor access on Sepolia.");
    } finally {
      setInstructorCheckLoading(false);
    }
  };

  const checkStudent = async () => {
    if (!publicClient || !contractAddress || !configured || !isAddress(studentLookupAddress)) {
      setError("Enter a valid student wallet address.");
      return;
    }
    setError("");
    try {
      const [registered, attended] = await Promise.all([
        publicClient.readContract({ address: contractAddress as `0x${string}`, abi: studentAttendanceAbi, functionName: "registeredStudents", args: [studentLookupAddress] }),
        sessionIdInput.trim() && /^[1-9][0-9]*$/.test(sessionIdInput.trim())
          ? publicClient.readContract({ address: contractAddress as `0x${string}`, abi: studentAttendanceAbi, functionName: "hasAttended", args: [BigInt(sessionIdInput.trim()), studentLookupAddress] })
          : Promise.resolve(null),
      ]);
      setLookupRegistered(registered);
      setLookupAttended(attended);
      setStatus(attended === null ? "Registration status loaded." : "Registration and attendance status loaded.");
    } catch (readError) {
      setError(formatUserError(readError, "Could not check this student."));
    }
  };

  const checkOwnAttendance = async () => {
    if (!address || !publicClient || !contractAddress || !configured || !/^[1-9][0-9]*$/.test(studentSessionId)) {
      setError("Enter a valid session ID to check your attendance.");
      return;
    }
    setError("");
    try {
      const attended = await publicClient.readContract({
        address: contractAddress as `0x${string}`,
        abi: studentAttendanceAbi,
        functionName: "hasAttended",
        args: [BigInt(studentSessionId), address],
      });
      setOwnAttendance(attended);
      setStatus(`Attendance status for session #${studentSessionId} loaded.`);
    } catch (readError) {
      setError(formatUserError(readError, "Could not load your attendance status."));
    }
  };

  const canManageSession = Boolean(
    address && session && (isAdmin || session.instructor.toLowerCase() === address.toLowerCase()),
  );
  const isPendingAdmin = Boolean(
    address && pendingAdminAddress.toLowerCase() === address.toLowerCase(),
  );

  // Only expose tabs that match the connected wallet's actual on-chain roles.
  const availableTabs = useMemo<Array<{ id: WorkspaceTab; label: string }>>(() => {
    const tabs: Array<{ id: WorkspaceTab; label: string }> = [];
    if (isStudent) tabs.push({ id: "checkin", label: "Check In" });
    if (isInstructor) tabs.push({ id: "instructor", label: "Instructor" });
    if (isAdmin || isPendingAdmin) tabs.push({ id: "admin", label: "Admin" });
    return tabs;
  }, [isStudent, isInstructor, isAdmin, isPendingAdmin]);

  const activeTab: WorkspaceTab | null = useMemo(() => {
    if (availableTabs.length === 0) return null;
    if (selectedTab && availableTabs.some((t) => t.id === selectedTab)) {
      return selectedTab;
    }
    return availableTabs[0].id;
  }, [availableTabs, selectedTab]);

  if (!configured) {
    return (
      <section className="workspace" aria-label="Attendance workspace">
        <article className="dashboard-card status-screen">
          <p className="panel-label">CONFIGURATION REQUIRED</p>
          <h2>Contract address not configured</h2>
          <p className="muted">
            Set <code>NEXT_PUBLIC_CONTRACT_ADDRESS</code> to the deployed StudentAttendance contract on Sepolia to begin.
          </p>
        </article>
      </section>
    );
  }

  // 1. Guest Screen (Default when no wallet is connected)
  if (!isConnected) {
    return (
      <section className="workspace" aria-label="Attendance workspace">
        <article className="dashboard-card guest-screen">
          <p className="panel-label">ETHEREUM SEPOLIA · WALLET-VERIFIED ATTENDANCE</p>
          <h1>Connect your wallet to open your role view.</h1>
          <p className="muted">
            Your workspace adapts automatically to your on-chain role—no clutter, no extra tabs.
          </p>
          <div className="guest-role-grid">
            <div className="guest-role-card">
              <p className="panel-label">STUDENT</p>
              <h3>Check In</h3>
              <p className="muted">Scan your instructor&apos;s QR code and submit verified attendance from your registered wallet.</p>
            </div>
            <div className="guest-role-card">
              <p className="panel-label">INSTRUCTOR</p>
              <h3>Run Sessions</h3>
              <p className="muted">Create time-bounded sessions, register students, sign QR codes, and export CSV reports.</p>
            </div>
            <div className="guest-role-card">
              <p className="panel-label">ADMIN</p>
              <h3>Governance</h3>
              <p className="muted">Authorize or revoke instructors and manage two-step administrator handover.</p>
            </div>
          </div>
          <p className="muted">
            Use <strong>Connect Wallet</strong> in the top bar to get started.
          </p>
        </article>
        {hasPendingCheckIn && <StudentAttendanceScanner />}
      </section>
    );
  }

  // 2. Wrong Network Screen
  if (!onSepolia) {
    return (
      <section className="workspace" aria-label="Attendance workspace">
        <article className="dashboard-card status-screen">
          <p className="panel-label">WRONG NETWORK</p>
          <h2>Switch to Ethereum Sepolia</h2>
          <p className="muted">
            This DApp runs on Ethereum Sepolia (Chain ID 11155111). Switch networks in your wallet to load your role.
          </p>
          <div className="dashboard-actions">
            <button
              type="button"
              className="primary-action"
              onClick={() => switchChain({ chainId: sepolia.id })}
              disabled={isSwitching}
            >
              {isSwitching ? "Switching…" : "Switch to Sepolia"}
            </button>
          </div>
        </article>
      </section>
    );
  }

  // 3. Loading Roles Screen
  if (rolesLoading && !rolesLoaded) {
    return (
      <section className="workspace" aria-label="Attendance workspace">
        <article className="dashboard-card status-screen">
          <p className="panel-label">LOADING WORKSPACE</p>
          <h2>Checking your on-chain role…</h2>
          <p className="muted">Reading permissions for <code>{address}</code> on Sepolia.</p>
        </article>
      </section>
    );
  }

  // 4. Role Check Error Screen
  if (roleCheckError && availableTabs.length === 0) {
    return (
      <section className="workspace" aria-label="Attendance workspace">
        <article className="dashboard-card status-screen">
          <p className="panel-label">CONNECTION ISSUE</p>
          <h2>Could not verify your on-chain role</h2>
          <p className="error-message" role="alert">{roleCheckError}</p>
          <div className="dashboard-actions">
            <button type="button" className="secondary-action" onClick={() => void loadRoles()} disabled={rolesLoading}>
              {rolesLoading ? "Checking…" : "Retry role check"}
            </button>
          </div>
        </article>
      </section>
    );
  }

  // 5. Unregistered Wallet Screen
  if (rolesLoaded && availableTabs.length === 0) {
    return (
      <section className="workspace" aria-label="Attendance workspace">
        <article className="dashboard-card status-screen">
          <p className="panel-label">NO ROLE ASSIGNED</p>
          <h2>Wallet not registered yet</h2>
          <p className="muted">
            Connected wallet <code>{address ? shortAddress(address) : ""}</code> is not currently an Admin, Instructor, or registered Student on this contract.
          </p>
          <p className="muted">
            Ask an authorized instructor to register your wallet as a student, or ask the contract administrator ({adminAddress ? shortAddress(adminAddress) : "admin"}) to authorize you as an instructor.
          </p>
          <div className="dashboard-actions">
            <button
              type="button"
              className="secondary-action"
              onClick={() => void loadRoles()}
              disabled={rolesLoading}
            >
              {rolesLoading ? "Checking…" : "Refresh role"}
            </button>
          </div>
        </article>
        <StudentAttendanceScanner />
      </section>
    );
  }

  return (
    <section className="workspace" aria-label="Attendance workspace">
      <div className="workspace-header">
        {availableTabs.length > 1 ? (
          <div className="tab-list" role="tablist" aria-label="Role views">
            {availableTabs.map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={activeTab === tab.id}
                className={activeTab === tab.id ? "tab-button tab-active" : "tab-button"}
                onClick={() => setSelectedTabState({ address, tab: tab.id })}
              >
                {tab.id === "checkin" && (
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M3 7V5a2 2 0 0 1 2-2h2" />
                    <path d="M17 3h2a2 2 0 0 1 2 2v2" />
                    <path d="M21 17v2a2 2 0 0 1-2 2h-2" />
                    <path d="M7 21H5a2 2 0 0 1-2-2v-2" />
                    <rect x="7" y="7" width="10" height="10" rx="1" />
                  </svg>
                )}
                {tab.id === "instructor" && (
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <rect x="3" y="4" width="18" height="18" rx="2" />
                    <path d="M16 2v4" />
                    <path d="M8 2v4" />
                    <path d="M3 10h18" />
                  </svg>
                )}
                {tab.id === "admin" && (
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                  </svg>
                )}
                <span>{tab.label}</span>
              </button>
            ))}
          </div>
        ) : (
          <div className="role-screen-title">
            <p className="panel-label">ROLE VIEW</p>
            <h2>
              {activeTab === "checkin"
                ? "Student Check-In"
                : activeTab === "instructor"
                  ? "Instructor Studio"
                  : "Admin Governance"}
            </h2>
          </div>
        )}

        <div className="role-strip" aria-label="Wallet roles">
          {isAdmin && <span className="role-chip role-active">Admin</span>}
          {isInstructor && <span className="role-chip role-active">Instructor</span>}
          {isStudent && <span className="role-chip role-active">Student</span>}
          {isPendingAdmin && !isAdmin && <span className="role-chip role-active">Pending Admin</span>}
          {rolesLoading && <span className="muted">Refreshing…</span>}
          {roleCheckError && (
            <span className="error-message" role="alert">
              {roleCheckError}{" "}
              <button type="button" className="secondary-action" onClick={() => void loadRoles()} disabled={rolesLoading}>
                Retry role check
              </button>
            </span>
          )}
        </div>
      </div>

      {activeTab === "checkin" && (
        <div className="tab-panel" role="tabpanel">
          <StudentAttendanceScanner />

          {isConnected && onSepolia && configured && (
            <article className="dashboard-card">
              <div className="card-header">
                <p className="panel-label">MY RECORDS</p>
                <h3>Verify my attendance</h3>
                <p className="muted">Check if your connected wallet has a confirmed check-in for a session.</p>
              </div>
              <div className="inline-form">
                <input
                  inputMode="numeric"
                  aria-label="Session ID to check"
                  value={studentSessionId}
                  onChange={(event) => setStudentSessionId(event.target.value)}
                  placeholder="Session ID (e.g. 1)"
                />
                <button
                  type="button"
                  className="secondary-action"
                  onClick={() => void checkOwnAttendance()}
                  disabled={!studentSessionId.trim()}
                >
                  Check status
                </button>
              </div>
              {ownAttendance !== null && (
                <p className={ownAttendance ? "status-message" : "notice-message"}>
                  Session #{studentSessionId}: {ownAttendance ? "Attendance recorded" : "Not recorded"}
                </p>
              )}
            </article>
          )}
        </div>
      )}

      {activeTab === "instructor" && (
        <div className="tab-panel" role="tabpanel">
          {!isConnected && (
            <p className="notice-message">Connect an authorized instructor wallet to manage sessions and issue QR codes.</p>
          )}
          {isConnected && onSepolia && configured && !isInstructor && !isAdmin && (
            <p className="notice-message">
              Your connected wallet is not authorized as an instructor. Ask the contract admin to authorize it.
            </p>
          )}

          <div className="dashboard-grid">
            <AuthorizationSigner
              selectedSession={
                session
                  ? { id: session.id, qrNonce: session.qrNonce.toString(), startsAt: session.startsAt, endsAt: session.endsAt }
                  : null
              }
            />

            <article className="dashboard-card">
              <div className="card-header">
                <p className="panel-label">SESSIONS</p>
                <h3>Create or load a session</h3>
                <p className="muted">Create a time-bounded class session or load an existing one to pause it or rotate its QR nonce.</p>
              </div>

              <div className="field-row">
                <label>
                  Starts at
                  <input type="datetime-local" value={startsAt} onChange={(event) => setStartsAt(event.target.value)} />
                </label>
                <label>
                  Ends at
                  <input type="datetime-local" value={endsAt} onChange={(event) => setEndsAt(event.target.value)} />
                </label>
              </div>
              <button
                type="button"
                className="primary-action"
                onClick={createSession}
                disabled={txBusy || !startsAt || !endsAt || !isInstructor}
              >
                Create session
              </button>

              <div className="divider" />

              <div className="inline-form">
                <input
                  inputMode="numeric"
                  aria-label="Session ID to load"
                  value={sessionIdInput}
                  onChange={(event) => setSessionIdInput(event.target.value)}
                  placeholder="Load session ID (e.g. 1)"
                />
                <button
                  type="button"
                  className="secondary-action"
                  onClick={() => void loadSession(sessionIdInput.trim())}
                  disabled={!sessionIdInput.trim()}
                >
                  Load
                </button>
              </div>

              {session && (
                <div className="session-details">
                  <p><strong>Session:</strong> #{session.id} · {session.active ? "Active" : "Paused"}</p>
                  <p><strong>Instructor:</strong> {shortAddress(session.instructor)}</p>
                  <p><strong>Window:</strong> {dateLabel(session.startsAt)} — {dateLabel(session.endsAt)}</p>
                  <p><strong>Current QR nonce:</strong> {session.qrNonce.toString()}</p>
                  {canManageSession && (
                    <div className="dashboard-actions">
                      <button
                        type="button"
                        className="secondary-action"
                        onClick={() =>
                          void sendTransaction(
                            "setSessionActive",
                            [BigInt(session.id), !session.active],
                            session.active ? "Session paused." : "Session resumed.",
                          )
                        }
                        disabled={txBusy}
                      >
                        {session.active ? "Pause session" : "Resume session"}
                      </button>
                      <button
                        type="button"
                        className="secondary-action"
                        onClick={() =>
                          void sendTransaction(
                            "rotateQrNonce",
                            [BigInt(session.id)],
                            "QR nonce rotated. Previous QR codes are now invalid.",
                          )
                        }
                        disabled={txBusy}
                      >
                        Rotate QR nonce
                      </button>
                    </div>
                  )}
                </div>
              )}
            </article>

            <article className="dashboard-card">
              <div className="card-header">
                <p className="panel-label">ROSTER</p>
                <h3>Register or revoke student</h3>
                <p className="muted">Only registered student wallets can submit attendance.</p>
              </div>
              <label>
                Student wallet address
                <input
                  value={studentAddress}
                  onChange={(event) => setStudentAddress(event.target.value)}
                  placeholder="0x…"
                  spellCheck={false}
                />
              </label>
              <div className="dashboard-actions">
                <button
                  type="button"
                  className="primary-action"
                  onClick={() =>
                    isAddress(studentAddress)
                      ? void sendTransaction("registerStudent", [studentAddress], "Student registered.")
                      : setError("Enter a valid student wallet address.")
                  }
                  disabled={txBusy || !studentAddress || !isInstructor}
                >
                  Register
                </button>
                <button
                  type="button"
                  className="secondary-action"
                  onClick={() =>
                    isAddress(studentAddress)
                      ? void sendTransaction("revokeStudent", [studentAddress], "Student revoked.")
                      : setError("Enter a valid student wallet address.")
                  }
                  disabled={txBusy || !studentAddress || (!isInstructor && !isAdmin)}
                >
                  Revoke
                </button>
              </div>
            </article>

            <article className="dashboard-card">
              <div className="card-header">
                <p className="panel-label">LOOKUP</p>
                <h3>Check student eligibility</h3>
                <p className="muted">Verify registration and (if a session is loaded) whether they checked in.</p>
              </div>
              <div className="inline-form">
                <input
                  value={studentLookupAddress}
                  onChange={(event) => setStudentLookupAddress(event.target.value)}
                  placeholder="0x…"
                  spellCheck={false}
                  aria-label="Student wallet address to lookup"
                />
                <button
                  type="button"
                  className="secondary-action"
                  onClick={() => void checkStudent()}
                  disabled={!isAddress(studentLookupAddress)}
                >
                  Check
                </button>
              </div>
              {lookupRegistered !== null && (
                <p className="status-message">Registration: {lookupRegistered ? "Registered" : "Not registered"}</p>
              )}
              {lookupAttended !== null && (
                <p className="status-message">Attendance for #{sessionIdInput}: {lookupAttended ? "Recorded" : "Not recorded"}</p>
              )}
            </article>

            <InstructorBackendPanel
              canUseInstructorTools={Boolean(isConnected && onSepolia && configured && isInstructor)}
            />
          </div>
        </div>
      )}

      {activeTab === "admin" && (
        <div className="tab-panel" role="tabpanel">
          {!isConnected && (
            <p className="notice-message">Connect the contract administrator wallet to manage instructors and governance.</p>
          )}
          {isConnected && onSepolia && configured && !isAdmin && !isPendingAdmin && (
            <p className="notice-message">
              Your connected wallet is not the contract administrator{adminAddress ? ` (${shortAddress(adminAddress)})` : ""}.
            </p>
          )}

          {isPendingAdmin && (
            <article className="dashboard-card">
              <p className="panel-label">PENDING TRANSFER</p>
              <h3>Accept administrator role</h3>
              <p className="muted">Your wallet has been nominated as the new contract administrator.</p>
              <button
                type="button"
                className="primary-action"
                onClick={() => void sendTransaction("acceptAdmin", [], "Administrator transfer accepted.")}
                disabled={txBusy}
              >
                Accept admin transfer
              </button>
            </article>
          )}

          <div className="dashboard-grid">
            <article className="dashboard-card">
              <div className="card-header">
                <p className="panel-label">INSTRUCTOR ACCESS</p>
                <h3>Authorize or revoke instructor</h3>
                <p className="muted">Revoking an instructor blocks new attendance and management on their sessions.</p>
              </div>
              <label>
                Instructor wallet address
                <input
                  value={instructorAddress}
                  onChange={(event) => {
                    setInstructorAddress(event.target.value);
                    setInstructorAuthorization(null);
                    setStatus("");
                    setError("");
                  }}
                  placeholder="0x…"
                  spellCheck={false}
                />
              </label>
              <div className="dashboard-actions">
                <button
                  type="button"
                  className="primary-action"
                  onClick={() => void authorizeInstructor()}
                  disabled={txBusy || instructorCheckLoading || !isAddress(instructorAddress) || !isAdmin}
                >
                  {instructorCheckLoading ? "Checking…" : instructorAuthorization ? "Already authorized" : "Authorize"}
                </button>
                <button
                  type="button"
                  className="secondary-action"
                  onClick={() => void revokeInstructor()}
                  disabled={txBusy || instructorCheckLoading || !isAddress(instructorAddress) || !isAdmin}
                >
                  {instructorCheckLoading ? "Checking…" : "Revoke"}
                </button>
              </div>
              {instructorAuthorization !== null && (
                <p className={instructorAuthorization ? "status-message" : "notice-message"} role="status">
                  {instructorAuthorization
                    ? "This wallet is already authorized as an instructor. No transaction is required."
                    : "This wallet is not currently authorized. You can authorize it above."}
                </p>
              )}
            </article>

            <article className="dashboard-card">
              <div className="card-header">
                <p className="panel-label">STUDENT ACCESS</p>
                <h3>Manage student eligibility</h3>
                <p className="muted">Register student wallets so they can check in, or revoke access while preserving historical attendance.</p>
              </div>
              <label>
                Student wallet address
                <input
                  value={studentAddress}
                  onChange={(event) => setStudentAddress(event.target.value)}
                  placeholder="0x…"
                  spellCheck={false}
                />
              </label>
              <div className="dashboard-actions">
                <button
                  type="button"
                  className="primary-action"
                  onClick={() =>
                    isAddress(studentAddress)
                      ? void sendTransaction("registerStudent", [studentAddress], "Student registered. They can now check in.")
                      : setError("Enter a valid student wallet address.")
                  }
                  disabled={txBusy || !studentAddress || !isAdmin}
                >
                  Register student
                </button>
                <button
                  type="button"
                  className="secondary-action"
                  onClick={() =>
                    isAddress(studentAddress)
                      ? void sendTransaction("revokeStudent", [studentAddress], "Student access revoked. Historical attendance remains available.")
                      : setError("Enter a valid student wallet address.")
                  }
                  disabled={txBusy || !studentAddress || !isAdmin}
                >
                  Revoke student
                </button>
              </div>
            </article>

            <article className="dashboard-card">
              <div className="card-header">
                <p className="panel-label">MULTI-ADMIN GOVERNANCE</p>
                <h3>Add another administrator</h3>
                <p className="muted">
                  Add a second administrator while retaining the existing administrators. This does not transfer ownership.
                </p>
              </div>
              <label>
                New administrator wallet
                <input
                  value={newAdminAddress}
                  onChange={(event) => setNewAdminAddress(event.target.value)}
                  placeholder="0x…"
                  spellCheck={false}
                />
              </label>
              <button
                type="button"
                className="secondary-action"
                onClick={() =>
                  isAddress(newAdminAddress)
                    ? void sendTransaction("addAdmin", [newAdminAddress], "Additional administrator added. Existing administrators remain authorized.")
                    : setError("Enter a valid administrator wallet address.")
                }
                disabled={txBusy || !newAdminAddress || !isAdmin}
              >
                Add administrator
              </button>
              <button
                type="button"
                className="secondary-action"
                onClick={() => isAddress(newAdminAddress)
                  ? void sendTransaction("removeAdmin", [newAdminAddress], "Administrator access revoked.")
                  : setError("Enter a valid administrator wallet address.")}
                disabled={txBusy || !newAdminAddress || !isAdmin}
              >
                Remove administrator
              </button>
              {pendingAdminAddress && pendingAdminAddress !== "0x0000000000000000000000000000000000000000" && (
                <p className="notice-message">Pending administrator: {shortAddress(pendingAdminAddress)}</p>
              )}
            </article>
          </div>
        </div>
      )}

      {(status || error) && (
        <div className="dashboard-feedback" aria-live="polite">
          {status && <p className="status-message">{status}</p>}
          {error && <p className="error-message" role="alert">{error}</p>}
          {lastTransaction && (
            <a
              className="explorer-link"
              href={`https://sepolia.etherscan.io/tx/${lastTransaction}`}
              target="_blank"
              rel="noreferrer"
            >
              View transaction on Sepolia Etherscan
            </a>
          )}
        </div>
      )}
    </section>
  );
}
