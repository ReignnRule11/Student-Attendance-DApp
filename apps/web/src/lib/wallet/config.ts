import { fallback, http } from "viem";
import { createConfig } from "wagmi";
import { injected, walletConnect } from "wagmi/connectors";
import { sepolia } from "wagmi/chains";

const rpcUrl = process.env.NEXT_PUBLIC_SEPOLIA_RPC_URL;
const walletConnectProjectId = process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID?.trim();

const rpcOptions = {
  timeout: 15_000,
  retryCount: 1,
  retryDelay: 500,
};

// Prefer an explicitly configured provider, then independent public Sepolia RPCs.
// Tenderly is intentionally not a default fallback because its gateway timed out
// during the contract role lookup reported by users. Public RPCs remain rate-limited.
const rpcTransports = [
  ...(rpcUrl ? [http(rpcUrl, rpcOptions)] : []),
  http("https://ethereum-sepolia-rpc.publicnode.com", rpcOptions),
  http("https://rpc.sepolia.org", rpcOptions),
];

const connectors = [
  injected(),
  ...(walletConnectProjectId
    ? [
        walletConnect({
          projectId: walletConnectProjectId,
          showQrModal: true,
          metadata: {
            name: "Student Attendance DApp",
            description: "Wallet-based student attendance on Ethereum Sepolia.",
            url: "https://student-attendance-dapp.vercel.app",
            icons: [],
          },
        }),
      ]
    : []),
];

export const walletConfig = createConfig({
  chains: [sepolia],
  connectors,
  transports: {
    [sepolia.id]: fallback(rpcTransports),
  },
  // Read contract roles individually instead of aggregating them through Multicall3.
  batch: { multicall: false },
  ssr: true,
});
