import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { buildManifest, sha256Hex } from "../src/manifest.ts";
import { buildCard, cardBytes, identityProofFromCard } from "../src/card.ts";
import { identityChallenge, ownerStatement, EEA } from "../src/identity.ts";
import { verifyServer } from "../src/verify.ts";

test("identity challenge is bound to the agent and the owner", () => {
  const a = identityChallenge(1841n, "OWNER");
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.notEqual(a, identityChallenge(1844n, "OWNER"));
  assert.notEqual(a, identityChallenge(1841n, "SOMEONE_ELSE"));
});

test("owner statement proves 18+, valid ID and EEA residence, and reveals nothing", () => {
  const st = ownerStatement(new Date("2026-12-07T00:00:00Z"));
  assert.deepEqual(st.map((s: any) => `${s.type}:${s.attributeTag}`), ["AttributeInRange:dob", "AttributeInRange:idDocExpiresAt", "AttributeInSet:countryOfResidence"]);
  assert.equal((st[1] as any).lower, "20261207");
  assert.ok(EEA.includes("NO") && EEA.includes("DE") && !EEA.includes("US"));
  assert.ok(!st.some((s: any) => s.type === "RevealAttribute"));
});

test("a card without an identity proof is refused when identity is required", async () => {
  const tools = [{ name: "a", description: "one", inputSchema: { type: "object" } }] as any;
  const manifest = buildManifest(tools);
  const card = buildCard({ name: "T", description: "t", version: "1", cardUrl: "", mcpEndpoint: "http://x/mcp", owner: "OWNER", manifest, tokenId: 7n, badge: "B" });
  assert.equal(identityProofFromCard(card), undefined);
  const withProof = buildCard({ name: "T", description: "t", version: "1", cardUrl: "", mcpEndpoint: "http://x/mcp", owner: "OWNER", manifest, identityProof: { x: 1 } });
  assert.deepEqual(identityProofFromCard(withProof), { x: 1 });

  const bytes = cardBytes(card);
  const srv = http.createServer((_q, r) => r.writeHead(200).end(bytes));
  await new Promise<void>((ok) => srv.listen(0, ok));
  try {
    const agent = { tokenId: 7n, owner: "OWNER", agentUri: `http://127.0.0.1:${(srv.address() as any).port}/c.json`, metadataHash: sha256Hex(bytes), status: "Active" };
    const reg = { agentOf: async () => agent, getPin: async () => manifest.root } as any;
    assert.equal((await verifyServer(reg, 7n, tools)).ok, true);
    const strict = await verifyServer(reg, 7n, tools, { requireIdentity: true });
    assert.equal(strict.ok, false);
    assert.match(strict.reasons.join(), /not proven who they are/);
  } finally {
    srv.close();
  }
});
