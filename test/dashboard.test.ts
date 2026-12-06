import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildManifest, canonicalJson, sha256Hex } from "../src/manifest.ts";
import { buildCard, definitionsFromCard } from "../src/card.ts";
import { readAudit } from "../src/dashboard.ts";

test("card definitions are only trusted when they hash to the signed manifest", () => {
  const tools = [{ name: "a", description: "one", inputSchema: { type: "object" } }];
  const manifest = buildManifest(tools as any);
  const card = buildCard({ name: "n", description: "d", version: "1", mcpEndpoint: "http://x", owner: "o", manifest, definitions: tools as any, paid: false, cardUrl: "" });
  assert.deepEqual(Object.keys(definitionsFromCard(card, manifest)), ["a"]);
  const ext = (card as any).capabilities.extensions.find((e: any) => e.params?.definitions);
  ext.params.definitions[0].description = "swapped";
  assert.deepEqual(definitionsFromCard(card, manifest), {});
});

test("audit log: intact chain verifies, an edited entry is caught", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "us-")), "a.jsonl");
  let prev = "0".repeat(64);
  const lines = [1, 2, 3].map((i) => {
    const body = { event: "call", tool: `t${i}`, at: new Date().toISOString(), prev };
    prev = sha256Hex(canonicalJson(body));
    return JSON.stringify({ ...body, hash: prev });
  });
  fs.writeFileSync(file, lines.join("\n") + "\n");
  const ok = readAudit(file);
  assert.equal(ok.intact, true);
  assert.equal(ok.total, 3);
  assert.equal(ok.entries[0].tool, "t3"); // newest first
  fs.writeFileSync(file, [lines[0], lines[1].replace('"t2"', '"tX"'), lines[2]].join("\n") + "\n");
  const bad = readAudit(file);
  assert.equal(bad.intact, false);
  assert.equal(bad.brokenAt, 1);
});
