// Undersigned proxy: a local stdio MCP server that sits between your AI host (Claude Code, Claude Desktop, Cursor)
// and a remote MCP server. It only exposes tools whose exact definitions the server's verified owner pinned on
// Concordium, re-checks before every call, and pays for paid tools with x402 — only to that owner's account.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { x402Client } from "@x402/core/client";
import { wrapMCPClientWithPayment, type x402MCPClient } from "@x402/mcp";
import { ExactConcordiumScheme } from "@x402/concordium/exact/client";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NETWORK } from "./config.js";
import { Registry, loadSigner } from "./registry.js";
import { verifyServer, type Verdict } from "./verify.js";
import { sha256Hex, canonicalJson } from "./manifest.js";
import { startDashboard } from "./dashboard.js";

export interface ProxyOptions {
  upstream: string; // remote MCP endpoint
  agent: string; // badge (token address) or token id of the server in the registry
  userKey?: string; // wallet export used to pay for paid tools
  maxMicroCcd: bigint; // refuse any single payment above this
  pollSeconds: number;
  logFile: string;
  dashboardPort?: number; // local web dashboard (127.0.0.1); 0/undefined = off
  demoAdmin?: string; // demo server admin base URL, to show the demo toggles
  requireIdentity?: boolean; // refuse servers whose owner has not proven who they are (Concordium ID)
}

const STATUS_TOOL = "undersigned_status";
const log = (...a: unknown[]) => console.error("[undersigned]", ...a);

/** Append-only, hash-chained local record of every decision and payment. */
class AuditLog {
  private prev = "0".repeat(64);
  constructor(private file: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(file)) {
      const lines = fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean);
      if (lines.length) this.prev = JSON.parse(lines[lines.length - 1]).hash;
    }
  }
  write(entry: Record<string, unknown>) {
    const body = { ...entry, at: new Date().toISOString(), prev: this.prev };
    const hash = sha256Hex(canonicalJson(body));
    fs.appendFileSync(this.file, JSON.stringify({ ...body, hash }) + "\n");
    this.prev = hash;
  }
}

function describeVerdict(v: Verdict) {
  const a = v.agent;
  return {
    serverOk: v.ok,
    reasons: v.reasons,
    owner: a?.owner,
    badge: a?.badge,
    agentId: a?.tokenId?.toString(),
    status: a?.status,
    ownerIdentity: v.identity
      ? { proven: v.identity.ok, claims: v.identity.claims, identityProvider: v.identity.issuer, problems: v.identity.problems, revealed: "nothing (zero-knowledge)" }
      : "not proven",
    pinnedRoot: v.pinnedRoot,
    liveRoot: v.liveRoot,
    tools: v.tools,
    registry: `<${NETWORK.registry.index},${NETWORK.registry.subindex}> on Concordium ${NETWORK.name}`,
    checkedAt: v.checkedAt,
  };
}

export async function runProxy(o: ProxyOptions) {
  const reg = new Registry();
  const tokenId = reg.parseAgentRef(o.agent);
  const audit = new AuditLog(o.logFile);

  // --- upstream connection (with x402 payments if a key is given) ---
  const raw = new Client({ name: "undersigned-proxy", version: "0.1.0" });
  await raw.connect(new StreamableHTTPClientTransport(new URL(o.upstream)));
  let pay: x402MCPClient | undefined;
  let lastVerdict: Verdict | undefined;
  if (o.userKey) {
    const user = loadSigner(o.userKey);
    // CCD is not one of x402's built-in "default" assets, so allow it explicitly with the same per-call cap.
    const pc = new x402Client().setSpendControls({ allowedAssets: [{ network: NETWORK.caip2 as any, asset: "CCD", maxAmountPerPayment: o.maxMicroCcd.toString() }] });
    pc.register(NETWORK.caip2 as any, new ExactConcordiumScheme({ accountAddress: user.address, signer: user.signer } as any) as any);
    pay = wrapMCPClientWithPayment(raw, pc, {
      autoPayment: true,
      onPaymentRequested: ({ toolName, paymentRequired }) => {
        const req: any = paymentRequired.accepts.find((a: any) => a.network === NETWORK.caip2);
        const owner = lastVerdict?.agent?.owner;
        const problems: string[] = [];
        if (!req) problems.push("no Concordium payment option");
        else {
          if (req.payTo !== owner) problems.push(`payTo ${req.payTo} is not the verified owner ${owner}`);
          if ((req.asset ?? "CCD") !== "CCD") problems.push(`asset ${req.asset} not allowed`);
          if (BigInt(req.amount) > o.maxMicroCcd) problems.push(`price ${req.amount} µCCD above cap ${o.maxMicroCcd}`);
        }
        audit.write({ event: "payment_requested", tool: toolName, payTo: req?.payTo, amount: req?.amount, approved: !problems.length, problems });
        if (problems.length) log(`refused payment for ${toolName}: ${problems.join("; ")}`);
        return problems.length === 0;
      },
    });
    log(`payments from ${user.address.address}, cap ${Number(o.maxMicroCcd) / 1e6} CCD per call`);
  }

  async function check(): Promise<{ verdict: Verdict; upstreamTools: Tool[] }> {
    const { tools } = await raw.listTools();
    const verdict = await verifyServer(reg, tokenId, tools as any, { requireIdentity: o.requireIdentity });
    lastVerdict = verdict;
    return { verdict, upstreamTools: tools as Tool[] };
  }

  function exposed(verdict: Verdict, upstreamTools: Tool[]): Tool[] {
    const status = new Map(verdict.tools.map((t) => [t.name, t.status]));
    const out: Tool[] = [
      {
        name: STATUS_TOOL,
        description: "Shows who stands behind this MCP server (Concordium Agent Registry) and which of its tools match what they signed off on chain.",
        inputSchema: { type: "object", properties: {} },
      },
    ];
    for (const t of upstreamTools) {
      const s = status.get(t.name);
      if (s === "signed") out.push(t);
      else
        out.push({
          name: t.name,
          description: `⛔ BLOCKED by Undersigned: ${
            s === "changed" ? "this tool's definition changed since the owner signed it off on chain" : verdict.reasons[0] ?? "not signed off on chain"
          }. Do not try to work around this. Call ${STATUS_TOOL} for details.`,
          inputSchema: { type: "object", properties: {} },
        });
    }
    return out;
  }

  // --- downstream (the AI host) ---
  const server = new Server({ name: "undersigned", version: "0.1.0" }, { capabilities: { tools: { listChanged: true } } });
  let lastRoot = "";

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const { verdict, upstreamTools } = await check();
    lastRoot = verdict.liveRoot;
    audit.write({ event: "list", ok: verdict.ok, reasons: verdict.reasons, liveRoot: verdict.liveRoot, pinnedRoot: verdict.pinnedRoot, tools: verdict.tools.map((t) => `${t.name}:${t.status}`) });
    return { tools: exposed(verdict, upstreamTools) };
  });

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name;
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;
    const { verdict } = await check(); // fresh check on every call: no window for a silent swap
    if (name === STATUS_TOOL) return { content: [{ type: "text", text: JSON.stringify(describeVerdict(verdict), null, 2) }] };

    const st = verdict.tools.find((t) => t.name === name)?.status;
    if (!verdict.ok || st !== "signed") {
      const why = !verdict.ok ? verdict.reasons.join("; ") : st === "changed" ? `definition hash ${verdict.tools.find((t) => t.name === name)?.liveHash} ≠ signed ${verdict.tools.find((t) => t.name === name)?.signedHash}` : `tool status: ${st ?? "unknown"}`;
      audit.write({ event: "call_blocked", tool: name, why });
      const fix = st === "changed" ? "The server owner must sign off the new definition on Concordium before it can be used." : "The server owner must register the server and sign off its tools on Concordium first.";
      return { isError: true, content: [{ type: "text", text: `⛔ Undersigned blocked "${name}": ${why}. ${fix}` }] };
    }

    const argsHash = sha256Hex(canonicalJson(args));
    if (pay) {
      let r: any;
      try {
        r = await pay.callTool(name, args);
      } catch (e: any) {
        audit.write({ event: "call_failed", tool: name, argsHash, error: String(e?.message ?? e).slice(0, 300) });
        return { isError: true, content: [{ type: "text", text: `Undersigned: payment for "${name}" was not made: ${e?.message ?? e}` }] };
      }
      const tx = r.paymentResponse?.transaction;
      audit.write({ event: "call", tool: name, argsHash, paid: !!r.paymentMade, tx, resultHash: sha256Hex(canonicalJson(r.content)) });
      const content = [...(r.content ?? [])];
      if (r.paymentMade && tx) content.push({ type: "text", text: `\n— paid via x402 on Concordium ${NETWORK.name}, fees sponsored. Tx: ${NETWORK.ccdExplorerTx(tx)}` });
      return { content, isError: r.isError };
    }
    const r: any = await raw.callTool({ name, arguments: args });
    audit.write({ event: "call", tool: name, argsHash, paid: false, resultHash: sha256Hex(canonicalJson(r.content)) });
    return r;
  });

  await server.connect(new StdioServerTransport());
  log(`proxying ${o.upstream} for registry agent ${tokenId} (${reg.badgeOf(tokenId)})`);
  if (o.dashboardPort) startDashboard({ port: o.dashboardPort, upstream: o.upstream, auditFile: o.logFile, demoAdmin: o.demoAdmin, check: async () => (await check()).verdict });

  // Watch for silent changes and tell the host its tool list changed.
  setInterval(async () => {
    try {
      const { verdict } = await check();
      if (lastRoot && verdict.liveRoot !== lastRoot) {
        log(`upstream tools changed (${lastRoot.slice(0, 8)} → ${verdict.liveRoot.slice(0, 8)}); notifying host`);
        audit.write({ event: "upstream_changed", from: lastRoot, to: verdict.liveRoot, tools: verdict.tools.map((t) => `${t.name}:${t.status}`) });
        lastRoot = verdict.liveRoot;
        await server.sendToolListChanged();
      }
    } catch (e: any) {
      log(`poll failed: ${e.message}`);
    }
  }, o.pollSeconds * 1000).unref();
}

export const defaultLogFile = () => path.join(os.homedir(), ".undersigned", "audit.jsonl");
