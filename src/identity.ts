// Owner identity: a zero-knowledge Concordium ID proof that the person who owns the registry agent is an adult
// with a valid ID document, resident in the EEA, without revealing their name, birth date or document number.
// The proof is a Web3 ID verifiable presentation made from the owner account's own credential, and its challenge
// is bound to this registry agent and owner, so it can't be copied to another server.
import * as sdk from "@concordium/web-sdk";
import { NETWORK } from "./config.js";
import { sha256Hex } from "./manifest.js";

export const ID_POLICY = "undersigned-identity-v1";
export const EEA = [...sdk.EU_MEMBERS, "IS", "LI", "NO"].sort();
const NET = (NETWORK.name === "testnet" ? "Testnet" : "Mainnet") as sdk.Network;

/** The challenge ties a proof to one agent of one registry, owned by one account. */
export function identityChallenge(tokenId: bigint, owner: string): string {
  return sha256Hex(`${ID_POLICY}|${NETWORK.caip2}|${NETWORK.registry.index},${NETWORK.registry.subindex}|${tokenId}|${owner}`);
}

/** What the owner proves. Nothing is revealed; each line is a range or set-membership proof. */
export function ownerStatement(today = new Date()): sdk.AtomicStatementV2[] {
  const b = new sdk.AccountStatementBuild();
  b.addMinimumAge(18);
  b.documentExpiryNoEarlierThan(today.toISOString().slice(0, 10).replace(/-/g, ""));
  b.addMembership("countryOfResidence" as any, EEA);
  return b.getStatement() as sdk.AtomicStatementV2[];
}

export interface ProveInput {
  seedPhrase: string;
  /** The identity object the identity provider issued (attributeList is what's needed). */
  identity: { attributeList: sdk.AttributeList };
  ipIndex: number;
  identityIndex: number;
  credNumber: number;
  tokenId: bigint;
  owner: string;
  client: sdk.ConcordiumGRPCClient;
}

/**
 * Builds the owner's proof and checks it against the chain before returning it. Wallets derive the per-attribute
 * commitment randomness from the attribute's index; older scripts in this repo derived it from the attribute's name,
 * so both are tried and the one that verifies is kept.
 */
export async function proveOwnerIdentity(i: ProveInput): Promise<{ presentation: unknown; check: IdentityCheck }> {
  const g = await i.client.getCryptographicParameters();
  const w = sdk.ConcordiumHdWallet.fromSeedPhrase(i.seedPhrase, NET);
  const credId = w.getCredentialId(i.ipIndex, i.identityIndex, i.credNumber, g).toString("hex");
  const statement = ownerStatement();
  const request = { challenge: identityChallenge(i.tokenId, i.owner), credentialStatements: [{ id: sdk.createAccountDID(NET, credId), statement }] };
  const derivations: [string, (tag: string) => unknown][] = [
    ["index", (tag) => (sdk.AttributesKeys as any)[tag]],
    ["name", (tag) => tag],
  ];
  let last: IdentityCheck | undefined;
  for (const [, key] of derivations) {
    const randomness = Object.fromEntries(statement.map((s) => [s.attributeTag, w.getAttributeCommitmentRandomness(i.ipIndex, i.identityIndex, i.credNumber, key(s.attributeTag as string) as any).toString("hex")]));
    const ci = sdk.createAccountCommitmentInput(statement, i.ipIndex, i.identity.attributeList, randomness as any);
    const vp = sdk.getVerifiablePresentation({ request: request as any, globalContext: g, commitmentInputs: [ci] });
    const presentation = JSON.parse(vp.toString());
    last = await verifyOwnerIdentity(i.client, presentation, i.tokenId, i.owner);
    if (last.ok) return { presentation, check: last };
  }
  throw new Error(`proof did not verify: ${last?.problems.join("; ")}`);
}

export interface IdentityCheck {
  ok: boolean;
  problems: string[];
  /** Human-readable claims that were proven (nothing else about the owner is revealed). */
  claims: string[];
  credId?: string;
  issuer?: { index: number; name?: string; test: boolean };
  policy: string;
}

const ymd = (s: string) => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
const cache = new Map<string, { at: number; v: IdentityCheck }>();

/** Verifies an owner's proof: bound to this agent and owner, made from the owner account's credential, valid on chain. */
export async function verifyOwnerIdentity(client: sdk.ConcordiumGRPCClient, presentation: unknown, tokenId: bigint, owner: string): Promise<IdentityCheck> {
  const text = typeof presentation === "string" ? presentation : JSON.stringify(presentation);
  const key = sha256Hex(`${tokenId}|${owner}|${text}`);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.v;

  const out: IdentityCheck = { ok: false, problems: [], claims: [], policy: ID_POLICY };
  try {
    const vp = sdk.VerifiablePresentation.fromString(text);
    if (vp.presentationContext !== identityChallenge(tokenId, owner)) out.problems.push("proof was made for a different agent or owner");
    if (vp.verifiableCredential.length !== 1) out.problems.push("expected exactly one credential");
    const cred: any = vp.verifiableCredential[0];
    const m = String(cred?.credentialSubject?.id ?? "").match(/^did:ccd:(\w+):cred:([0-9a-f]+)$/);
    if (!m) out.problems.push("not an account credential proof");
    else {
      out.credId = m[2];
      if (m[1] !== NETWORK.name) out.problems.push(`credential is on ${m[1]}, not ${NETWORK.name}`);
      // The credential must be one of the owner account's own credentials.
      const info: any = await client.getAccountInfo(sdk.AccountAddress.fromBase58(owner));
      const creds = Object.values(info.accountCredentials ?? {}).map((c: any) => c.value?.contents?.credId ?? c.value?.contents?.regId);
      if (!creds.includes(m[2])) out.problems.push("credential does not belong to the owner account");
    }
    const ip = Number(String(cred?.issuer ?? "").match(/:idp:(\d+)$/)?.[1]);
    if (Number.isFinite(ip)) {
      let name: string | undefined;
      for await (const p of client.getIdentityProviders()) if (p.ipIdentity === ip) name = p.ipDescription.name;
      out.issuer = { index: ip, name, test: /test/i.test(name ?? "") };
    }
    const pub = await sdk.getPublicData(client, NET, vp);
    if (pub.some((p) => p.status !== 0)) out.problems.push("credential is not active");
    // Throws if any proof is invalid; returns the statements that were actually proven.
    const req: any = sdk.verifyPresentation(vp, await client.getCryptographicParameters(), pub.map((p) => p.inputs));
    const proven: any[] = req.credentialStatements?.[0]?.statement ?? [];
    const find = (type: string, tag: string) => proven.find((s) => s.type === type && s.attributeTag === tag);
    const age = find("AttributeInRange", "dob");
    if (age && String(age.upper) <= sdk.getPastDate(18, 1)) out.claims.push("18 or older");
    else out.problems.push("no proof of age 18+");
    const exp = find("AttributeInRange", "idDocExpiresAt");
    if (exp) out.claims.push(`ID document valid on ${ymd(String(exp.lower))}`);
    else out.problems.push("no proof of a valid ID document");
    const res = find("AttributeInSet", "countryOfResidence");
    if (res && res.set.every((c: string) => EEA.includes(c))) out.claims.push("lives in the EEA");
    else out.problems.push("no proof of EEA residence");
    if (proven.some((s) => s.type === "RevealAttribute")) out.problems.push("proof reveals attributes (policy reveals none)");
  } catch (e: any) {
    out.problems.push(`proof invalid: ${e?.message ?? e}`);
  }
  out.ok = out.problems.length === 0;
  cache.set(key, { at: Date.now(), v: out });
  return out;
}
