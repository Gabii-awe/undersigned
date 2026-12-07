// Agent Card for an MCP server: an ERC-8004 registration file + A2A card, carrying the
// Verified by Concordium badge extension and the Undersigned tool manifest.
import { NETWORK } from "./config.js";
import { toolHash, type Manifest, type ToolDef } from "./manifest.js";
import { ID_POLICY } from "./identity.js";

export const BADGE_EXT = "https://docs.concordium.com/a2a-extensions/concordium-badge/v1";
export const TOOLS_EXT = "urn:undersigned:mcp-tools:v1";

export interface CardInput {
  name: string;
  description: string;
  version: string;
  cardUrl: string;
  mcpEndpoint: string;
  owner: string;
  manifest: Manifest;
  /** Full signed tool definitions, so verifiers can show exactly what changed. */
  definitions?: ToolDef[];
  tokenId?: bigint;
  badge?: string;
  paid?: boolean;
  /** Owner's zero-knowledge Concordium ID proof (Web3 ID verifiable presentation), see src/identity.ts. */
  identityProof?: unknown;
}

export function buildCard(c: CardInput) {
  const net = NETWORK.caip2;
  const reg = `${net}:${NETWORK.registry.index}.${NETWORK.registry.subindex}`;
  const extensions: unknown[] = [
    {
      uri: TOOLS_EXT,
      description: "Every MCP tool definition this owner signed off on, with its SHA-256. Root is pinned on chain in CIS-8004 metadata key 'undersigned.tools'.",
      required: true,
      params: {
        manifest: c.manifest,
        definitions: (c.definitions ?? []).map(({ name, title, description, inputSchema, outputSchema, annotations }) => ({ name, title, description, inputSchema, outputSchema, annotations })),
        ...(c.identityProof
          ? {
              ownerIdentity: {
                policy: ID_POLICY,
                description: "Zero-knowledge Concordium ID proof from the owner account's credential: 18+, valid ID document, lives in the EEA. Nothing else revealed. Challenge = sha256(policy|network|registry|agent|owner).",
                presentation: c.identityProof,
              },
            }
          : {}),
      },
    },
  ];
  if (c.badge && c.tokenId !== undefined)
    extensions.unshift({
      uri: BADGE_EXT,
      description: "Verified by Concordium badge — on-chain agent identity in a CIS-8004 registry",
      required: false,
      params: {
        tokenAddress: `${net}/cis-2:${c.badge}`,
        owner: { account: `${net}:${c.owner}` },
        contracts: { cis8004: reg, cis8: `${net}:${NETWORK.keyRegistry.index}.${NETWORK.keyRegistry.subindex}` },
        verify: "Resolve tokenAddress via CIS-8004 agent_of; confirm owner + status=Active + card SHA-256 == metadata_hash.",
        verification: {
          service: "Concordium Agent Registry",
          verifyUrl: `https://agent-registry-mcp.concordium.com/v1/badge-check/${c.badge}`,
          mcp: "https://agent-registry-mcp.concordium.com/mcp",
          docs: "https://docs.concordium.com/en/mainnet/technical-reference/agent-registry/concordium-badge.html",
        },
      },
    });
  return {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: c.name,
    description: c.description,
    url: c.cardUrl,
    version: c.version,
    services: [{ name: "MCP", endpoint: c.mcpEndpoint, version: "2025-06-18" }],
    x402Support: !!c.paid,
    active: true,
    defaultInputModes: ["application/json"],
    defaultOutputModes: ["application/json", "text/plain"],
    skills: c.manifest.tools.map((t) => ({ id: t.name, name: t.name, description: `MCP tool, definition sha256 ${t.sha256}`, tags: ["mcp-tool"] })),
    capabilities: { streaming: false, pushNotifications: false, extensions },
    registrations: c.tokenId !== undefined ? [{ agentId: Number(c.tokenId), agentRegistry: reg }] : [],
  };
}

/** The exact bytes we host; the registry pins sha256 of these bytes. */
export const cardBytes = (card: unknown) => Buffer.from(JSON.stringify(card, null, 2) + "\n", "utf8");

export function manifestFromCard(card: any): Manifest | undefined {
  const ext = card?.capabilities?.extensions?.find?.((e: any) => e?.uri === TOOLS_EXT);
  const m = ext?.params?.manifest;
  if (!m || m.version !== 1 || typeof m.root !== "string" || !Array.isArray(m.tools)) return undefined;
  return m as Manifest;
}

/** Signed definitions from the card, keeping only those whose hash matches the signed manifest. */
export function definitionsFromCard(card: any, manifest: Manifest): Record<string, ToolDef> {
  const ext = card?.capabilities?.extensions?.find?.((e: any) => e?.uri === TOOLS_EXT);
  const defs: ToolDef[] = Array.isArray(ext?.params?.definitions) ? ext.params.definitions : [];
  const want = new Map(manifest.tools.map((t) => [t.name, t.sha256]));
  const out: Record<string, ToolDef> = {};
  for (const d of defs) if (d && typeof d.name === "string" && want.get(d.name) === toolHash(d)) out[d.name] = d;
  return out;
}

/** The owner's identity proof carried in the card, if any. */
export function identityProofFromCard(card: any): unknown | undefined {
  const ext = card?.capabilities?.extensions?.find?.((e: any) => e?.uri === TOOLS_EXT);
  return ext?.params?.ownerIdentity?.presentation;
}
