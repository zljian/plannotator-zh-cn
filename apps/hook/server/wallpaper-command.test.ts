import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWallpaperCommand } from "./wallpaper-command";
import { loadConfig } from "@plannotator/shared/config";

const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("cli-test")]);

let dataDir: string;
let prevDataDir: string | undefined;
beforeEach(() => {
  prevDataDir = process.env.PLANNOTATOR_DATA_DIR;
  dataDir = mkdtempSync(join(tmpdir(), "pn-wallpaper-cli-"));
  process.env.PLANNOTATOR_DATA_DIR = dataDir;
});
afterEach(() => {
  if (prevDataDir === undefined) delete process.env.PLANNOTATOR_DATA_DIR;
  else process.env.PLANNOTATOR_DATA_DIR = prevDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

describe("plannotator wallpaper CLI", () => {
  test("help and bad usage exit codes", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const deps = { dataDir, cwd: dataDir, stdout: (s: string) => out.push(s), stderr: (s: string) => err.push(s) };
    expect(await runWallpaperCommand(["--help"], deps)).toBe(0);
    expect(out.join("")).toContain("plannotator wallpaper apply");
    expect(await runWallpaperCommand([], deps)).toBe(2);
    expect(await runWallpaperCommand(["nope"], deps)).toBe(2);
  });

  test("local -> list/off via config and remove work offline against the sandbox data dir", async () => {
    const img = join(dataDir, "bg.png");
    writeFileSync(img, PNG_BYTES);
    const lines: string[] = [];
    const deps = { dataDir, cwd: dataDir, stdout: (s: string) => lines.push(s), stderr: (s: string) => lines.push(s) };

    expect(await runWallpaperCommand(["local", img], deps)).toBe(0);
    const cfg = loadConfig().wallpaper;
    expect(cfg?.enabled).toBe(true);
    expect(cfg?.sourceType).toBe("local");

    expect(await runWallpaperCommand(["off"], deps)).toBe(0);
    expect(loadConfig().wallpaper?.enabled).toBe(false);
    expect(loadConfig().wallpaper?.sourceId).toBe(cfg?.sourceId);

    expect(await runWallpaperCommand(["remove", cfg!.sourceId!], deps)).toBe(0);
    expect(lines.join("\n")).toContain("Removed cached wallpaper");
  });
});
