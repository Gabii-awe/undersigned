import { createHash } from "node:crypto";

/** The parts of an MCP tool definition that the model reads or that change behaviour. */
export interface ToolDef {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  annotations?: unknown;
}

export interface Manifest {
  version: 1;
  /** sha256 over the sorted "name\thash" lines, hex */
  root: string;
  tools: { name: string; sha256: string }[];
}

/** Deterministic JSON: object keys sorted recursively, no whitespace (RFC 8785-style for our value space). */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(",")}}`;
}

export const sha256Hex = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

export function toolHash(t: ToolDef): string {
  const { name, title, description, inputSchema, outputSchema, annotations } = t;
  return sha256Hex(canonicalJson({ name, title, description, inputSchema, outputSchema, annotations }));
}

export function buildManifest(tools: ToolDef[]): Manifest {
  const entries = tools.map((t) => ({ name: t.name, sha256: toolHash(t) })).sort((a, b) => (a.name < b.name ? -1 : 1));
  const names = new Set<string>();
  for (const e of entries) {
    if (names.has(e.name)) throw new Error(`duplicate tool name: ${e.name}`);
    names.add(e.name);
  }
  const root = sha256Hex(entries.map((e) => `${e.name}\t${e.sha256}\n`).join(""));
  return { version: 1, root, tools: entries };
}

export type ToolStatus = "signed" | "changed" | "unsigned" | "removed";

/** Compare live tools with the signed manifest. */
export interface ToolDiff { name: string; status: ToolStatus; liveHash?: string; signedHash?: string }

export function diffTools(live: ToolDef[], signed: Manifest): ToolDiff[] {
  const byName = new Map(signed.tools.map((t) => [t.name, t.sha256]));
  const out: ToolDiff[] = live.map((t) => {
    const h = toolHash(t);
    const s = byName.get(t.name);
    return { name: t.name, status: (s === undefined ? "unsigned" : s === h ? "signed" : "changed") as ToolStatus, liveHash: h, signedHash: s };
  });
  const liveNames = new Set(live.map((t) => t.name));
  for (const t of signed.tools) if (!liveNames.has(t.name)) out.push({ name: t.name, status: "removed", liveHash: undefined, signedHash: t.sha256 });
  return out;
}
