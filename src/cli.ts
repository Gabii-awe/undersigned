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
  .description("Sign off your server's current tools on chain (registers the server if needed)")
  .action(async (server, o) => {
    const reg = new Registry();
    const owner = loadSigner(o.key);
    const manifest = buildManifest(await listTools(server));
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
    const common = { name: o.name, description: o.description, version: "1.0.0", mcpEndpoint: server, owner: owner.address.address, manifest, paid: !!o.paid };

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
    const finalUrl = base + `${slug}-${manifest.root.slice(0, 12)}.json`;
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
  .command("verify")
  .argument("<server>", "MCP endpoint URL")
  .requiredOption("--agent <id>", "registry agent (badge or token id)")
  .description("Check a live server against what its owner signed off on chain")
  .action(async (server, o) => {
    const reg = new Registry();
    const v = await verifyServer(reg, reg.parseAgentRef(o.agent), await listTools(server));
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
  .description("Run as a stdio MCP server for Claude/Cursor that only exposes signed-off tools")
  .action(async (server, o) =>
    runProxy({
      upstream: server,
      agent: o.agent,
      userKey: o.payKey,
      maxMicroCcd: BigInt(Math.round(Number(o.maxCcd) * 1e6)),
      pollSeconds: Number(o.poll),
      logFile: o.log,
    }),
  );

program.parseAsync().catch((e) => {
  console.error(`error: ${e?.message ?? e}`);
  process.exit(1);
});
