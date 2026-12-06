// Network constants for Concordium testnet (checked Dec 6, 2026 via contract_info on the hosted registry MCP).
export const NETWORK = {
  name: "testnet",
  caip2: "ccd:4221332d34e1694168c2a0c0b3fd0f27",
  grpcHost: "grpc.testnet.concordium.com",
  grpcPort: 20000,
  registry: { index: 12802n, subindex: 0n }, // CIS-8004 Agent Registry
  keyRegistry: { index: 12801n, subindex: 0n }, // CIS-8 External Key Registry
  explorerTx: (hash: string) => `https://testnet.ccdscan.io/?dcount=1&dentity=transaction&dhash=${hash}`,
  ccdExplorerTx: (hash: string) => `https://ccdexplorer.io/testnet/transaction/${hash}`,
} as const;

/** Registry metadata key under which the owner pins the tool-list root. */
export const PIN_KEY = "undersigned.tools";
