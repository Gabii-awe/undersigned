// The check every client runs before it lets a model see an MCP server's tools.
import { Registry, type AgentRecord } from "./registry.js";
import { buildManifest, diffTools, sha256Hex, type ToolDef, type ToolDiff, type Manifest } from "./manifest.js";
import { manifestFromCard, definitionsFromCard, identityProofFromCard } from "./card.js";
import { verifyOwnerIdentity, type IdentityCheck } from "./identity.js";

export interface Verdict {
  ok: boolean; // server-level checks passed (tools are judged one by one in `tools`)
  reasons: string[];
  agent?: AgentRecord;
  pinnedRoot?: string;
  liveRoot: string;
  signed?: Manifest;
  /** What the owner signed (hash-checked against the manifest), for showing diffs. */
  signedDefinitions?: Record<string, ToolDef>;
  /** What the server serves right now. */
  liveDefinitions: Record<string, ToolDef>;
  cardUrl?: string;
  cardName?: string;
  /** The owner's zero-knowledge Concordium ID proof, checked against the chain (absent if the card has none). */
  identity?: IdentityCheck;
  tools: ToolDiff[];
  checkedAt: string;
}

export interface VerifyOptions {
  /** Refuse servers whose owner has not proven who they are with Concordium ID. */
  requireIdentity?: boolean;
}

const MAX_CARD = 256 * 1024;

async function fetchCard(url: string): Promise<Uint8Array> {
  const u = new URL(url);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && ["localhost", "127.0.0.1"].includes(u.hostname)))
    throw new Error(`card URL must be https (got ${u.protocol})`);
  const r = await fetch(u, { redirect: "error", signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`card fetch ${r.status}`);
  const b = new Uint8Array(await r.arrayBuffer());
  if (b.byteLength > MAX_CARD) throw new Error("card too large");
  return b;
}

export async function verifyServer(reg: Registry, tokenId: bigint, liveTools: ToolDef[], opts: VerifyOptions = {}): Promise<Verdict> {
  const reasons: string[] = [];
  const live = buildManifest(liveTools);
  const v: Verdict = { ok: false, reasons, liveRoot: live.root, liveDefinitions: Object.fromEntries(liveTools.map((t) => [t.name, t])), tools: [], checkedAt: new Date().toISOString() };

  const agent = await reg.agentOf(tokenId);
  if (!agent) {
    reasons.push(`no agent with id ${tokenId} in the registry`);
    v.tools = liveTools.map((t) => ({ name: t.name, status: "unsigned" as const }));
    return v;
  }
  v.agent = agent;
  if (agent.status !== "Active") reasons.push(`agent revoked${agent.revocationReason ? `: ${agent.revocationReason}` : ""}`);

  v.pinnedRoot = await reg.getPin(tokenId);
  if (!v.pinnedRoot) reasons.push("owner has not pinned any tools on chain");

  // The card carries the per-tool hashes; its bytes are pinned on chain via metadata_hash.
  let signed: Manifest | undefined;
  if (!agent.agentUri || !agent.metadataHash) reasons.push("agent has no card URI / hash on chain");
  else {
    try {
      const bytes = await fetchCard(agent.agentUri);
      if (sha256Hex(bytes) !== agent.metadataHash) reasons.push("Agent Card does not match the hash pinned on chain");
      else {
        const card = JSON.parse(Buffer.from(bytes).toString("utf8"));
        signed = manifestFromCard(card);
        v.cardUrl = agent.agentUri;
        v.cardName = typeof card?.name === "string" ? card.name.slice(0, 128) : undefined;
        if (signed) v.signedDefinitions = definitionsFromCard(card, signed);
        // The proof sits in the card whose bytes are pinned on chain; it is bound to this agent and owner.
        const proof = identityProofFromCard(card);
        if (proof) {
          v.identity = await verifyOwnerIdentity(reg.client, proof, tokenId, agent.owner);
          if (!v.identity.ok) reasons.push(`owner identity proof failed: ${v.identity.problems.join("; ")}`);
        } else if (opts.requireIdentity) reasons.push("owner has not proven who they are with Concordium ID");
        if (!signed) reasons.push("Agent Card has no Undersigned tool manifest");
        else if (signed.root !== v.pinnedRoot) reasons.push("tool manifest in card differs from the root pinned on chain");
      }
    } catch (e: any) {
      reasons.push(`Agent Card unavailable: ${e.message}`);
    }
  }
  v.signed = signed;
  v.tools = signed && !reasons.length ? diffTools(liveTools, signed) : liveTools.map((t) => ({ name: t.name, status: "unsigned" as const }));
  v.ok = reasons.length === 0;
  return v;
}
