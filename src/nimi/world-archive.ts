import type { NimiLocalAppAssetRecord, NimiLocalAppAssetsClient } from "@nimiplatform/sdk/app";
import { BrowserSaves } from "@/services/io/browser-saves";
import { getPassiveNimiScope, guardNimiRuntime, isNimiConnectionRequiredResult, onNimiSessionCleared } from "./runtime";

export const ARCHIVE_FORMAT = "fmg.nimi-world-archive/v1";
export const ARCHIVE_INDEX_PATH = "fmg/v1/archive-index.json";
export const ARCHIVE_WORLDS_PREFIX = "fmg/v1/worlds/";
const ASSET_WRITE_CHUNK_BYTES = 512 * 1024;
const MAX_ARCHIVED_WORLDS = 50;

export interface ArchivedWorldStats {
  readonly states: number;
  readonly burgs: number;
  readonly cultures: number;
  readonly rivers: number;
}

export interface ArchivedWorldEntry {
  readonly id: string;
  readonly name: string;
  readonly seed: string;
  readonly mapId: number;
  readonly version: string;
  readonly savedAt: string;
  readonly viewOnly: boolean;
  readonly assetPath: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly compressed: boolean;
  readonly stats?: ArchivedWorldStats;
}

export interface WorldArchiveIndex {
  readonly format: typeof ARCHIVE_FORMAT;
  readonly revision: number;
  readonly updatedAt: string;
  readonly entries: readonly ArchivedWorldEntry[];
}

export type ArchiveAssetsClient = Pick<NimiLocalAppAssetsClient, "stat" | "list" | "write" | "read" | "remove">;

export interface SaveWorldArchiveInput {
  readonly name: string;
  readonly seed: string;
  readonly mapId: number;
  readonly version: string;
  readonly viewOnly: boolean;
  readonly mapData: string;
  readonly stats?: ArchivedWorldStats;
}

export type SaveWorldArchiveResult =
  | { readonly status: "saved"; readonly entry: ArchivedWorldEntry }
  | { readonly status: "connection-required"; readonly reason: string };

export type LoadWorldArchiveResult =
  | { readonly status: "loaded"; readonly entry: ArchivedWorldEntry; readonly blob: Blob }
  | { readonly status: "connection-required"; readonly reason: string }
  | { readonly status: "not-found" };

export type RemoveWorldArchiveResult =
  { readonly status: "removed" } | { readonly status: "connection-required"; readonly reason: string };

interface CachedArchiveState {
  viewKey: string;
  entries: ArchivedWorldEntry[];
  indexSha256: string | null;
  revision: number;
}

let cachedState: CachedArchiveState | null = null;
const dismissedGuestPromptViewKeys = new Set<string>();

onNimiSessionCleared(() => {
  cachedState = null;
  dismissedGuestPromptViewKeys.clear();
});

export function clearWorldArchiveCache(): void {
  cachedState = null;
  dismissedGuestPromptViewKeys.clear();
}

export function isGuestDraftPromptDismissed(viewKey: string | null): boolean {
  return Boolean(viewKey && dismissedGuestPromptViewKeys.has(viewKey));
}

export function dismissGuestDraftPrompt(viewKey: string | null): void {
  if (viewKey) dismissedGuestPromptViewKeys.add(viewKey);
}

export async function computePrefixedSha256(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy.buffer);
  const hex = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
  return `sha256:${hex}`;
}

export async function readAssetBytes(
  assets: Pick<NimiLocalAppAssetsClient, "read">,
  relativePath: string
): Promise<{ asset: NimiLocalAppAssetRecord; bytes: Uint8Array }> {
  const result = await assets.read({ relativePath });
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of result.body) {
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { asset: result.asset, bytes: merged };
}

function asChunkedStream(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  return {
    async *[Symbol.asyncIterator]() {
      if (bytes.byteLength === 0) return;
      for (let offset = 0; offset < bytes.byteLength; offset += ASSET_WRITE_CHUNK_BYTES) {
        yield bytes.subarray(offset, Math.min(bytes.byteLength, offset + ASSET_WRITE_CHUNK_BYTES));
      }
    }
  };
}

function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: unknown; reasonCode?: unknown; status?: unknown; message?: unknown };
  const text =
    `${String(record.code ?? "")} ${String(record.reasonCode ?? "")} ${String(record.message ?? "")}`.toLowerCase();
  return (
    record.status === 404 ||
    text.includes("not-found") ||
    text.includes("not_found") ||
    text.includes("not found") ||
    text.includes("enoent") ||
    text.includes("missing")
  );
}

function isConflictError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: unknown; reasonCode?: unknown; status?: unknown; message?: unknown };
  const text =
    `${String(record.code ?? "")} ${String(record.reasonCode ?? "")} ${String(record.message ?? "")}`.toLowerCase();
  return (
    record.status === 409 ||
    record.status === 412 ||
    text.includes("conflict") ||
    text.includes("precondition") ||
    text.includes("already_exists") ||
    text.includes("already exists") ||
    text.includes("sha256") ||
    text.includes("mismatch")
  );
}

function parseArchiveIndex(bytes: Uint8Array): WorldArchiveIndex {
  const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  if (!parsed || typeof parsed !== "object" || (parsed as { format?: unknown }).format !== ARCHIVE_FORMAT) {
    throw new Error("Invalid Fantasy Map Generator Nimi PC archive index format");
  }
  const index = parsed as WorldArchiveIndex;
  if (!Array.isArray(index.entries) || typeof index.revision !== "number") {
    throw new Error("Corrupted Nimi PC archive index metadata");
  }
  return index;
}

async function readIndex(
  assets: ArchiveAssetsClient
): Promise<{ index: WorldArchiveIndex | null; sha256: string | null }> {
  try {
    const read = await readAssetBytes(assets, ARCHIVE_INDEX_PATH);
    return { index: parseArchiveIndex(read.bytes), sha256: read.asset.sha256 };
  } catch (error) {
    if (isNotFoundError(error)) return { index: null, sha256: null };
    throw error;
  }
}

async function encodeMapPayload(mapData: string): Promise<{ bytes: Uint8Array; compressed: boolean }> {
  if (typeof CompressionStream !== "undefined") {
    try {
      const stream = new Blob([mapData]).stream().pipeThrough(new CompressionStream("gzip"));
      const buf = await new Response(stream).arrayBuffer();
      return { bytes: new Uint8Array(buf), compressed: true };
    } catch {
      // Fallback to uncompressed UTF-8 if CompressionStream fails in an environment.
    }
  }
  return { bytes: new TextEncoder().encode(mapData), compressed: false };
}

function sanitizeSlug(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return cleaned || "world";
}

function buildWorldId(mapId: number, seed: string): string {
  const base = mapId > 0 ? String(mapId) : sanitizeSlug(seed || "map");
  return `w-${base}`;
}

async function commitIndexUpdate(
  assets: ArchiveAssetsClient,
  updater: (current: WorldArchiveIndex | null) => { entries: ArchivedWorldEntry[]; prunePaths: string[] }
): Promise<{ index: WorldArchiveIndex; sha256: string }> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const { index: current, sha256: expectedSha256 } = await readIndex(assets);
    const { entries, prunePaths } = updater(current);
    const nextIndex: WorldArchiveIndex = {
      format: ARCHIVE_FORMAT,
      revision: (current?.revision ?? 0) + 1,
      updatedAt: new Date().toISOString(),
      entries: entries.slice(0, MAX_ARCHIVED_WORLDS)
    };
    const indexBytes = new TextEncoder().encode(`${JSON.stringify(nextIndex, null, 2)}\n`);

    try {
      // SDK contract: NEVER combine `expectedSha256` with `overwrite`.
      const record =
        expectedSha256 !== null
          ? await assets.write({
              relativePath: ARCHIVE_INDEX_PATH,
              body: indexBytes,
              mediaType: "application/json",
              expectedSha256
            })
          : await assets.write({
              relativePath: ARCHIVE_INDEX_PATH,
              body: indexBytes,
              mediaType: "application/json",
              overwrite: false
            });

      for (const obsoletePath of prunePaths) {
        void assets.remove(obsoletePath).catch(() => undefined);
      }
      return { index: nextIndex, sha256: record.sha256 };
    } catch (error) {
      if (attempt === 0 && isConflictError(error)) continue;
      throw error;
    }
  }
  throw new Error("Could not update Nimi PC World Archive index due to concurrent edits.");
}

/**
 * Passive listing: reads the authenticated account's archived worlds ONLY if already connected.
 * Never opens Nimi Center or prompts for sign-in.
 */
export async function listArchivedWorldsPassive(): Promise<{
  connected: boolean;
  viewKey: string | null;
  entries: ArchivedWorldEntry[];
}> {
  const scope = getPassiveNimiScope();
  if (!scope) {
    cachedState = null;
    return { connected: false, viewKey: null, entries: [] };
  }

  const { index, sha256 } = await readIndex(scope.client.storage.assets);
  const entries = [...(index?.entries ?? [])].sort((a, b) => b.savedAt.localeCompare(a.savedAt));
  cachedState = {
    viewKey: scope.viewKey,
    entries,
    indexSha256: sha256,
    revision: index?.revision ?? 0
  };
  return { connected: true, viewKey: scope.viewKey, entries };
}

/** Explicit user-initiated connect & list for the Load dialog. */
export async function connectAndListArchivedWorlds(): Promise<
  | { status: "connected"; viewKey: string; entries: ArchivedWorldEntry[] }
  | { status: "connection-required"; reason: string }
> {
  const guard = await guardNimiRuntime({
    feature: "Nimi PC World Archive",
    action: "storage"
  });
  if (!guard.ok) {
    if (isNimiConnectionRequiredResult(guard)) {
      return { status: "connection-required", reason: guard.reason };
    }
    throw new Error("Nimi PC World Archive unavailable");
  }
  const { index, sha256 } = await readIndex(guard.scope.client.storage.assets);
  const entries = [...(index?.entries ?? [])].sort((a, b) => b.savedAt.localeCompare(a.savedAt));
  cachedState = {
    viewKey: guard.scope.viewKey,
    entries,
    indexSha256: sha256,
    revision: index?.revision ?? 0
  };
  return { status: "connected", viewKey: guard.scope.viewKey, entries };
}

export async function saveWorldToNimiPc(input: SaveWorldArchiveInput): Promise<SaveWorldArchiveResult> {
  const guard = await guardNimiRuntime({
    feature: "Save to Nimi PC World Archive",
    action: "storage"
  });
  if (!guard.ok) {
    if (isNimiConnectionRequiredResult(guard)) {
      return { status: "connection-required", reason: guard.reason };
    }
    throw new Error("Unable to save to Nimi PC");
  }

  const scope = guard.scope;
  if (scope.signal.aborted) {
    return { status: "connection-required", reason: "disconnected" };
  }

  const assets = scope.client.storage.assets;
  const { bytes, compressed } = await encodeMapPayload(input.mapData);
  const sha256 = await computePrefixedSha256(bytes);
  const shortHash = sha256.slice("sha256:".length, "sha256:".length + 12);
  const savedAt = new Date().toISOString();
  const stamp = savedAt.replace(/[^0-9]/g, "").slice(0, 14);
  const id = buildWorldId(input.mapId, input.seed);
  const slug = sanitizeSlug(input.name);
  const ext = compressed ? "map.gz" : "map";
  const assetPath = `${ARCHIVE_WORLDS_PREFIX}${slug}-${stamp}-${shortHash}.${ext}`;

  const written = await assets.write({
    relativePath: assetPath,
    body: bytes.byteLength > ASSET_WRITE_CHUNK_BYTES ? asChunkedStream(bytes) : bytes,
    mediaType: compressed ? "application/gzip" : "text/plain",
    overwrite: true
  });

  if (written.sha256 !== sha256 || written.sizeBytes !== bytes.byteLength) {
    throw new Error(
      `Nimi PC archive verification failed: expected ${sha256} (${bytes.byteLength} B), got ${written.sha256} (${written.sizeBytes} B)`
    );
  }

  const entry: ArchivedWorldEntry = {
    id,
    name: input.name || "Unnamed World",
    seed: input.seed,
    mapId: input.mapId,
    version: input.version,
    savedAt,
    viewOnly: input.viewOnly,
    assetPath,
    sha256,
    sizeBytes: bytes.byteLength,
    compressed,
    ...(input.stats ? { stats: input.stats } : {})
  };

  const committed = await commitIndexUpdate(assets, current => {
    const prev = current?.entries ?? [];
    const existing = prev.find(item => item.id === id);
    const prunePaths = existing && existing.assetPath !== assetPath ? [existing.assetPath] : [];
    const merged = [entry, ...prev.filter(item => item.id !== id)];
    return { entries: merged, prunePaths };
  });

  cachedState = {
    viewKey: scope.viewKey,
    entries: [...committed.index.entries],
    indexSha256: committed.sha256,
    revision: committed.index.revision
  };

  return { status: "saved", entry };
}

export async function loadWorldFromNimiPc(entryId: string): Promise<LoadWorldArchiveResult> {
  const guard = await guardNimiRuntime({
    feature: "Load from Nimi PC World Archive",
    action: "storage"
  });
  if (!guard.ok) {
    if (isNimiConnectionRequiredResult(guard)) {
      return { status: "connection-required", reason: guard.reason };
    }
    throw new Error("Unable to load from Nimi PC");
  }

  const assets = guard.scope.client.storage.assets;
  const { index } = await readIndex(assets);
  const entry = index?.entries.find(item => item.id === entryId);
  if (!entry) return { status: "not-found" };

  const read = await readAssetBytes(assets, entry.assetPath);
  const actualSha = await computePrefixedSha256(read.bytes);
  if (actualSha !== entry.sha256) {
    throw new Error(
      `Archived world integrity check failed for ${entry.name}: expected ${entry.sha256}, got ${actualSha}`
    );
  }

  const copy = new Uint8Array(read.bytes.byteLength);
  copy.set(read.bytes);
  const blob = new Blob([copy.buffer], { type: entry.compressed ? "application/gzip" : "text/plain" });
  return { status: "loaded", entry, blob };
}

export async function removeWorldFromNimiPc(entryId: string): Promise<RemoveWorldArchiveResult> {
  const guard = await guardNimiRuntime({
    feature: "Remove Nimi PC Archived World",
    action: "storage"
  });
  if (!guard.ok) {
    if (isNimiConnectionRequiredResult(guard)) {
      return { status: "connection-required", reason: guard.reason };
    }
    throw new Error("Unable to remove world from Nimi PC");
  }

  const assets = guard.scope.client.storage.assets;
  const committed = await commitIndexUpdate(assets, current => {
    const prev = current?.entries ?? [];
    const target = prev.find(item => item.id === entryId);
    return {
      entries: prev.filter(item => item.id !== entryId),
      prunePaths: target ? [target.assetPath] : []
    };
  });

  cachedState = {
    viewKey: guard.scope.viewKey,
    entries: [...committed.index.entries],
    indexSha256: committed.sha256,
    revision: committed.index.revision
  };
  return { status: "removed" };
}

/**
 * Explicit user-initiated import of a local guest browser save into the authenticated
 * account's Nimi PC World Archive. Never called automatically.
 */
export async function importBrowserDraftToNimiPc(browserSaveId: string): Promise<SaveWorldArchiveResult | null> {
  const saves = await BrowserSaves.list();
  const meta = saves.find(save => save.id === browserSaveId);
  const blob = await BrowserSaves.read(browserSaveId);
  if (!meta || !blob) return null;

  let text: string;
  if (typeof DecompressionStream !== "undefined") {
    try {
      const gunzipped = await new Response(blob.stream().pipeThrough(new DecompressionStream("gzip"))).text();
      text = gunzipped;
    } catch {
      text = await blob.text();
    }
  } else {
    text = await blob.text();
  }

  const headerParts = (text.split("\r\n")[0] ?? "").split("|");
  const seed = headerParts[3] ?? "";
  return saveWorldToNimiPc({
    name: meta.name || "Imported Browser Draft",
    seed,
    mapId: meta.mapId || Date.now(),
    version: meta.version || headerParts[0] || "",
    viewOnly: false,
    mapData: text
  });
}

export function getCachedArchivedWorlds(): readonly ArchivedWorldEntry[] {
  return cachedState?.entries ?? [];
}
