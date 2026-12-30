/**
 * `/api/wallpapers/*` and wallpaper config save on the Pi (node:http) servers.
 * Mirrors packages/server/wallpaper-route.test.ts. No external network calls.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./generated/config.ts";
import { startPlanReviewServer, startReviewServer } from "./server.ts";

const MINIMAL_HTML = "<html><head></head><body>Plannotator</body></html>";
const PATCH = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-a\n+b\n";
const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("pi-route-test")]);
const KEYS = ["PLANNOTATOR_DATA_DIR", "PLANNOTATOR_PORT", "PLANNOTATOR_REMOTE", "PLANNOTATOR_AI"] as const;
const saved: Record<string, string | undefined> = {};
let dataDir: string;

beforeEach(() => {
  for (const key of KEYS) saved[key] = process.env[key];
  dataDir = mkdtempSync(join(tmpdir(), "pn-pi-wallpaper-route-"));
  process.env.PLANNOTATOR_DATA_DIR = dataDir;
  process.env.PLANNOTATOR_REMOTE = "0";
  process.env.PLANNOTATOR_AI = "disabled";
  delete process.env.PLANNOTATOR_PORT;
});

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(dataDir, { recursive: true, force: true });
});

describe("Pi wallpaper routes and page injection", () => {
  test("plan server serves active state, applies local upload, saves config and injects first-paint CSS", async () => {
    const server = await startPlanReviewServer({ plan: "# Plan", origin: "opencode", htmlContent: MINIMAL_HTML });
    try {
      expect(await (await fetch(`${server.url}/`)).text()).toBe(MINIMAL_HTML);

      const cross = await fetch(`${server.url}/api/wallpapers/local`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
        body: JSON.stringify({ dataBase64: PNG_BYTES.toString("base64") }),
      });
      expect(cross.status).toBe(403);
      const crossZip = await fetch(`${server.url}/api/wallpapers/import-zip`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
        body: JSON.stringify({ zipBase64: "AAAA" }),
      });
      expect(crossZip.status).toBe(403);

      const imported = await fetch(`${server.url}/api/wallpapers/local`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: server.url },
        body: JSON.stringify({ dataBase64: PNG_BYTES.toString("base64"), fileName: "bg.png" }),
      });
      expect(imported.status).toBe(200);
      const body = (await imported.json()) as { wallpaper: { sourceId: string; enabled: boolean } };
      expect(body.wallpaper.enabled).toBe(true);

      const page = await (await fetch(`${server.url}/`)).text();
      expect(page).toContain("pn-wallpaper-on");
      const img = await fetch(`${server.url}/api/wallpapers/file/${body.wallpaper.sourceId}`);
      expect(img.status).toBe(200);
      expect(img.headers.get("content-type")).toBe("image/png");

      const savedOff = await fetch(`${server.url}/api/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: server.url },
        body: JSON.stringify({ wallpaper: { ...body.wallpaper, enabled: false } }),
      });
      expect(savedOff.status).toBe(200);
      expect(loadConfig().wallpaper?.enabled).toBe(false);
      expect(await (await fetch(`${server.url}/`)).text()).toBe(MINIMAL_HTML);
    } finally {
      server.stop();
    }
  });

  test("review server honors plan-only scope until extended via scope=all", async () => {
    const reviewServer = await startReviewServer({ rawPatch: PATCH, gitRef: "HEAD", htmlContent: MINIMAL_HTML, origin: "opencode" });
    try {
      const local = await fetch(`${reviewServer.url}/api/wallpapers/local`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: reviewServer.url },
        body: JSON.stringify({ dataBase64: PNG_BYTES.toString("base64") }),
      });
      expect(local.status).toBe(200);
      expect(await (await fetch(`${reviewServer.url}/`)).text()).toBe(MINIMAL_HTML);

      const cur = loadConfig().wallpaper!;
      const put = await fetch(`${reviewServer.url}/api/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: reviewServer.url },
        body: JSON.stringify({ wallpaper: { ...cur, scope: "all" } }),
      });
      expect(put.status).toBe(200);
      expect(await (await fetch(`${reviewServer.url}/`)).text()).toContain("pn-wallpaper-on");
    } finally {
      reviewServer.stop();
    }
  });
});
