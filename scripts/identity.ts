// Creates a Concordium TESTNET test identity (Test IDP, no personal data) and up to 3 accounts from one seed.
// Usage: tsx scripts/identity.ts request | fetch <code_uri> | accounts
import * as sdk from "@concordium/web-sdk";
import { ConcordiumGRPCNodeClient, credentials } from "@concordium/web-sdk/nodejs";
import { generateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english";
import fs from "node:fs";

const NET = "Testnet" as const;
const WP = "https://wallet-proxy.testnet.concordium.com";
const DIR = ".secrets";
const SEED = `${DIR}/seed.txt`;
const REDIRECT = "http://localhost:4999/confirm-identity";
const IDP_INDEX = 0; // "Test IDP (Personal)"
const client = new ConcordiumGRPCNodeClient("grpc.testnet.concordium.com", 20000, credentials.createSsl());

const seed = () => {
  if (!fs.existsSync(SEED)) fs.writeFileSync(SEED, generateMnemonic(wordlist, 256), { mode: 0o600 });
  return fs.readFileSync(SEED, "utf8").trim();
};
const idp = async () => {
  const all: any[] = await (await fetch(`${WP}/v1/ip_info`)).json();
  const p = all.find((x) => x.ipInfo.ipIdentity === IDP_INDEX);
  if (!p) throw new Error("Test IDP not found");
  return p;
};
const arThreshold = (n: number) => Math.min(n - 1, 255);

const cmd = process.argv[2];
if (cmd === "request") {
  const p = await idp();
  const w = sdk.ConcordiumHdWallet.fromSeedPhrase(seed(), NET);
  const global = await client.getCryptographicParameters();
  const req = sdk.createIdentityRequestWithKeys({
    arsInfos: p.arsInfos,
    arThreshold: arThreshold(Object.keys(p.arsInfos).length),
    ipInfo: p.ipInfo,
    globalContext: global,
    idCredSec: w.getIdCredSec(IDP_INDEX, 0).toString("hex"),
    prfKey: w.getPrfKey(IDP_INDEX, 0).toString("hex"),
    blindingRandomness: w.getSignatureBlindingRandomness(IDP_INDEX, 0).toString("hex"),
  });
  const url = `${p.metadata.issuanceStart}?${new URLSearchParams({ scope: "identity", response_type: "code", redirect_uri: REDIRECT, state: JSON.stringify({ idObjectRequest: req }) })}`;
  const r = await fetch(url, { redirect: "manual" });
  console.log("status", r.status);
  console.log("location", r.headers.get("location"));
  if (r.status !== 302 && r.status !== 303) console.log((await r.text()).slice(0, 1500));
} else if (cmd === "fetch") {
  const codeUri = process.argv[3];
  for (let i = 0; i < 40; i++) {
    const j: any = await (await fetch(codeUri)).json();
    if (j.status === "done") {
      fs.writeFileSync(`${DIR}/identity.json`, JSON.stringify(j.token.identityObject.value), { mode: 0o600 });
      console.log("identity saved");
      process.exit(0);
    }
    if (j.status === "error") throw new Error(j.detail);
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error("timed out");
} else if (cmd === "accounts") {
  const p = await idp();
  const phrase = seed();
  const w = sdk.ConcordiumHdWallet.fromSeedPhrase(phrase, NET);
  const identity = JSON.parse(fs.readFileSync(`${DIR}/identity.json`, "utf8"));
  const global = await client.getCryptographicParameters();
  const names = ["owner", "user", "sponsor"];
  for (let credNumber = 0; credNumber < names.length; credNumber++) {
    const name = names[credNumber];
    const file = `${DIR}/${name}.export`;
    if (fs.existsSync(file)) { console.log(name, "exists"); continue; }
    const publicKey = w.getAccountPublicKey(IDP_INDEX, 0, credNumber).toString("hex");
    const attributeRandomness: Record<string, string> = {};
    for (const k of Object.keys(sdk.AttributesKeys).filter((k) => isNaN(Number(k))))
      // Derive from the attribute's index, as Concordium wallets do (accounts made before Dec 7 used the name;
      // src/identity.ts handles both when proving).
      attributeRandomness[k] = w.getAttributeCommitmentRandomness(IDP_INDEX, 0, credNumber, (sdk.AttributesKeys as any)[k]).toString("hex");
    const tx = sdk.createCredentialPayloadNoSeed(
      {
        revealedAttributes: [],
        idObject: identity,
        globalContext: global,
        credNumber,
        ipInfo: p.ipInfo,
        arsInfos: p.arsInfos,
        attributeRandomness,
        credentialPublicKeys: { keys: { 0: { schemeId: "Ed25519", verifyKey: publicKey } }, threshold: 1 },
        idCredSec: w.getIdCredSec(IDP_INDEX, 0).toString("hex"),
        prfKey: w.getPrfKey(IDP_INDEX, 0).toString("hex"),
        sigRetrievelRandomness: w.getSignatureBlindingRandomness(IDP_INDEX, 0).toString("hex"),
      } as any,
      sdk.TransactionExpiry.futureMinutes(60),
    );
    const signKey = w.getAccountSigningKey(IDP_INDEX, 0, credNumber).toString("hex");
    const sig = await sdk.signCredentialTransaction(tx, signKey);
    const payload = sdk.serializeCredentialDeploymentPayload([sig], tx);
    const hash = await client.sendCredentialDeploymentTransaction(payload, tx.expiry);
    const address = sdk.getAccountAddress(tx.unsignedCdi.credId).address;
    // Same shape as the Concordium Wallet for Web key export, so loadSigner() reads it.
    const exp = {
      type: "concordium-browser-wallet-account", v: 0, environment: "testnet",
      value: { accountKeys: { keys: { 0: { keys: { 0: { signKey, verifyKey: publicKey } }, threshold: 1 } }, threshold: 1 }, credentials: { 0: tx.unsignedCdi.credId }, address },
    };
    fs.writeFileSync(file, JSON.stringify(exp, null, 2), { mode: 0o600 });
    console.log(name, address, "credential tx", sdk.TransactionHash.toHexString(hash));
  }
}
