import { ConcordiumGRPCNodeClient, credentials } from "@concordium/web-sdk/nodejs";
import * as sdk from "@concordium/web-sdk";
import fs from "node:fs";
const c = new ConcordiumGRPCNodeClient("grpc.testnet.concordium.com", 20000, credentials.createSsl());
const WP = "https://wallet-proxy.testnet.concordium.com";
const bal = async (a: string) => { try { const i = await c.getAccountInfo(sdk.AccountAddress.fromBase58(a)); return Number(i.accountAmount.microCcdAmount) / 1e6; } catch { return undefined; } };
for (const n of ["owner", "user", "sponsor"]) {
  const a = JSON.parse(fs.readFileSync(`.secrets/${n}.export`, "utf8")).value.address;
  let b = await bal(a);
  for (let i = 0; b === undefined && i < 30; i++) { await new Promise((r) => setTimeout(r, 4000)); b = await bal(a); }
  if (b === undefined) { console.log(n, a, "NOT ON CHAIN YET"); continue; }
  if (b > 0) { console.log(n, a, "balance", b); continue; }
  const r = await fetch(`${WP}/v0/testnetGTUDrop/${a}`, { method: "PUT" });
  console.log(n, a, "faucet", r.status, (await r.text()).slice(0, 200));
}
