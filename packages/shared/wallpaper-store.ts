/**
 * DreamSkin wallpaper store: upstream proxy (DreamSkin's API sends no CORS
 * headers, so the browser only talks to this local server), ZIP integrity
 * validation, local disk cache, colour extraction and first-paint page injection.
 *
 * Node-bound (fs/zlib/http/https/tls/crypto); vendored into the Pi extension via
 * apps/pi-extension/vendor.sh. Shared by every Bun and Pi server surface.
 *
 * Safety rules:
 * - Upstream URLs are built here from fixed paths on `api.dreamskin.cc` only;
 *   callers can only supply a `ver_...` id, never a URL (no open proxy / SSRF).
 * - ZIP <= 32 MiB, <= 32 entries, total uncompressed <= 64 MiB, no symlinks, no
 *   absolute paths or `..` traversal, full-archive SHA-256 and per-file manifest
 *   SHA-256/size verified, image magic bytes checked (png/jpeg/webp only).
 * - `theme.css` from the package is NEVER read, written to cache or served.
 * - Images are never bundled into Plannotator; they are downloaded by the user's
 *   own action into their data dir. Author, licence and source URL are kept in
 *   `meta.json` and shown in the UI.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { get as httpGet } from "node:http";
import { get as httpsGet } from "node:https";
import { connect as tlsConnect } from "node:tls";
import { dirname, isAbsolute, join } from "node:path";
import { inflateRawSync } from "node:zlib";
import {
  checkWallpaperSourceId,
  DEFAULT_WALLPAPER_CONFIG,
  DREAMSKIN_VERSION_PATTERN,
  dreamSkinToPalette,
  flattenHex,
  overlayDefaultForTaskMode,
  paletteToCssVars,
  parseColorHex,
  WALLPAPER_CSS,
  wallpaperEnabledForSurface,
  wallpaperPanelVars,
  wallpaperToSave,
  type DreamSkinArt,
  type DreamSkinColors,
  type WallpaperConfig,
  type WallpaperSurface,
} from "@plannotator/core/wallpaper";
import { loadConfig, saveConfig } from "./config";
import { getPlannotatorDataDir } from "./data-dir";

export const DREAMSKIN_API_ORIGIN = "https://api.dreamskin.cc";
export const MAX_ZIP_BYTES = 32 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 32;
export const MAX_UNZIPPED_BYTES = 64 * 1024 * 1024;
export const MAX_LOCAL_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_THUMB_BYTES = 12 * 1024 * 1024;
const CACHE_BUDGET_BYTES = 500 * 1024 * 1024;
const LIST_CACHE_TTL_MS = 60_000;

export interface WallpaperMeta {
  id: string;
  sourceType: "dreamskin" | "local";
  name: string;
  author?: string;
  license?: string;
  sourceUrl?: string;
  appearance?: string;
  art?: DreamSkinArt;
  colors?: DreamSkinColors;
  imageFile: string;
  addedAt: number;
}

export interface WallpaperItemSummary {
  id: string;
  sourceType: "dreamskin" | "local";
  name: string;
  author?: string;
  license?: string;
  appearance?: string;
  art?: DreamSkinArt;
  colors?: DreamSkinColors;
  imageUrl: string;
}

// ── Proxy-aware HTTPS GET with byte cap and timeout ───────────────────────────

function envProxy(env: Record<string, string | undefined> = process.env): string | undefined {
  return env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || undefined;
}

function isAllowedUpstreamUrl(u: URL): boolean {
  return u.protocol === "https:" && (u.hostname === "api.dreamskin.cc" || u.hostname.endsWith(".dreamskin.cc")) && !u.username && !u.password;
}

interface HttpResult { status: number; contentType: string; body: Buffer }

/** Injectable network transport so tests never touch the real network or proxies. */
export type WallpaperDownloader = (url: string, options: { maxBytes: number; timeoutMs?: number }) => Promise<HttpResult>;

async function httpGetBuffer(
  urlString: string,
  options: { maxBytes: number; timeoutMs?: number; redirectsLeft?: number },
): Promise<HttpResult> {
  const { maxBytes, timeoutMs = 15_000, redirectsLeft = 3 } = options;
  const target = new URL(urlString);
  if (!isAllowedUpstreamUrl(target)) throw new Error(`Refusing non-DreamSkin upstream URL: ${target.origin}`);

  return new Promise<HttpResult>((resolvePromise, reject) => {
    let req: ReturnType<typeof httpGet> | undefined;
    let finished = false;
    const fail = (err: Error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      req?.destroy();
      reject(err);
    };
    const timer = setTimeout(() => fail(new Error("DreamSkin request timed out")), timeoutMs);

    const handleResponse = (res: NodeJS.ReadableStream & { statusCode?: number; headers: Record<string, string | string[] | undefined> }) => {
      const status = res.statusCode ?? 0;
      const location = typeof res.headers.location === "string" ? res.headers.location : undefined;
      if (status >= 301 && status <= 308 && location) {
        res.resume();
        if (redirectsLeft <= 0) return fail(new Error("Too many redirects from DreamSkin"));
        let next: URL;
        try { next = new URL(location, target); } catch { return fail(new Error("Invalid redirect from DreamSkin")); }
        if (!isAllowedUpstreamUrl(next)) return fail(new Error("Refusing redirect outside DreamSkin"));
        clearTimeout(timer);
        finished = true;
        httpGetBuffer(next.toString(), { maxBytes, timeoutMs, redirectsLeft: redirectsLeft - 1 }).then(resolvePromise, reject);
        return;
      }
      if (status < 200 || status >= 300) {
        res.resume();
        return fail(new Error(`DreamSkin responded HTTP ${status}`));
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer | string) => {
        const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        size += buf.length;
        if (size > maxBytes) {
          res.resume();
          fail(new Error("DreamSkin response exceeds the size limit"));
          return;
        }
        chunks.push(buf);
      });
      res.on("end", () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        const ct = typeof res.headers["content-type"] === "string" ? res.headers["content-type"] : "application/octet-stream";
        resolvePromise({ status, contentType: ct, body: Buffer.concat(chunks, size) });
      });
      res.on("error", (err: Error) => fail(err));
    };

    const proxyStr = envProxy();
    if (proxyStr && target.protocol === "https:") {
      try {
        const proxy = new URL(proxyStr);
        const headers: Record<string, string> = {};
        if (proxy.username || proxy.password) {
          headers["Proxy-Authorization"] = `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")}`;
        }
        const connectReq = httpGet({
          host: proxy.hostname,
          port: Number(proxy.port || 80),
          method: "CONNECT",
          path: `${target.hostname}:${target.port || 443}`,
          headers,
        });
        req = connectReq;
        connectReq.on("connect", (res, socket) => {
          if (res.statusCode !== 200) {
            socket.destroy();
            return fail(new Error(`Proxy CONNECT failed with HTTP ${res.statusCode ?? 0}`));
          }
          const secureReq = httpsGet({
            hostname: target.hostname,
            port: Number(target.port || 443),
            path: target.pathname + target.search,
            agent: false,
            createConnection: () => tlsConnect({ socket, servername: target.hostname }),
          });
          req = secureReq;
          secureReq.on("response", handleResponse);
          secureReq.on("error", fail);
        });
        connectReq.on("error", fail);
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
      return;
    }

    const getter = target.protocol === "https:" ? httpsGet : httpGet;
    req = getter(target.toString(), { headers: { "User-Agent": "Plannotator" } });
    req.on("response", handleResponse);
    req.on("error", fail);
  });
}

// ── Minimal, strict ZIP reader (store + deflate via node:zlib) ─────────────────

interface ZipEntry { path: string; method: number; compressedSize: number; uncompressedSize: number; localOffset: number; unixMode: number }

function parseZipCentralDirectory(zip: Buffer): ZipEntry[] {
  if (zip.length < 22 || zip.length > MAX_ZIP_BYTES) throw new Error("Invalid or oversized ZIP archive");
  let eocd = -1;
  const scanStart = Math.max(0, zip.length - 22 - 65535);
  for (let i = zip.length - 22; i >= scanStart; i -= 1) {
    if (zip.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("ZIP end-of-directory record not found");
  const entries = zip.readUInt16LE(eocd + 10);
  const cdSize = zip.readUInt32LE(eocd + 12);
  const cdOffset = zip.readUInt32LE(eocd + 16);
  if (entries === 0xffff || cdOffset === 0xffffffff) throw new Error("ZIP64 archives are not supported");
  if (entries > MAX_ZIP_ENTRIES) throw new Error(`Archive has too many entries (${entries} > ${MAX_ZIP_ENTRIES})`);
  if (cdOffset + cdSize > zip.length) throw new Error("Corrupt ZIP central directory offset");

  const result: ZipEntry[] = [];
  let offset = cdOffset;
  let totalUncompressed = 0;
  for (let i = 0; i < entries; i += 1) {
    if (offset + 46 > zip.length || zip.readUInt32LE(offset) !== 0x02014b50) throw new Error("Corrupt ZIP central directory entry");
    const method = zip.readUInt16LE(offset + 10);
    const compressedSize = zip.readUInt32LE(offset + 20);
    const uncompressedSize = zip.readUInt32LE(offset + 24);
    const nameLen = zip.readUInt16LE(offset + 28);
    const extraLen = zip.readUInt16LE(offset + 30);
    const commentLen = zip.readUInt16LE(offset + 32);
    const unixMode = zip.readUInt32LE(offset + 38) >>> 16;
    const localOffset = zip.readUInt32LE(offset + 42);
    const end = offset + 46 + nameLen + extraLen + commentLen;
    if (end > zip.length) throw new Error("Truncated ZIP directory header");
    const rawName = zip.toString("utf8", offset + 46, offset + 46 + nameLen);

    if ((unixMode & 0o170000) === 0o120000) throw new Error("Archive contains a symbolic link entry");
    if (method !== 0 && method !== 8) throw new Error(`Unsupported ZIP compression method ${method}`);
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_UNZIPPED_BYTES || uncompressedSize > MAX_UNZIPPED_BYTES) throw new Error("Uncompressed archive exceeds size limit");

    const normalized = rawName.replace(/\\/g, "/");
    const segments = normalized.split("/");
    if (
      normalized.startsWith("/") ||
      normalized.includes("\0") ||
      /^[a-zA-Z]:/.test(normalized) ||
      segments.some((s) => s === "..") ||
      rawName.includes(":")
    ) {
      throw new Error(`Unsafe archive path: ${rawName}`);
    }
    result.push({ path: normalized, method, compressedSize, uncompressedSize, localOffset, unixMode });
    offset = end;
  }
  return result;
}

function readZipEntryData(zip: Buffer, entry: ZipEntry): Buffer {
  if (entry.localOffset + 30 > zip.length || zip.readUInt32LE(entry.localOffset) !== 0x04034b50) {
    throw new Error("Corrupt ZIP local header");
  }
  const nameLen = zip.readUInt16LE(entry.localOffset + 26);
  const extraLen = zip.readUInt16LE(entry.localOffset + 28);
  const start = entry.localOffset + 30 + nameLen + extraLen;
  const end = start + entry.compressedSize;
  if (end > zip.length) throw new Error("ZIP entry data exceeds archive size");
  const raw = zip.subarray(start, end);
  const out = entry.method === 0 ? Buffer.from(raw) : inflateRawSync(raw, { maxOutputLength: entry.uncompressedSize + 1 });
  if (out.length !== entry.uncompressedSize) throw new Error("ZIP entry uncompressed size mismatch");
  return out;
}

/** Strip a single optional wrapping folder (`pack/manifest.json` → `manifest.json`). */
function stripSingleFolder(p: string): string {
  const firstSlash = p.indexOf("/");
  if (firstSlash === -1) return p;
  return p.slice(firstSlash + 1);
}

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function sniffImage(bytes: Buffer): { ext: string; mime: string } | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return { ext: "png", mime: "image/png" };
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { ext: "jpg", mime: "image/jpeg" };
  if (bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return { ext: "webp", mime: "image/webp" };
  return null;
}

export interface ExtractedDreamSkin {
  meta: Omit<WallpaperMeta, "id" | "imageFile" | "addedAt">;
  imageBytes: Buffer;
  imageExt: string;
}

/** Validate and extract ONLY manifest/theme metadata and the background image — never theme.css. */
export function extractDreamSkinZip(zip: Buffer, options: { expectedSha256?: string; versionId: string; fallbackMeta?: Partial<WallpaperMeta> }): ExtractedDreamSkin {
  if (zip.length > MAX_ZIP_BYTES) throw new Error("Theme package exceeds the 32 MiB limit");
  if (options.expectedSha256 && /^[a-f0-9]{64}$/i.test(options.expectedSha256)) {
    if (sha256Hex(zip) !== options.expectedSha256.toLowerCase()) throw new Error("Theme package SHA-256 does not match its catalogue digest");
  }

  const entries = parseZipCentralDirectory(zip);
  const byRel = new Map<string, ZipEntry>();
  const images = new Map<string, ZipEntry>();
  for (const entry of entries) {
    if (entry.path.endsWith("/")) continue;
    const rel = stripSingleFolder(entry.path);
    if (!rel || rel.includes("/")) continue; // root or exactly one folder level
    byRel.set(rel, entry);
    if (/\.(png|jpe?g|webp)$/i.test(rel)) images.set(rel, entry);
  }

  const manifestEntry = byRel.get("manifest.json");
  if (!manifestEntry) throw new Error("Theme package is missing manifest.json");
  let manifest: Record<string, unknown>;
  try { manifest = JSON.parse(readZipEntryData(zip, manifestEntry).toString("utf8")); } catch { throw new Error("Invalid manifest.json JSON"); }

  let themeJson: Record<string, unknown> = {};
  const themeEntry = byRel.get("theme.json");
  if (themeEntry) {
    try { themeJson = JSON.parse(readZipEntryData(zip, themeEntry).toString("utf8")); } catch { throw new Error("Invalid theme.json JSON"); }
  }

  let imageRel: string | undefined;
  const declaredImage = typeof themeJson.image === "string" ? stripSingleFolder(themeJson.image.replace(/\\/g, "/")) : "";
  if (declaredImage && !declaredImage.includes("/") && images.has(declaredImage)) imageRel = declaredImage;
  else if (images.size === 1) imageRel = [...images.keys()][0];
  else if (images.has("background.png") || images.has("background.jpg") || images.has("background.webp")) {
    imageRel = images.has("background.png") ? "background.png" : images.has("background.jpg") ? "background.jpg" : "background.webp";
  }
  if (!imageRel) throw new Error("Theme package must contain exactly one unambiguous background image");
  const imageEntry = images.get(imageRel)!;

  // Verify manifest.files declarations for image (and theme.json) size + sha256.
  const filesList = Array.isArray(manifest.files) ? (manifest.files as unknown[]) : [];
  const matchesEntry = (f: Record<string, unknown>, entryPath: string, rel: string) => {
    if (typeof f.path !== "string") return false;
    const p = f.path.replace(/\\/g, "/");
    return p === entryPath || p === rel || entryPath.endsWith(`/${p}`) || stripSingleFolder(p) === rel;
  };
  const imageData = readZipEntryData(zip, imageEntry);
  if (filesList.length > 0) {
    const decl = filesList.map((f) => (f && typeof f === "object" ? (f as Record<string, unknown>) : {})).find((f) => matchesEntry(f, imageEntry.path, imageRel!));
    if (!decl) throw new Error("Manifest files list does not declare the background image");
    if (typeof decl.bytes === "number" && decl.bytes !== imageData.length) throw new Error("Background image size does not match manifest");
    if (typeof decl.sha256 === "string" && /^[a-f0-9]{64}$/i.test(decl.sha256) && sha256Hex(imageData) !== decl.sha256.toLowerCase()) {
      throw new Error("Background image SHA-256 does not match manifest");
    }
  }

  const sniffed = sniffImage(imageData);
  if (!sniffed) throw new Error("Background image must be a valid PNG, JPEG or WebP file (no SVG)");

  const art = (themeJson.art && typeof themeJson.art === "object" ? themeJson.art : options.fallbackMeta?.art) as DreamSkinArt | undefined;
  const colors = (themeJson.colors && typeof themeJson.colors === "object" ? themeJson.colors : options.fallbackMeta?.colors) as DreamSkinColors | undefined;

  const publisher = manifest.publisher && typeof manifest.publisher === "object" ? (manifest.publisher as Record<string, unknown>) : undefined;
  const manifestAuthor = typeof publisher?.displayName === "string" ? publisher.displayName : undefined;
  return {
    meta: {
      sourceType: "dreamskin",
      name: typeof themeJson.name === "string" && themeJson.name.trim() ? themeJson.name : (options.fallbackMeta?.name ?? options.versionId),
      author: typeof options.fallbackMeta?.author === "string" ? options.fallbackMeta.author : manifestAuthor,
      license: typeof options.fallbackMeta?.license === "string" ? options.fallbackMeta.license : (typeof manifest.license === "string" && manifest.license.trim() ? manifest.license : "unknown"),
      sourceUrl: `https://dreamskin.cc/gallery?theme=${options.versionId}`,
      appearance: typeof themeJson.appearance === "string" ? themeJson.appearance : options.fallbackMeta?.appearance,
      art,
      colors,
    },
    imageBytes: imageData,
    imageExt: sniffed.ext,
  };
}

// ── Disk cache layout ────────────────────────────────────────────────────────

function itemsDir(dataDir: string): string { return join(dataDir, "wallpapers", "items"); }
function itemDir(dataDir: string, id: string): string { return join(itemsDir(dataDir), id); }

export function readWallpaperMeta(dataDir: string, sourceId: string): WallpaperMeta | null {
  const check = checkWallpaperSourceId(sourceId);
  if (!check.ok) return null;
  const dir = itemDir(dataDir, sourceId);
  const metaPath = join(dir, "meta.json");
  try {
    if (!existsSync(metaPath)) return null;
    const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as WallpaperMeta;
    if (!parsed || typeof parsed !== "object" || typeof parsed.imageFile !== "string") return null;
    // imageFile must be a plain filename inside the item dir, never a path.
    if (!/^image\.(png|jpg|webp)$/.test(parsed.imageFile)) return null;
    if (!existsSync(join(dir, parsed.imageFile))) return null;
    return { ...parsed, id: sourceId, sourceType: parsed.sourceType === "local" ? "local" : "dreamskin" };
  } catch {
    return null;
  }
}

function writeItemToCache(dataDir: string, meta: WallpaperMeta, imageBytes: Buffer): void {
  const dir = itemDir(dataDir, meta.id);
  mkdirSync(dir, { recursive: true });
  const tmpImage = join(dir, `.image-${process.pid}.tmp`);
  writeFileSync(tmpImage, imageBytes);
  renameSync(tmpImage, join(dir, meta.imageFile));
  // Remove stale image with a different extension if any.
  for (const name of readdirSync(dir)) {
    if (/^image\.(png|jpg|webp)$/.test(name) && name !== meta.imageFile) rmSync(join(dir, name), { force: true });
  }
  const tmpMeta = join(dir, `.meta-${process.pid}.tmp`);
  writeFileSync(tmpMeta, JSON.stringify(meta, null, 2) + "\n");
  renameSync(tmpMeta, join(dir, "meta.json"));
}

/** Evict oldest cached items above the budget, never evicting `keepId`. */
function enforceCacheBudget(dataDir: string, keepId: string): void {
  try {
    const root = itemsDir(dataDir);
    if (!existsSync(root)) return;
    const entries: { id: string; dir: string; size: number; mtimeMs: number }[] = [];
    let total = 0;
    for (const id of readdirSync(root)) {
      const dir = join(root, id);
      if (!checkWallpaperSourceId(id).ok) continue;
      let size = 0;
      for (const f of readdirSync(dir)) {
        try { size += statSync(join(dir, f)).size; } catch { /* ignore */ }
      }
      total += size;
      entries.push({ id, dir, size, mtimeMs: statSync(join(dir, "meta.json")).mtimeMs });
    }
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const e of entries) {
      if (total <= CACHE_BUDGET_BYTES) break;
      if (e.id === keepId) continue;
      rmSync(e.dir, { recursive: true, force: true });
      total -= e.size;
    }
  } catch {
    // Cache eviction is best-effort.
  }
}

// ── Public operations used by the routes and CLI ─────────────────────────────

export interface DreamSkinCatalogItem {
  id: string;
  themeId?: string;
  name: string;
  version?: string | number;
  license?: string;
  authorDisplayName?: string;
  downloadCount?: number;
  packageSha256?: string;
  packageBytes?: number;
  tags?: string[];
  displayMeta?: { appearance?: string; art?: DreamSkinArt; colors?: DreamSkinColors };
  /** Local proxy URL for the thumbnail (browser never calls dreamskin.cc directly). */
  thumbnailUrl: string;
  licenseWarning?: boolean;
}

const listCache = new Map<string, { expiresAt: number; body: string }>();

export async function wallpaperListAnswer(search: URLSearchParams, deps: { download?: WallpaperDownloader } = {}): Promise<{ status: number; body: string }> {
  const download = deps.download ?? httpGetBuffer;
  const rawLimit = Number(search.get("limit") ?? "24");
  const rawOffset = Number(search.get("offset") ?? "0");
  const limit = Number.isFinite(rawLimit) ? Math.min(50, Math.max(1, Math.floor(rawLimit))) : 24;
  const offset = Number.isFinite(rawOffset) ? Math.min(100000, Math.max(0, Math.floor(rawOffset))) : 0;
  const key = `${limit}:${offset}`;
  const cached = deps.download ? undefined : listCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return { status: 200, body: cached.body };

  try {
    const res = await download(`${DREAMSKIN_API_ORIGIN}/v1/themes?limit=${limit}&offset=${offset}`, { maxBytes: 4 * 1024 * 1024 });
    const json = JSON.parse(res.body.toString("utf8")) as { items?: unknown[]; themes?: unknown[]; total?: number } & Record<string, unknown>;
    const rawItems = Array.isArray(json.items) ? json.items : Array.isArray(json.themes) ? json.themes : [];
    const items: DreamSkinCatalogItem[] = [];
    for (const raw of rawItems) {
      if (!raw || typeof raw !== "object") continue;
      const r = raw as Record<string, unknown>;
      if (typeof r.id !== "string" || !DREAMSKIN_VERSION_PATTERN.test(r.id)) continue;
      const license = typeof r.license === "string" ? r.license : undefined;
      items.push({
        id: r.id,
        themeId: typeof r.themeId === "string" ? r.themeId : undefined,
        name: typeof r.name === "string" && r.name.trim() ? r.name : r.id,
        version: typeof r.version === "string" || typeof r.version === "number" ? r.version : undefined,
        license,
        authorDisplayName: typeof r.authorDisplayName === "string" ? r.authorDisplayName : undefined,
        downloadCount: typeof r.downloadCount === "number" ? r.downloadCount : undefined,
        packageSha256: typeof r.packageSha256 === "string" ? r.packageSha256 : undefined,
        packageBytes: typeof r.packageBytes === "number" ? r.packageBytes : undefined,
        tags: Array.isArray(r.tags) ? r.tags.filter((t): t is string => typeof t === "string").slice(0, 12) : undefined,
        displayMeta: r.displayMeta && typeof r.displayMeta === "object" ? (r.displayMeta as DreamSkinCatalogItem["displayMeta"]) : undefined,
        thumbnailUrl: `/api/wallpapers/preview?id=${encodeURIComponent(r.id)}`,
        licenseWarning: !!license && !/^(cc0|cc[- ]?by|mit|public domain|apache)/i.test(license.trim()),
      });
    }
    const body = JSON.stringify({ items, total: typeof json.total === "number" ? json.total : items.length, limit, offset });
    if (!deps.download) listCache.set(key, { expiresAt: Date.now() + LIST_CACHE_TTL_MS, body });
    if (listCache.size > 32) listCache.delete(listCache.keys().next().value!);
    return { status: 200, body };
  } catch (err) {
    return { status: 502, body: JSON.stringify({ error: `Could not reach DreamSkin gallery: ${err instanceof Error ? err.message : String(err)}` }) };
  }
}

export async function wallpaperPreviewAnswer(search: URLSearchParams, dataDir: string = getPlannotatorDataDir(), deps: { download?: WallpaperDownloader } = {}): Promise<{ status: number; mime?: string; bytes?: Buffer; error?: string }> {
  const download = deps.download ?? httpGetBuffer;
  const id = search.get("id") ?? "";
  if (!DREAMSKIN_VERSION_PATTERN.test(id)) return { status: 400, error: "Invalid theme version id" };
  const cacheDir = join(dataDir, "wallpapers", "previews");
  const file = join(cacheDir, `${id}.img`);
  try {
    if (existsSync(file) && statSync(file).size > 0) {
      const cached = readFileSync(file);
      const sniffed = sniffImage(cached);
      if (sniffed) return { status: 200, mime: sniffed.mime, bytes: cached };
    }
    const res = await download(`${DREAMSKIN_API_ORIGIN}/v1/themes/${id}/preview/thumbnail?variant=home`, { maxBytes: MAX_THUMB_BYTES });
    const sniffed = sniffImage(res.body) ?? (res.contentType.startsWith("image/jpeg") ? { ext: "jpg", mime: "image/jpeg" } : res.contentType.startsWith("image/webp") ? { ext: "webp", mime: "image/webp" } : null);
    if (!sniffed) return { status: 502, error: "Unexpected thumbnail format" };
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(file, res.body);
    return { status: 200, mime: sniffed.mime, bytes: res.body };
  } catch (err) {
    return { status: 502, error: err instanceof Error ? err.message : String(err) };
  }
}

export function readWallpaperImage(sourceId: string, dataDir: string = getPlannotatorDataDir()): { status: number; mime?: string; bytes?: Buffer } {
  const meta = readWallpaperMeta(dataDir, sourceId);
  if (!meta) return { status: 404 };
  try {
    const bytes = readFileSync(join(itemDir(dataDir, meta.id), meta.imageFile));
    const sniffed = sniffImage(bytes);
    if (!sniffed) return { status: 404 };
    return { status: 200, mime: sniffed.mime, bytes };
  } catch {
    return { status: 404 };
  }
}

export function listLocalWallpapers(dataDir: string = getPlannotatorDataDir()): WallpaperItemSummary[] {
  const root = itemsDir(dataDir);
  const out: WallpaperItemSummary[] = [];
  try {
    if (!existsSync(root)) return out;
    for (const id of readdirSync(root)) {
      const meta = readWallpaperMeta(dataDir, id);
      if (!meta) continue;
      out.push(toSummary(meta));
    }
  } catch {
    // Ignore cache read errors.
  }
  return out.sort((a, b) => {
    const am = readWallpaperMeta(dataDir, a.id)?.addedAt ?? 0;
    const bm = readWallpaperMeta(dataDir, b.id)?.addedAt ?? 0;
    return bm - am;
  });
}

function toSummary(meta: WallpaperMeta): WallpaperItemSummary {
  return {
    id: meta.id,
    sourceType: meta.sourceType,
    name: meta.name,
    author: meta.author,
    license: meta.license,
    appearance: meta.appearance,
    art: meta.art,
    colors: meta.colors,
    imageUrl: `/api/wallpapers/file/${meta.id}`,
  };
}

export async function importDreamSkinWallpaper(
  rawBody: unknown,
  dataDir: string = getPlannotatorDataDir(),
  deps: { apply?: boolean; download?: WallpaperDownloader } = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const download = deps.download ?? httpGetBuffer;
  const body = (rawBody && typeof rawBody === "object" ? rawBody : {}) as Record<string, unknown>;
  const versionId = typeof body.versionId === "string" ? body.versionId : "";
  if (!DREAMSKIN_VERSION_PATTERN.test(versionId)) return { status: 400, body: { error: "Invalid DreamSkin version id" } };

  try {
    let meta = readWallpaperMeta(dataDir, versionId);
    if (!meta) {
      // Fetch catalogue metadata (author, licence, packageSha256, displayMeta) for verification and attribution.
      const detailRes = await download(`${DREAMSKIN_API_ORIGIN}/v1/themes/${versionId}`, { maxBytes: 4 * 1024 * 1024 });
      const detail = JSON.parse(detailRes.body.toString("utf8")) as Record<string, unknown>;
      const displayMeta = detail.displayMeta && typeof detail.displayMeta === "object" ? (detail.displayMeta as { appearance?: string; art?: DreamSkinArt; colors?: DreamSkinColors }) : undefined;
      const fallback: Partial<WallpaperMeta> = {
        name: typeof detail.name === "string" ? detail.name : versionId,
        author: typeof detail.authorDisplayName === "string" ? detail.authorDisplayName : undefined,
        license: typeof detail.license === "string" ? detail.license : "unknown",
        appearance: displayMeta?.appearance,
        art: displayMeta?.art,
        colors: displayMeta?.colors,
      };
      const zipRes = await download(`${DREAMSKIN_API_ORIGIN}/v1/themes/${versionId}/download`, { maxBytes: MAX_ZIP_BYTES, timeoutMs: 90_000 });
      const extracted = extractDreamSkinZip(zipRes.body, {
        versionId,
        expectedSha256: typeof detail.packageSha256 === "string" ? detail.packageSha256 : undefined,
        fallbackMeta: fallback,
      });
      meta = {
        ...extracted.meta,
        id: versionId,
        imageFile: `image.${extracted.imageExt}`,
        addedAt: Date.now(),
      };
      writeItemToCache(dataDir, meta, extracted.imageBytes);
      enforceCacheBudget(dataDir, versionId);
    }

    if (deps.apply !== false) {
      applyImportedWallpaper(meta, dataDir);
    }
    return { status: 200, body: { ok: true, item: toSummary(meta), wallpaper: currentWallpaperConfig() } };
  } catch (err) {
    return { status: 502, body: { error: err instanceof Error ? err.message : String(err) } };
  }
}

/** Apply an already-cached item (DreamSkin or local) without any network call. */
export function applyCachedWallpaper(rawBody: unknown, dataDir: string = getPlannotatorDataDir()): { status: number; body: Record<string, unknown> } {
  const body = (rawBody && typeof rawBody === "object" ? rawBody : {}) as Record<string, unknown>;
  const sourceId = typeof body.sourceId === "string" ? body.sourceId : "";
  if (!checkWallpaperSourceId(sourceId).ok) return { status: 400, body: { error: "Invalid source id" } };
  const meta = readWallpaperMeta(dataDir, sourceId);
  if (!meta) return { status: 404, body: { error: "Wallpaper is not in the local cache" } };
  applyImportedWallpaper(meta, dataDir);
  return { status: 200, body: { ok: true, item: toSummary(meta), wallpaper: currentWallpaperConfig() } };
}

/** DreamSkin theme.json art.focusX/focusY are 0..1 fractions; accept 0..100 percentages too. */
function focusPercent(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 50;
  const scaled = value >= 0 && value <= 1 ? value * 100 : value;
  return Math.round(Math.min(100, Math.max(0, scaled)) * 100) / 100;
}

function applyImportedWallpaper(meta: WallpaperMeta, dataDir: string): void {
  const current = currentWallpaperConfig();
  const art = meta.art;
  const hasColors = !!meta.colors && Object.keys(meta.colors).length > 0;
  const next: WallpaperConfig = {
    ...current,
    enabled: true,
    sourceId: meta.id,
    sourceType: meta.sourceType,
    overlayOpacity: overlayDefaultForTaskMode(art?.taskMode),
    focusX: focusPercent(art?.focusX),
    focusY: focusPercent(art?.focusY),
    palette: meta.colors ? dreamSkinToPalette(meta.colors) : {},
    applyPalette: hasColors ? true : meta.sourceType === "dreamskin",
  };
  saveConfig({ wallpaper: next });
}

/**
 * Import a local DreamSkin theme package (.zip, downloaded from dreamskin.cc) without any network call.
 * Stores it under a content-derived `local_<sha256>` cache id (theme.json carries `themeId` like `taeyeon`,
 * not a `ver_...` id) with its DreamSkin palette, focus and licence metadata. `theme.css` is never used.
 */
export function importDreamSkinZipPackage(
  rawBody: unknown,
  dataDir: string = getPlannotatorDataDir(),
  options: { allowPathImport: boolean },
): { status: number; body: Record<string, unknown> } {
  const body = (rawBody && typeof rawBody === "object" ? rawBody : {}) as Record<string, unknown>;
  let zipBytes: Buffer | null = null;
  try {
    if (typeof body.path === "string" && body.path.trim()) {
      if (!options.allowPathImport) return { status: 403, body: { error: "Local path import is only available for local sessions; upload a file instead." } };
      if (!isAbsolute(body.path)) return { status: 400, body: { error: "ZIP path must be an absolute path" } };
      if (!existsSync(body.path) || !statSync(body.path).isFile()) return { status: 400, body: { error: "ZIP file does not exist at that path" } };
      if (statSync(body.path).size > MAX_ZIP_BYTES) return { status: 400, body: { error: "Theme package exceeds the 32 MiB limit" } };
      zipBytes = readFileSync(body.path);
    } else if (typeof body.zipBase64 === "string" && body.zipBase64) {
      if (body.zipBase64.length > Math.ceil((MAX_ZIP_BYTES * 4) / 3) + 1024) {
        return { status: 400, body: { error: "Theme package exceeds the 32 MiB limit" } };
      }
      zipBytes = Buffer.from(body.zipBase64, "base64");
      if (zipBytes.length > MAX_ZIP_BYTES) return { status: 400, body: { error: "Theme package exceeds the 32 MiB limit" } };
    } else {
      return { status: 400, body: { error: "Provide an absolute ZIP path or zipBase64" } };
    }

    const id = `local_${sha256Hex(zipBytes).slice(0, 20)}`;
    let meta = readWallpaperMeta(dataDir, id);
    if (!meta) {
      const extracted = extractDreamSkinZip(zipBytes, { versionId: id });
      meta = {
        ...extracted.meta,
        id,
        imageFile: `image.${extracted.imageExt}`,
        addedAt: Date.now(),
      };
      writeItemToCache(dataDir, meta, extracted.imageBytes);
      enforceCacheBudget(dataDir, id);
    }
    applyImportedWallpaper(meta, dataDir);
    return { status: 200, body: { ok: true, item: toSummary(meta), wallpaper: currentWallpaperConfig() } };
  } catch (err) {
    return { status: 400, body: { error: err instanceof Error ? err.message : String(err) } };
  }
}

export function currentWallpaperConfig(): WallpaperConfig {
  const raw = loadConfig().wallpaper;
  return wallpaperToSave({ wallpaper: raw ?? DEFAULT_WALLPAPER_CONFIG }) ?? DEFAULT_WALLPAPER_CONFIG;
}

export function importLocalWallpaper(
  rawBody: unknown,
  dataDir: string = getPlannotatorDataDir(),
  options: { allowPathImport: boolean },
): { status: number; body: Record<string, unknown> } {
  const body = (rawBody && typeof rawBody === "object" ? rawBody : {}) as Record<string, unknown>;
  let bytes: Buffer | null = null;
  let label = "Local wallpaper";

  try {
    if (typeof body.path === "string" && body.path.trim()) {
      if (!options.allowPathImport) return { status: 403, body: { error: "Local path import is only available for local sessions; upload a file instead." } };
      if (!isAbsolute(body.path)) return { status: 400, body: { error: "Image path must be an absolute path" } };
      if (!existsSync(body.path) || !statSync(body.path).isFile()) return { status: 400, body: { error: "Image file does not exist at that path" } };
      if (statSync(body.path).size > MAX_LOCAL_IMAGE_BYTES) return { status: 400, body: { error: "Image exceeds the 20 MB limit" } };
      bytes = readFileSync(body.path);
      label = body.path.split(/[\\/]/).pop() || label;
    } else if (typeof body.dataBase64 === "string" && body.dataBase64) {
      if (body.dataBase64.length > Math.ceil((MAX_LOCAL_IMAGE_BYTES * 4) / 3) + 1024) {
        return { status: 400, body: { error: "Image exceeds the 20 MB limit" } };
      }
      bytes = Buffer.from(body.dataBase64, "base64");
      if (bytes.length > MAX_LOCAL_IMAGE_BYTES) return { status: 400, body: { error: "Image exceeds the 20 MB limit" } };
      if (typeof body.fileName === "string" && body.fileName.trim()) label = body.fileName.slice(0, 200);
    } else {
      return { status: 400, body: { error: "Provide an absolute image path or dataBase64" } };
    }

    if (!bytes || bytes.length === 0) return { status: 400, body: { error: "Empty image file" } };
    const sniffed = sniffImage(bytes);
    if (!sniffed) return { status: 400, body: { error: "Only PNG, JPEG and WebP images are supported" } };

    const id = `local_${createHash("sha256").update(bytes).digest("hex").slice(0, 20)}`;
    let meta = readWallpaperMeta(dataDir, id);
    if (!meta) {
      meta = {
        id,
        sourceType: "local",
        name: label,
        license: "User-provided",
        imageFile: `image.${sniffed.ext}`,
        addedAt: Date.now(),
      };
      writeItemToCache(dataDir, meta, bytes);
    }
    applyImportedWallpaper(meta, dataDir);
    return { status: 200, body: { ok: true, item: toSummary(meta), wallpaper: currentWallpaperConfig() } };
  } catch (err) {
    return { status: 500, body: { error: err instanceof Error ? err.message : String(err) } };
  }
}

export function deleteCachedWallpaper(rawBody: unknown, dataDir: string = getPlannotatorDataDir()): { status: number; body: Record<string, unknown> } {
  const body = (rawBody && typeof rawBody === "object" ? rawBody : {}) as Record<string, unknown>;
  const sourceId = typeof body.sourceId === "string" ? body.sourceId : "";
  if (!checkWallpaperSourceId(sourceId).ok) return { status: 400, body: { error: "Invalid source id" } };
  const current = currentWallpaperConfig();
  if (current.sourceId === sourceId) {
    saveConfig({ wallpaper: { ...current, enabled: false } });
  }
  rmSync(itemDir(dataDir, sourceId), { recursive: true, force: true });
  return { status: 200, body: { ok: true, wallpaper: currentWallpaperConfig() } };
}

// ── First-paint bootstrap & live preview state ───────────────────────────────

export interface WallpaperLayerState {
  imageUrl: string;
  focusX: number;
  focusY: number;
  scrim: string;
  vars: Record<string, string>;
}

export function activeWallpaperState(dataDir: string = getPlannotatorDataDir(), surface: WallpaperSurface): { enabled: boolean; state?: WallpaperLayerState } {
  const cfg = currentWallpaperConfig();
  if (!wallpaperEnabledForSurface(cfg, surface) || !cfg.sourceId) return { enabled: false };
  const meta = readWallpaperMeta(dataDir, cfg.sourceId);
  if (!meta) return { enabled: false };

  const palette = cfg.applyPalette
    ? (cfg.palette && Object.keys(cfg.palette).length > 0 ? cfg.palette : dreamSkinToPalette(meta.colors))
    : {};
  // Scrim tint follows the wallpaper's own backdrop colour (or neutral dark for local images).
  const bgHex = meta.colors?.background
    ? flattenHex(meta.colors.background, "#181a20", "#181a20")
    : cfg.appearanceMode === "light" ? "#f8fafc" : "#12141a";
  const vars = {
    ...paletteToCssVars(palette),
    ...wallpaperPanelVars(palette, cfg.panelOpacity, bgHex),
  };

  const bg = parseColorHex(bgHex) ?? { r: 18, g: 20, b: 26 };
  const scrim = `rgba(${bg.r}, ${bg.g}, ${bg.b}, ${cfg.overlayOpacity})`;

  return {
    enabled: true,
    state: {
      imageUrl: `/api/wallpapers/file/${meta.id}`,
      focusX: cfg.focusX,
      focusY: cfg.focusY,
      scrim,
      vars,
    },
  };
}

function scriptSafeJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

/**
 * Small inline script setting only CSS custom properties and one class on
 * `<html>` before first paint (pseudo-element background, no DOM insertion, so
 * nothing conflicts with React's root). Mirrors `applyWallpaperToDom` in
 * packages/ui/utils/wallpaper.ts.
 */
function bootstrapJs(payload: { enabled: boolean; state?: WallpaperLayerState }): string {
  return `(function(){var d=${scriptSafeJson(payload)};window.__PLANNOTATOR_WALLPAPER__=d;if(!d.enabled||!d.state)return;var h=document.documentElement,s=h.style;h.classList.add("pn-wallpaper-on");s.setProperty("--pn-wallpaper-image","url("+JSON.stringify(d.state.imageUrl)+")");s.setProperty("--pn-wallpaper-pos",d.state.focusX+"% "+d.state.focusY+"%");s.setProperty("--pn-wallpaper-scrim",d.state.scrim);for(var k in d.state.vars){s.setProperty(k,d.state.vars[k])}})();\n`;
}

interface PageCacheEntry { html: string; signature: string; result: string }
const pageCache: PageCacheEntry[] = [];

/**
 * Write the active wallpaper into the page's `<head>` (or return the page
 * unchanged when no wallpaper applies to this surface — zero bytes added when
 * disabled, and the exact same string reference while config is unchanged so
 * compressed page caches keep hitting).
 */
export function pageWithWallpaper(html: string, dataDir: string = getPlannotatorDataDir(), surface: WallpaperSurface = "plan"): string {
  let active: { enabled: boolean; state?: WallpaperLayerState } = { enabled: false };
  try { active = activeWallpaperState(dataDir, surface); } catch { active = { enabled: false }; }
  const signature = active.enabled ? JSON.stringify(active.state) : "off";
  const cached = pageCache.find((e) => e.html === html && e.signature === signature);
  if (cached) return cached.result;

  let result = html;
  if (active.enabled && active.state) {
    const inject = `<style id="pn-wallpaper-style">${WALLPAPER_CSS}</style><script>${bootstrapJs(active)}</script>`;
    if (html.includes("</head>")) result = html.replace("</head>", `${inject}</head>`);
    else result = inject + html;
  }
  pageCache.push({ html, signature, result });
  if (pageCache.length > 12) pageCache.shift();
  return result;
}
