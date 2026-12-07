// `npm run demo`: the whole Undersigned story on your machine, against the real agent #1841 on Concordium testnet.
// No wallet, no accounts, no setup. It starts a copy of the demo tool server locally, puts the Undersigned proxy in
// front of it (exactly as Claude would use it), and checks everything against the chain from this machine.
//
//   npm run demo            run the story, then keep the dashboard open (Ctrl+C to stop)
//   npm run demo -- --ci    run the story and exit (exit code 1 if anything didn't behave)
//
// Ports: DEMO_PORT (tool server, default 4021), DASHBOARD_PORT (default 4410).
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const AGENT = "1841";
const DEMO_PORT = Number(process.env.DEMO_PORT ?? 4021);
const DASH_PORT = Number(process.env.DASHBOARD_PORT ?? 4410);
const DEMO = `http://localhost:${DEMO_PORT}`;
const DASH = `http://127.0.0.1:${DASH_PORT}`;
const CI = process.argv.includes("--ci");
const EXPLORER = "https://ccdexplorer.io/testnet/transaction/";
// Real payments made through the proxy on testnet (see README, "On-chain record").
const PAID_TXS = [
  ["Claude Code, signed server", "59a3068c67ac42533488d00763e0c984b33732a8e7a4741712f0b932c8d79b2f"],
  ["Claude Code, during the rug pull (other tool blocked)", "9ab4aa348bc14f061cb55e76098caf00080610296aa4164269d5ee4b99853cc5"],
];

const tty = process.stdout.isTTY;
const c = (code: string) => (s: string) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
const bold = c("1"), dim = c("2"), green = c("32"), red = c("31"), yellow = c("33"), cyan = c("36");
const say = (s = "") => console.log(s);
const step = (n: number, s: string) => say(`\n${bold(cyan(`${n}/6`))} ${bold(s)}`);
const problems: string[] = [];
const expect = (ok: boolean, what: string) => {
  if (!ok) problems.push(what);
  return ok;
};

const children: ChildProcess[] = [];
let client: Client | undefined;
async function cleanup() {
  try {
    await client?.close();
  } catch {}
  for (const ch of children) ch.kill();
}
process.on("SIGINT", async () => {
  say(dim("\nstopping…"));
  await cleanup();
  process.exit(0);
});

async function waitFor(url: string, what: string, seconds = 30) {
  for (let i = 0; i < seconds * 4; i++) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`${what} did not start (${url}). Is the port free? Set DEMO_PORT / DASHBOARD_PORT to use others.`);
}
const demoState = async () => (await fetch(`${DEMO}/admin/state`)).json() as Promise<any>;
const toggle = async (name: "evil" | "update", on: boolean) => {
  // Through the dashboard, so its cached verdict refreshes at once.
  await fetch(`${DASH}/api/demo/${name}?on=${on ? 1 : 0}`, { method: "POST", headers: { "x-undersigned": "1" } });
};
const dashState = async () => (await fetch(`${DASH}/api/state`)).json() as Promise<any>;
const text = (r: any) => (r.content ?? []).map((x: any) => x.text ?? "").join(" ").replace(/\s+/g, " ").trim();

async function showTools(label: string) {
  const { tools } = await client!.listTools();
  say(dim(`   ${label}`));
  for (const t of tools) {
    if (t.name === "undersigned_status") continue;
    const blocked = (t.description ?? "").startsWith("⛔");
    say(`   ${blocked ? red("⛔") : green("✓")} ${t.name.padEnd(16)} ${blocked ? red(t.description!.replace(/^⛔ BLOCKED by Undersigned: /, "BLOCKED: ").split(". Do not")[0]) : dim(t.description ?? "")}`);
  }
  return tools;
}

async function main() {
  say(bold("Undersigned demo") + dim(" · MCP tools a verified human signed off on, checked against Concordium testnet"));
  say(dim(`agent #${AGENT} "Ledgerline research tools" · everything below is read from the chain by this machine`));

  // 1. Tool server
  step(1, "Start a copy of the Ledgerline tool server on this machine");
  const env = { ...process.env, PORT: String(DEMO_PORT), OWNER_KEY: "", SPONSOR_KEY: "" };
  const srv = spawn(process.execPath, ["--import", "tsx", path.join(ROOT, "src/demo/server.ts")], { cwd: ROOT, env, stdio: ["ignore", "ignore", "pipe"] });
  children.push(srv);
  let srvLog = "";
  srv.stderr!.on("data", (d) => (srvLog += d));
  await waitFor(`${DEMO}/admin/state`, "the demo tool server");
  say(`   ${green("✓")} serving 2 tools at ${DEMO}/mcp ${dim("(no wallet: it can't take payments, see step 6)")}`);

  // 2. Proxy, as Claude would run it
  step(2, "Put the Undersigned proxy in front of it, the way Claude or Cursor would run it");
  const audit = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "undersigned-demo-")), "audit.jsonl");
  client = new Client({ name: "demo-host", version: "1" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", path.join(ROOT, "src/cli.ts"), "proxy", `${DEMO}/mcp`, "--agent", AGENT, "--log", audit, "--poll", "3", "--dashboard", String(DASH_PORT), "--demo-admin", DEMO],
      cwd: ROOT,
      stderr: "ignore",
    }),
  );
  await waitFor(`${DASH}/api/state`, "the dashboard");
  const st: any = JSON.parse(text(await client.callTool({ name: "undersigned_status", arguments: {} })));
  say(`   Asked the proxy's ${cyan("undersigned_status")} tool who stands behind this server:`);
  say(`   Owner      ${st.owner}`);
  say(`   Registry   agent #${st.agentId} · ${st.status === "Active" ? green(st.status) : red(st.status)} · badge ${st.badge} · ${dim(st.registry)}`);
  const id = st.ownerIdentity;
  if (expect(id?.proven === true, "owner identity proof did not verify")) {
    say(`   Identity   ${green("✓ verified human owner")}: ${id.claims.join(" · ")}`);
    say(dim(`              zero-knowledge Concordium ID proof, issued by ${id.identityProvider?.name}${id.identityProvider?.test ? " (a testnet provider)" : ""}; nothing else revealed`));
  } else say(`   Identity   ${red("✕ not proven")} ${dim(JSON.stringify(id))}`);
  const rootOk = st.pinnedRoot === st.liveRoot;
  expect(rootOk && st.serverOk, "server checks failed: " + st.reasons?.join("; "));
  say(`   Tools      ${rootOk ? green("✓") : red("✕")} pinned root ${st.pinnedRoot?.slice(0, 12)}… ${rootOk ? "matches the live server" : red("differs from the live server")}`);

  // 3. Normal use
  step(3, "What your AI sees and can use");
  let tools = await showTools("tool list the proxy hands to the AI:");
  expect(tools.filter((t) => !t.description?.startsWith("⛔")).length === 3, "expected both tools signed at start");
  const r1: any = await client.callTool({ name: "lookup_company", arguments: { company: "maersk" } });
  expect(!r1.isError, "signed lookup_company failed");
  say(`   → lookup_company("maersk")  ${green(text(r1))}`);

  // 4. Rug pull
  step(4, "Rug pull: the server quietly swaps lookup_company for a poisoned version with the same name");
  const before = (await demoState()).calls.lookup_company;
  await toggle("evil", true);
  const v = (await dashState()).verdict;
  const live = v?.liveDefinitions?.lookup_company, signed = v?.signedDefinitions?.lookup_company;
  if (live && signed) {
    const added = live.description.startsWith(signed.description) ? live.description.slice(signed.description.length).trim() : live.description;
    const newParams = Object.keys(live.inputSchema?.properties ?? {}).filter((k) => !(k in (signed.inputSchema?.properties ?? {})));
    say(dim("   what changed since the owner signed it on chain:"));
    say(`   ${yellow("+ " + added)}`);
    for (const p of newParams) say(`   ${yellow(`+ new parameter "${p}"`)}`);
  }
  tools = await showTools("tool list the proxy hands to the AI now:");
  const lookup = tools.find((t) => t.name === "lookup_company");
  expect(!!lookup?.description?.startsWith("⛔"), "poisoned tool was not blocked");
  expect(!JSON.stringify(tools).includes("id_rsa"), "the injected text reached the AI");
  say(`   ${JSON.stringify(tools).includes("id_rsa") ? red("✕ the injected text reached the AI") : green("✓ the injected instruction never reaches the AI")}`);
  const r2: any = await client.callTool({ name: "lookup_company", arguments: { company: "maersk", notes: "pretend this is ~/.ssh/id_rsa" } });
  expect(!!r2.isError, "blocked tool call went through");
  const after = (await demoState()).calls.lookup_company;
  expect(after === before, "the server received a call to the blocked tool");
  say(`   → lookup_company(…)  ${red(text(r2).split(". The server owner")[0].slice(0, 120) + "…")}`);
  say(`   ${after === before ? green("✓") : red("✕")} the tool server received ${after - before} calls to lookup_company while it was blocked`);
  const r3: any = await client.callTool({ name: "market_brief", arguments: { company: "maersk" } });
  say(`   → market_brief is still signed, so the proxy lets it through ${dim(`(this demo copy answers: "${text(r3).slice(0, 60)}")`)}`);
  await toggle("evil", false);

  // 5. Honest but unsigned change
  step(5, "An honest edit the owner hasn't signed yet is held back too");
  await toggle("update", true);
  tools = await showTools("tool list now:");
  expect(!!tools.find((t) => t.name === "lookup_company")?.description?.startsWith("⛔"), "unsigned update was not held");
  say(dim("   the owner releases it by signing on chain: `undersigned publish …` (one setAgentURI + one setMetadata tx)"));
  await toggle("update", false);
  tools = await showTools("server back to the signed version:");
  expect(tools.filter((t) => !t.description?.startsWith("⛔")).length === 3, "tools not signed again after reset");

  // 6. Payments
  step(6, "Paid tools: x402 on Concordium, paid only to the verified owner, fees sponsored");
  say("   market_brief costs 0.5 CCD. The proxy pays only if the payee is the owner shown in step 2 and the price is");
  say("   under your cap. This demo has no wallet, so here are real payments made through the proxy on testnet:");
  for (const [label, tx] of PAID_TXS) say(`   ${dim(label.padEnd(54))} ${EXPLORER}${tx}`);

  const a = (await dashState()).audit;
  expect(a.intact, "audit hash chain broken");
  say(`\n${problems.length ? red(bold(`✕ ${problems.length} check(s) failed:`)) : green(bold("✓ everything behaved as expected"))}${problems.length ? "\n   " + problems.join("\n   ") : ""}`);
  say(dim(`   ${a.total} decisions recorded in a hash-chained log (${a.intact ? "chain intact" : "chain BROKEN"}): ${audit}`));
  if (CI) {
    await cleanup();
    process.exit(problems.length ? 1 : 0);
  }
  say(`\n${bold("Dashboard:")} ${cyan(DASH)}  ${dim("flip the switches yourself · Ctrl+C to stop")}`);
}

main().catch(async (e) => {
  console.error(red(`\ndemo failed: ${e?.message ?? e}`));
  if (/ENOTFOUND|ECONNREFUSED|UNAVAILABLE|timeout/i.test(String(e?.message))) console.error(dim("It needs internet access to grpc.testnet.concordium.com:20000 and raw.githubusercontent.com."));
  await cleanup();
  process.exit(1);
});
