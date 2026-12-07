#!/usr/bin/env node
import { Command } from "commander";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildManifest, sha256Hex, type ToolDef } from "./manifest.js";
import { buildCard, cardBytes } from "./card.js";
import { Registry, loadSigner } from "./registry.js";
import { verifyServer } from "./verify.js";
import { runProxy, defaultLogFile } from "./proxy.js";
import { NETWORK } from "./config.js";
import { startDashboard } from "./dashboard.js";
import { proveOwnerIdentity } from "./identity.js";

async function listTools(url: string): Promise<ToolDef[]> {
  const c = new Client({ name: "undersigned-cli", version: "0.1.0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(url)));
  const { tools } = await c.listTools();
  await c.close();
  return tools as ToolDef[];
}

const out = (o: unknown) => console.log(JSON.stringify(o, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
const txLine = (label: string, h: string) => console.error(`  ${label}: ${NETWORK.ccdExplorerTx(h)}`);

const program = new Command().name("undersigned").description("MCP tools a verified human signed off on, on Concordium.");

program
  .command("inspect")
  .argument("<server>", "MCP endpoint URL")
  .description("Print the tool manifest (per-tool SHA-256 and root) of a live MCP server")
  .action(async (server) => out(buildManifest(await listTools(server))));

program
  .command("publish")
  .argument("<server>", "MCP endpoint URL (your server)")
  .requiredOption("--key <file>", "owner wallet export (Concordium Wallet → Export private key)")
  .requiredOption("--card-dir <dir>", "where to write the Agent Card files")
  .requiredOption("--card-base-url <url>", "public URL prefix the card dir is served from")
  .option("--agent <id>", "existing registry agent (badge or token id); omit to register a new one")
  .option("--name <name>", "server name", "MCP server")
  .option("--description <text>", "server description", "MCP tool server")
  .option("--paid", "server has paid tools (x402)", false)
  .option("--identity-proof <file>", "owner's Concordium ID proof from `undersigned prove-identity`, embedded in the card")
  .description("Sign off your server's current tools on chain (registers the server if needed)")
  .action(async (server, o) => {
    const reg = new Registry();
    const owner = loadSigner(o.key);
    const liveTools = await listTools(server);
    const manifest = buildManifest(liveTools);
    console.error(`tools: ${manifest.tools.map((t) => t.name).join(", ")}\nroot:  ${manifest.root}`);
    fs.mkdirSync(o.cardDir, { recursive: true });
    const base = o.cardBaseUrl.endsWith("/") ? o.cardBaseUrl : o.cardBaseUrl + "/";
    const slug = String(o.name).toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const writeCard = (card: unknown, tag: string) => {
      const file = `${slug}-${tag}-${manifest.root.slice(0, 12)}.json`;
      const bytes = cardBytes(card);
      fs.writeFileSync(path.join(o.cardDir, file), bytes);
      return { url: base + file, hash: sha256Hex(bytes), file };
    };
    const identityProof = o.identityProof ? JSON.parse(fs.readFileSync(o.identityProof, "utf8")) : undefined;
    const common = { name: o.name, description: o.description, version: "1.0.0", mcpEndpoint: server, owner: owner.address.address, manifest, definitions: liveTools, paid: !!o.paid, identityProof };

    let tokenId: bigint;
    if (!o.agent) {
      const c0 = writeCard(buildCard({ ...common, cardUrl: "" }), "v0");
      console.error(`registering new agent (card ${c0.file}) …`);
      const r = await reg.register(owner, { agentUri: c0.url, metadataHash: c0.hash });
      tokenId = r.tokenId;
      txLine("register", r.txHash);
    } else {
      tokenId = reg.parseAgentRef(o.agent);
      const a = await reg.agentOf(tokenId);
      if (!a) throw new Error(`agent ${tokenId} not found`);
      if (a.owner !== owner.address.address) throw new Error(`agent ${tokenId} is owned by ${a.owner}, not ${owner.address.address}`);
    }
    const badge = reg.badgeOf(tokenId);
    // A new file name per publish: a CDN still serving the previous card can never be mistaken for this one.
    const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 12);
    const finalUrl = base + `${slug}-${manifest.root.slice(0, 12)}-${stamp}.json`;
    const card = buildCard({ ...common, cardUrl: finalUrl, tokenId, badge });
    const bytes = cardBytes(card);
    fs.writeFileSync(path.join(o.cardDir, path.basename(finalUrl)), bytes);
    const r1 = await reg.setAgentUri(owner, tokenId, finalUrl, sha256Hex(bytes));
    txLine("setAgentURI", r1.txHash);
    const pinned = await reg.getPin(tokenId);
    if (pinned !== manifest.root) {
      const r2 = await reg.setPin(owner, tokenId, manifest.root);
      txLine("setMetadata(undersigned.tools)", r2.txHash);
    }
    out({ agentId: tokenId, badge, owner: owner.address.address, card: finalUrl, root: manifest.root });
  });

program
  .command("prove-identity")
  .requiredOption("--agent <id>", "registry agent (badge or token id) the proof is bound to")
  .requiredOption("--seed <file>", "file with the owner wallet's seed phrase")
  .requiredOption("--identity <file>", "identity object issued by the identity provider (JSON)")
  .option("--ip <n>", "identity provider index", "0")
  .option("--identity-index <n>", "identity index in the wallet", "0")
  .option("--cred <n>", "credential number of the owner account", "0")
  .requiredOption("--out <file>", "where to write the proof")
  .description("Make the owner's zero-knowledge Concordium ID proof (18+, valid ID, lives in the EEA; reveals nothing else)")
  .action(async (o) => {
    const reg = new Registry();
    const tokenId = reg.parseAgentRef(o.agent);
    const a = await reg.agentOf(tokenId);
    if (!a) throw new Error(`agent ${tokenId} not found`);
    const { presentation, check } = await proveOwnerIdentity({
      seedPhrase: fs.readFileSync(o.seed, "utf8").trim(),
      identity: JSON.parse(fs.readFileSync(o.identity, "utf8")),
      ipIndex: Number(o.ip),
      identityIndex: Number(o.identityIndex),
      credNumber: Number(o.cred),
      tokenId,
      owner: a.owner,
      client: reg.client,
    });
    fs.writeFileSync(o.out, JSON.stringify(presentation, null, 2) + "\n");
    console.error(`proof for agent ${tokenId} (owner ${a.owner}) verified against the chain → ${o.out}`);
    out(check);
  });

program
  .command("verify")
  .argument("<server>", "MCP endpoint URL")
  .requiredOption("--agent <id>", "registry agent (badge or token id)")
  .option("--allow-anonymous-owner", "accept an owner who has not proven their identity", false)
  .description("Check a live server against what its owner signed off on chain")
  .action(async (server, o) => {
    const reg = new Registry();
    const v = await verifyServer(reg, reg.parseAgentRef(o.agent), await listTools(server), { requireIdentity: !o.allowAnonymousOwner });
    out(v);
    process.exitCode = v.ok && v.tools.every((t) => t.status === "signed") ? 0 : 1;
  });

program
  .command("revoke")
  .requiredOption("--agent <id>", "registry agent (badge or token id)")
  .requiredOption("--key <file>", "owner wallet export")
  .option("--reason <text>", "reason recorded on chain", "revoked by owner")
  .description("Revoke the server: every Undersigned client stops using it at its next check")
  .action(async (o) => {
    const reg = new Registry();
    const r = await reg.revoke(loadSigner(o.key), reg.parseAgentRef(o.agent), o.reason);
    txLine("revoke", r.txHash);
  });

program
  .command("proxy")
  .argument("<server>", "remote MCP endpoint URL")
  .requiredOption("--agent <id>", "registry agent of that server (badge or token id)")
  .option("--pay-key <file>", "wallet export used to pay for paid tools")
  .option("--max-ccd <n>", "max CCD per call", "1")
  .option("--poll <seconds>", "how often to re-check the upstream tool list", "10")
  .option("--log <file>", "hash-chained audit log", defaultLogFile())
  .option("--dashboard <port>", "serve the local dashboard on 127.0.0.1:<port> (0 = off)", "4410")
  .option("--demo-admin <url>", "demo server base URL, to show the demo toggles in the dashboard")
  .option("--allow-anonymous-owner", "accept servers whose owner has not proven their identity", false)
  .description("Run as a stdio MCP server for Claude/Cursor that only exposes signed-off tools")
  .action(async (server, o) =>
    runProxy({
      upstream: server,
      agent: o.agent,
      userKey: o.payKey,
      maxMicroCcd: BigInt(Math.round(Number(o.maxCcd) * 1e6)),
      pollSeconds: Number(o.poll),
      logFile: o.log,
      dashboardPort: Number(o.dashboard) || undefined,
      demoAdmin: o.demoAdmin,
      requireIdentity: !o.allowAnonymousOwner,
    }),
  );

program
  .command("dashboard")
  .argument("<server>", "MCP endpoint URL")
  .requiredOption("--agent <id>", "registry agent of that server (badge or token id)")
  .option("--port <port>", "port on 127.0.0.1", "4410")
  .option("--log <file>", "audit log written by the proxy", defaultLogFile())
  .option("--demo-admin <url>", "demo server base URL, to show the demo toggles")
  .option("--allow-anonymous-owner", "accept an owner who has not proven their identity", false)
  .description("Open the dashboard on its own (without the stdio proxy): live trust check + the proxy's audit log")
  .action(async (server, o) => {
    const reg = new Registry();
    const tokenId = reg.parseAgentRef(o.agent);
    const c = new Client({ name: "undersigned-dashboard", version: "0.1.0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(server)));
    startDashboard({
      port: Number(o.port),
      upstream: server,
      auditFile: o.log,
      demoAdmin: o.demoAdmin,
      check: async () => verifyServer(reg, tokenId, (await c.listTools()).tools as ToolDef[], { requireIdentity: !o.allowAnonymousOwner }),
    });
  });

program.parseAsync().catch((e) => {
  console.error(`error: ${e?.message ?? e}`);
  process.exit(1);
});
