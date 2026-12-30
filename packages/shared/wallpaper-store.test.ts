import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import {
  applyCachedWallpaper,
  extractDreamSkinZip,
  importDreamSkinZipPackage,
  importDreamSkinWallpaper,
  importLocalWallpaper,
  pageWithWallpaper,
  readWallpaperImage,
  wallpaperListAnswer,
  wallpaperPreviewAnswer,
  type WallpaperDownloader,
} from "./wallpaper-store";
import { loadConfig } from "./config";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

interface ZipSpec {
  name: string;
  data: string | Buffer;
  method?: 0 | 8;
  unixMode?: number;
}

function buildZip(specs: ZipSpec[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const spec of specs) {
    const raw = Buffer.isBuffer(spec.data) ? spec.data : Buffer.from(spec.data, "utf8");
    const method = spec.method ?? 8;
    const stored = method === 8 ? deflateRawSync(raw) : raw;
    const name = Buffer.from(spec.name, "utf8");
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0x21, 10);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, stored);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0x21, 12);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(stored.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(((spec.unixMode ?? 0o100644) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += 30 + name.length + stored.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(specs.length, 8);
  eocd.writeUInt16LE(specs.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("test-image-payload")]);
const VERSION_ID = "ver_abc12345";

function validThemeZip(extra: ZipSpec[] = []): Buffer {
  const manifest = {
    files: [{ path: "background.png", bytes: PNG_BYTES.length, sha256: createHash("sha256").update(PNG_BYTES).digest("hex") }],
  };
  const theme = {
    name: "Aurora Night",
    image: "background.png",
    colors: { background: "#11151d", panel: "#1b2230", text: "#e8ecf4", accent: "#5b8cff" },
    art: { focusX: 40, focusY: 35, taskMode: "full" },
  };
  return buildZip([
    { name: "manifest.json", data: JSON.stringify(manifest) },
    { name: "theme.json", data: JSON.stringify(theme) },
    { name: "background.png", data: PNG_BYTES, method: 0 },
    { name: "theme.css", data: "@import url('https://evil.example/x.css'); body { background: url(x); }" },
    ...extra,
  ]);
}

function mockDownloader(zip: Buffer, calls: string[]): WallpaperDownloader {
  return async (url: string) => {
    calls.push(url);
    if (url.endsWith("/download")) return { status: 200, contentType: "application/zip", body: zip };
    if (url.includes("/preview/")) return { status: 200, contentType: "image/png", body: PNG_BYTES };
    return {
      status: 200,
      contentType: "application/json",
      body: Buffer.from(JSON.stringify({
        name: "Aurora Night",
        authorDisplayName: "Dream Artist",
        license: "Personal-Only",
        packageSha256: createHash("sha256").update(zip).digest("hex"),
        displayMeta: { appearance: "dark", colors: { background: "#11151d", accent: "#5b8cff" } },
      })),
    };
  };
}

function metaFilesRaw(dir: string): string[] {
  return readdirSync(dir).map((f) => readFileSync(join(dir, f), "utf8"));
}

const KEYS = ["PLANNOTATOR_DATA_DIR"] as const;
const savedEnv: Record<string, string | undefined> = {};
let dataDir: string;

beforeEach(() => {
  for (const k of KEYS) savedEnv[k] = process.env[k];
  dataDir = mkdtempSync(join(tmpdir(), "pn-wallpaper-store-"));
  process.env.PLANNOTATOR_DATA_DIR = dataDir;
});

afterEach(() => {
  for (const k of KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  rmSync(dataDir, { recursive: true, force: true });
});

describe("DreamSkin ZIP extraction", () => {
  test("extracts only metadata and image; theme.css is never returned or written to cache", async () => {
    const zip = validThemeZip();
    const extracted = extractDreamSkinZip(zip, { versionId: VERSION_ID });
    expect(extracted.imageExt).toBe("png");
    expect(extracted.meta.colors?.accent).toBe("#5b8cff");
    expect(extracted.meta.art?.focusX).toBe(40);

    const calls: string[] = [];
    const res = await importDreamSkinWallpaper({ versionId: VERSION_ID }, dataDir, { download: mockDownloader(zip, calls) });
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(2);

    const itemDir = join(dataDir, "wallpapers", "items", VERSION_ID);
    const files = readdirSync(itemDir).sort();
    expect(files).toEqual(["image.png", "meta.json"]);
    const meta = JSON.parse(readFileSync(join(itemDir, "meta.json"), "utf8"));
    expect(meta.author).toBe("Dream Artist");
    expect(meta.license).toBe("Personal-Only");
    const allBytes = files.map((f) => readFileSync(join(itemDir, f), "utf8")).join("\n");
    expect(allBytes).not.toContain("evil.example");
  });

  test("rejects archive SHA-256 mismatch, manifest image SHA mismatch, zip-slip, symlink, entry limit and non-PNG magic", () => {
    const zip = validThemeZip();
    expect(() => extractDreamSkinZip(zip, { versionId: VERSION_ID, expectedSha256: "a".repeat(64) })).toThrow(/SHA-256/);

    const badImg = buildZip([
      { name: "manifest.json", data: JSON.stringify({ files: [{ path: "background.png", sha256: "0".repeat(64) }] }) },
      { name: "background.png", data: PNG_BYTES, method: 0 },
    ]);
    expect(() => extractDreamSkinZip(badImg, { versionId: VERSION_ID })).toThrow(/SHA-256/);

    const slip = validThemeZip([{ name: "../escape.png", data: PNG_BYTES }]);
    expect(() => extractDreamSkinZip(slip, { versionId: VERSION_ID })).toThrow(/Unsafe archive path/);

    const symlink = validThemeZip([{ name: "link.png", data: PNG_BYTES, unixMode: 0o120777 }]);
    expect(() => extractDreamSkinZip(symlink, { versionId: VERSION_ID })).toThrow(/symbolic link/);

    const tooMany = validThemeZip(Array.from({ length: 35 }, (_, i) => ({ name: `extra${i}.txt`, data: "x" })));
    expect(() => extractDreamSkinZip(tooMany, { versionId: VERSION_ID })).toThrow(/too many entries/);

    const badMagic = buildZip([
      { name: "manifest.json", data: "{}" },
      { name: "background.png", data: "<svg xmlns='http://www.w3.org/2000/svg'></svg>", method: 0 },
    ]);
    expect(() => extractDreamSkinZip(badMagic, { versionId: VERSION_ID })).toThrow(/PNG, JPEG or WebP/);
  });
});

describe("wallpaper cache, local import, upstream list/preview and first-paint page", () => {
  test("importDreamSkinWallpaper second call hits cache and performs zero network calls", async () => {
    const zip = validThemeZip();
    const calls1: string[] = [];
    expect((await importDreamSkinWallpaper({ versionId: VERSION_ID }, dataDir, { download: mockDownloader(zip, calls1) })).status).toBe(200);
    const calls2: string[] = [];
    const again = await importDreamSkinWallpaper({ versionId: VERSION_ID }, dataDir, { download: mockDownloader(zip, calls2) });
    expect(again.status).toBe(200);
    expect(calls2).toHaveLength(0);
  });

  test("importLocalWallpaper validates magic bytes and path permissions and saves local config without palette", () => {
    const rel = importLocalWallpaper({ path: "relative/pic.png" }, dataDir, { allowPathImport: true });
    expect(rel.status).toBe(400);

    const badBytes = importLocalWallpaper({ dataBase64: Buffer.from("not an image").toString("base64") }, dataDir, { allowPathImport: true });
    expect(badBytes.status).toBe(400);

    const file = join(dataDir, "my-pic.png");
    writeFileSync(file, PNG_BYTES);
    expect(importLocalWallpaper({ path: file }, dataDir, { allowPathImport: false }).status).toBe(403);

    const ok = importLocalWallpaper({ dataBase64: PNG_BYTES.toString("base64"), fileName: "my-pic.png" }, dataDir, { allowPathImport: true });
    expect(ok.status).toBe(200);
    const wp = ok.body.wallpaper as { enabled: boolean; sourceId: string; sourceType: string; applyPalette: boolean };
    expect(wp.enabled).toBe(true);
    expect(wp.sourceType).toBe("local");
    expect(wp.sourceId.startsWith("local_")).toBe(true);
    expect(wp.applyPalette).toBe(false);
    expect(loadConfig().wallpaper?.sourceId).toBe(wp.sourceId);

    const img = readWallpaperImage(wp.sourceId, dataDir);
    expect(img.status).toBe(200);
    expect(img.mime).toBe("image/png");
  });

  test("wallpaperListAnswer rewrites thumbnails to local proxy and marks non-open licences; preview caches bytes", async () => {
    const calls: string[] = [];
    const download: WallpaperDownloader = async (url) => {
      calls.push(url);
      if (url.includes("/preview/")) return { status: 200, contentType: "image/png", body: PNG_BYTES };
      return {
        status: 200,
        contentType: "application/json",
        body: Buffer.from(JSON.stringify({
          total: 2,
          items: [
            { id: VERSION_ID, name: "Aurora", license: "CC BY 4.0", authorDisplayName: "A" },
            { id: "ver_def67890", name: " proprietary ", license: "All Rights Reserved" },
            { id: "not-a-version-id", name: "bad" },
          ],
        })),
      };
    };
    const list = await wallpaperListAnswer(new URLSearchParams("limit=10&offset=0"), { download });
    expect(list.status).toBe(200);
    const parsed = JSON.parse(list.body);
    expect(parsed.items).toHaveLength(2);
    expect(parsed.items[0].thumbnailUrl).toBe(`/api/wallpapers/preview?id=${VERSION_ID}`);
    expect(parsed.items[0].licenseWarning).toBe(false);
    expect(parsed.items[1].licenseWarning).toBe(true);

    const p1 = await wallpaperPreviewAnswer(new URLSearchParams(`id=${VERSION_ID}`), dataDir, { download });
    expect(p1.status).toBe(200);
    const callsBefore = calls.length;
    const p2 = await wallpaperPreviewAnswer(new URLSearchParams(`id=${VERSION_ID}`), dataDir, { download });
    expect(p2.status).toBe(200);
    expect(calls.length).toBe(callsBefore); // served from previews cache
  });

  test("importDreamSkinZipPackage imports an offline DreamSkin .zip (fractional focus, 8-digit alpha hex, manifest licence) with theme.css never written", () => {
    const zip = buildZip([
      { name: "manifest.json", data: JSON.stringify({
        themeId: "taeyeon",
        license: "All Rights Reserved",
        publisher: { id: "joey", displayName: "joey" },
        files: [{ path: "background.png", bytes: PNG_BYTES.length }],
      }) },
      { name: "theme.json", data: JSON.stringify({
        name: "霓虹夜色中的静谧凝望",
        image: "background.png",
        art: { focusX: 0.5, focusY: 0.25, taskMode: "ambient" },
        colors: { background: "#111315", panel: "#1e1e1e55", text: "#eef0f2", accent: "#0f75c8" },
      }) },
      { name: "background.png", data: PNG_BYTES, method: 0 },
      { name: "theme.css", data: "body{background:url(https://evil.example)}" },
    ]);
    const zipPath = join(dataDir, "taeyeon-0.1.0.zip");
    writeFileSync(zipPath, zip);

    expect(importDreamSkinZipPackage({ path: zipPath }, dataDir, { allowPathImport: false }).status).toBe(403);
    expect(importDreamSkinZipPackage({ path: "relative.zip" }, dataDir, { allowPathImport: true }).status).toBe(400);

    const byPath = importDreamSkinZipPackage({ path: zipPath }, dataDir, { allowPathImport: true });
    expect(byPath.status).toBe(200);
    const item = byPath.body.item as { id: string; name: string; author?: string; license?: string };
    const wp = byPath.body.wallpaper as { enabled: boolean; sourceId: string; sourceType: string; applyPalette: boolean; focusX: number; focusY: number; palette: Record<string, string> };
    expect(item.id).toMatch(/^local_[a-f0-9]{20}$/);
    expect(item.name).toBe("霓虹夜色中的静谧凝望");
    expect(item.author).toBe("joey");
    expect(item.license).toBe("All Rights Reserved");
    expect(wp.enabled).toBe(true);
    expect(item.sourceType).toBe("dreamskin"); // cached item keeps DreamSkin metadata
    expect(wp.sourceType).toBe("local"); // config sourceType follows its local_<hash> cache id
    expect(wp.applyPalette).toBe(true); // DreamSkin colors still apply
    expect(wp.focusX).toBe(50);
    expect(wp.focusY).toBe(25);
    expect(wp.palette.card).toBeDefined();

    const files = readdirSync(join(dataDir, "wallpapers", "items", item.id)).sort();
    expect(files).toEqual(["image.png", "meta.json"]);
    expect(JSON.stringify(metaFilesRaw(join(dataDir, "wallpapers", "items", item.id)))).not.toContain("evil.example");

    // Re-import via zipBase64 hits the content-addressed cache and re-applies offline.
    const byB64 = importDreamSkinZipPackage({ zipBase64: zip.toString("base64") }, dataDir, { allowPathImport: false });
    expect(byB64.status).toBe(200);
    expect((byB64.body.item as { id: string }).id).toBe(item.id);
    expect(applyCachedWallpaper({ sourceId: item.id }, dataDir).status).toBe(200);
  });

  test("pageWithWallpaper is byte-identical when off, plan-only by default and cached by reference when active", async () => {
    const html = "<html><head><title>Plan</title></head><body>hi</body></html>";
    expect(pageWithWallpaper(html, dataDir, "plan")).toBe(html);

    importLocalWallpaper({ dataBase64: PNG_BYTES.toString("base64") }, dataDir, { allowPathImport: true });
    const planPage = pageWithWallpaper(html, dataDir, "plan");
    expect(planPage).toContain("pn-wallpaper-on");
    expect(planPage).toContain("--pn-wallpaper-image");
    expect(planPage).toContain('id="pn-wallpaper-style"');
    expect(pageWithWallpaper(html, dataDir, "plan")).toBe(planPage); // same cached string reference
    expect(pageWithWallpaper(html, dataDir, "review")).toBe(html);

    const { saveConfig } = await import("./config");
    const current = loadConfig().wallpaper!;
    saveConfig({ wallpaper: { ...current, scope: "all" } });
    expect(pageWithWallpaper(html, dataDir, "review")).toContain("pn-wallpaper-on");
    expect(existsSync(join(dataDir, "config.json"))).toBe(true);
  });
});
