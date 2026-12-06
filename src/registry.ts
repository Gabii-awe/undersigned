// Direct reads and writes against the CIS-8004 Agent Registry over the node's gRPC API.
// No hosted service sits between the verifier and the chain.
import { ConcordiumGRPCNodeClient, credentials } from "@concordium/web-sdk/nodejs";
import * as sdk from "@concordium/web-sdk";
import { tokenAddressFromBase58, tokenAddressToBase58, deserializeCIS2EventsFromSummary } from "@concordium/web-sdk/cis2";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { NETWORK, PIN_KEY } from "./config.js";

const toAB = (u: Uint8Array): ArrayBuffer => u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer;
const SCHEMA = toAB(fs.readFileSync(fileURLToPath(new URL("../assets/cis8004.schema.bin", import.meta.url))));
const CN = sdk.ContractName.fromString("CIS-8004");
const bigintSafe = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);

export interface AgentRecord {
  tokenId: bigint;
  badge: string; // CIS-2 token address, Base58Check
  owner: string;
  agentUri?: string;
  metadataHash?: string; // hex
  status: "Active" | "Revoked";
  registeredAt?: string;
  revokedAt?: string;
  revocationReason?: string;
}

export const tokenIdHex = (id: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(id);
  return b.toString("hex");
};

const opt = <T>(o: any): T | undefined => (o && "Some" in o ? o.Some[0] : undefined);
const bytesHex = (a: unknown) => (Array.isArray(a) ? Buffer.from(a.map((x) => Number(x))).toString("hex") : undefined);

export class Registry {
  readonly client: ConcordiumGRPCNodeClient;
  readonly address = sdk.ContractAddress.create(NETWORK.registry.index, NETWORK.registry.subindex);

  constructor(client?: ConcordiumGRPCNodeClient) {
    this.client = client ?? new ConcordiumGRPCNodeClient(NETWORK.grpcHost, NETWORK.grpcPort, credentials.createSsl());
  }

  badgeOf(tokenId: bigint): string {
    return tokenAddressToBase58({ contract: this.address, id: tokenIdHex(tokenId) });
  }

  /** Accepts a Base58 badge (token address) or a plain token id. */
  parseAgentRef(ref: string): bigint {
    if (/^\d+$/.test(ref)) return BigInt(ref);
    const ta = tokenAddressFromBase58(ref);
    if (ta.contract.index !== this.address.index || ta.contract.subindex !== this.address.subindex)
      throw new Error(`badge ${ref} belongs to contract <${ta.contract.index},${ta.contract.subindex}>, not the trusted registry <${this.address.index},${this.address.subindex}>`);
    return Buffer.from(ta.id, "hex").readBigUInt64LE();
  }

  private async view(fn: string, param: unknown): Promise<any> {
    const ep = sdk.EntrypointName.fromString(fn);
    const ps = sdk.getUpdateContractParameterSchema(SCHEMA, CN, ep);
    const res: any = await this.client.invokeContract({
      contract: this.address,
      method: sdk.ReceiveName.create(CN, ep),
      parameter: sdk.serializeTypeValue(param, toAB(ps)),
    });
    if (res.tag !== "success") throw new Error(`${fn} failed: ${JSON.stringify(res.reason, bigintSafe)}`);
    return sdk.deserializeReceiveReturnValue(toAB(sdk.ReturnValue.toBuffer(res.returnValue)), SCHEMA, CN, ep);
  }

  async agentOf(tokenId: bigint): Promise<AgentRecord | undefined> {
    const r = opt<any>(await this.view("agentOf", tokenIdHex(tokenId)));
    if (!r) return undefined;
    return {
      tokenId,
      badge: this.badgeOf(tokenId),
      owner: r.owner_account,
      agentUri: opt<string>(r.agent_uri),
      metadataHash: bytesHex(opt(r.metadata_hash)),
      status: "Active" in r.status ? "Active" : "Revoked",
      registeredAt: r.registered_at,
      revokedAt: opt<string>(r.revoked_at),
      revocationReason: opt<string>(r.revocation_reason),
    };
  }

  async getMetadata(tokenId: bigint, key: string): Promise<string | undefined> {
    return bytesHex(opt(await this.view("getMetadata", { key, token_id: tokenIdHex(tokenId) })));
  }

  /** The pin is stored as 64 hex characters: the registry rejects values containing ASCII control bytes (error -7208, checked Dec 6). */
  async getPin(tokenId: bigint): Promise<string | undefined> {
    const hex = await this.getMetadata(tokenId, PIN_KEY);
    if (!hex) return undefined;
    const text = Buffer.from(hex, "hex").toString("latin1");
    return /^[0-9a-f]{64}$/.test(text) ? text : undefined;
  }

  // ---- writes (signed by the owner's account) ----

  private async update(fn: string, param: unknown, signer: Signer, energy = 30_000n) {
    const ep = sdk.EntrypointName.fromString(fn);
    const ps = sdk.getUpdateContractParameterSchema(SCHEMA, CN, ep);
    const contract = await sdk.Contract.create(this.client, this.address);
    const hash = await contract.createAndSendUpdateTransaction(
      ep,
      () => toAB(sdk.Parameter.toBuffer(sdk.serializeTypeValue(param, toAB(ps)))),
      { senderAddress: signer.address, energy: sdk.Energy.create(energy) },
      undefined,
      signer.signer,
    );
    const outcome = await this.client.waitForTransactionFinalization(hash);
    const summary: any = outcome.summary;
    if (summary.transactionType === "failed" || summary.rejectReason)
      throw new Error(`${fn} rejected: ${JSON.stringify(summary.rejectReason ?? summary, bigintSafe)}`);
    return { txHash: sdk.TransactionHash.toHexString(hash), summary };
  }

  /** Note: the testnet registry rejects any non-empty initial_metadata (error -7208, checked Dec 6), so the pin is set afterwards. */
  async register(signer: Signer, args: { agentUri: string; metadataHash: string }) {
    const res = await this.update(
      "register",
      {
        agent_uri: { Some: [args.agentUri] },
        external_reference: { None: [] },
        initial_metadata: [],
        metadata_hash: { Some: [[...Buffer.from(args.metadataHash, "hex")]] },
      },
      signer,
      60_000n,
    );
    const events = deserializeCIS2EventsFromSummary(res.summary) as any[];
    const mint = events.find((e) => e.type === 1 /* Mint */ || e.type === "mint" || e.tokenId !== undefined);
    if (!mint) throw new Error(`register: no mint event found in ${res.txHash}`);
    // CIS-2 event token ids carry a 1-byte length prefix ("08" + 8 LE bytes).
    const raw = Buffer.from(mint.tokenId, "hex");
    const tokenId = (raw.length === 9 ? raw.subarray(1) : raw).readBigUInt64LE();
    return { ...res, tokenId };
  }

  setPin(signer: Signer, tokenId: bigint, root: string) {
    if (!/^[0-9a-f]{64}$/.test(root)) throw new Error("root must be 64 lowercase hex chars");
    return this.update("setMetadata", { key: PIN_KEY, token_id: tokenIdHex(tokenId), value: [...Buffer.from(root, "latin1")] }, signer);
  }

  setAgentUri(signer: Signer, tokenId: bigint, agentUri: string, metadataHash: string) {
    return this.update(
      "setAgentURI",
      { agent_uri: { Some: [agentUri] }, metadata_hash: { Some: [[...Buffer.from(metadataHash, "hex")]] }, token_id: tokenIdHex(tokenId) },
      signer,
    );
  }

  revoke(signer: Signer, tokenId: bigint, reason: string) {
    return this.update("revoke", { reason: { Some: [reason] }, token_id: tokenIdHex(tokenId) }, signer);
  }
}

export interface Signer {
  address: sdk.AccountAddress.Type;
  signer: sdk.AccountSigner;
  /** ed25519 sign key, hex (needed by the x402 facilitator) */
  signKeyHex: string;
}

/** Loads a key file exported from the Concordium Wallet for Web (Export private key). */
export function loadSigner(path: string): Signer {
  const raw = fs.readFileSync(path, "utf8");
  const wallet = sdk.parseWallet(raw);
  const keys: any = wallet.value.accountKeys.keys;
  const signKeyHex: string = keys[0].keys[0].signKey;
  return { address: sdk.AccountAddress.fromBase58(wallet.value.address), signer: sdk.buildAccountSigner(wallet), signKeyHex };
}
