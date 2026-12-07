// Local web dashboard: who stands behind the MCP server, which tools match what they signed on chain,
// exactly what changed, and the hash-chained activity log. Binds to 127.0.0.1 only.
import http from "node:http";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { NETWORK } from "./config.js";
import { canonicalJson, sha256Hex } from "./manifest.js";
import type { Verdict } from "./verify.js";

export interface DashboardOptions {
  port: number;
  upstream: string;
  auditFile: string;
  check: () => Promise<Verdict>;
  /** Base URL of the demo server's /admin endpoints (only for the demo). */
  demoAdmin?: string;
}

const PAGE = fileURLToPath(new URL("../assets/dashboard.html", import.meta.url));
const json = (res: http.ServerResponse, code: number, body: unknown) =>
  res
    .writeHead(code, { "content-type": "application/json", "cache-control": "no-store" })
    .end(JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));

/** Reads the audit log and re-checks every link of its hash chain. */
export function readAudit(file: string, limit = 60) {
  if (!fs.existsSync(file)) return { entries: [], total: 0, intact: true, brokenAt: undefined as number | undefined };
  const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  let prev = "0".repeat(64);
  let brokenAt: number | undefined;
  const entries = lines.map((l, i) => {
    const e = JSON.parse(l);
    const { hash, ...body } = e;
    if (brokenAt === undefined && (body.prev !== prev || sha256Hex(canonicalJson(body)) !== hash)) brokenAt = i;
    prev = hash;
    return e;
  });
  return { entries: entries.slice(-limit).reverse(), total: lines.length, intact: brokenAt === undefined, brokenAt };
}

export function startDashboard(o: DashboardOptions) {
  let cache: { at: number; v?: Verdict; err?: string } = { at: 0 };
  const verdict = async () => {
    if (Date.now() - cache.at < 2000) return cache;
    try {
      cache = { at: Date.now(), v: await o.check() };
    } catch (e: any) {
      cache = { at: Date.now(), err: String(e?.message ?? e) };
    }
    return cache;
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    try {
      if (url.pathname === "/" && req.method === "GET") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(fs.readFileSync(PAGE));
        return;
      }
      if (url.pathname === "/api/state" && req.method === "GET") {
        const c = await verdict();
        let demo: unknown;
        if (o.demoAdmin) {
          try {
            demo = await (await fetch(`${o.demoAdmin}/admin/state`, { signal: AbortSignal.timeout(2000) })).json();
          } catch {
            demo = undefined;
          }
        }
        return json(res, 200, {
          upstream: o.upstream,
          network: { name: NETWORK.name, caip2: NETWORK.caip2, registry: `${NETWORK.registry.index},${NETWORK.registry.subindex}` },
          links: {
            explorer: "https://ccdexplorer.io/testnet",
            registry: `https://ccdexplorer.io/testnet/instance/${NETWORK.registry.index}/${NETWORK.registry.subindex}`,
          },
          verdict: c.v,
          error: c.err,
          checkedAt: new Date(c.at).toISOString(),
          audit: readAudit(o.auditFile),
          demo,
        });
      }
      const m = url.pathname.match(/^\/api\/demo\/(evil|update)$/);
      if (m && req.method === "POST" && o.demoAdmin) {
        // Same-origin only: the page sends a custom header that a cross-site form cannot.
        if (req.headers["x-undersigned"] !== "1") return json(res, 403, { error: "missing header" });
        const on = url.searchParams.get("on") === "1" ? "1" : "0";
        const r = await fetch(`${o.demoAdmin}/admin/${m[1]}?on=${on}`, { method: "POST" });
        cache.at = 0;
        return json(res, r.status, await r.json());
      }
      json(res, 404, { error: "not found" });
    } catch (e: any) {
      json(res, 500, { error: String(e?.message ?? e) });
    }
  });
  // A busy port must never take the proxy down with it: the dashboard is optional, the checks are not.
  server.on("error", (e: any) => console.error(`[undersigned] dashboard not started on ${o.port}: ${e?.code ?? e?.message ?? e}`));
  server.listen(o.port, "127.0.0.1", () => console.error(`[undersigned] dashboard on http://127.0.0.1:${o.port}`));
  return server;
}
