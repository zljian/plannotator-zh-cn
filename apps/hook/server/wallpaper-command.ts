/**
 * `plannotator wallpaper …`: DreamSkin gallery and local background images from a
 * shell (works with no server running; writes the same config.json and cache as
 * the Settings → Theme wallpaper panel).
 *
 * Dispatch-only subcommand (like `install-hooks`): its `--help` is handled here
 * and it is not advertised in top-level help or SUBCOMMAND_HELP.
 */

import { resolve } from "node:path";
import {
  DEFAULT_WALLPAPER_CONFIG,
  type WallpaperConfig,
} from "@plannotator/core/wallpaper";
import { loadConfig, saveConfig } from "@plannotator/shared/config";
import {
  deleteCachedWallpaper,
  importDreamSkinWallpaper,
  importDreamSkinZipPackage,
  importLocalWallpaper,
  wallpaperListAnswer,
  type DreamSkinCatalogItem,
  type WallpaperDownloader,
} from "@plannotator/shared/wallpaper-store";

export const WALLPAPER_COMMAND_USAGE = [
  "Usage:",
  "  plannotator wallpaper list [--limit <n>] [--offset <n>] [--json]",
  "  plannotator wallpaper search <query> [--json]",
  "  plannotator wallpaper apply <ver_...> ",
  "  plannotator wallpaper local <image-path>",
  "  plannotator wallpaper zip <dreamskin-package.zip>",
  "  plannotator wallpaper off",
  "  plannotator wallpaper remove <source-id>",
  "",
  "DreamSkin theme packages are downloaded by your own action into Plannotator's data dir,",
  "verified by SHA-256 and stored with author and licence metadata. theme.css is never used.",
  "Wallpapers apply to plan review pages by default (Settings -> Theme can extend to all pages).",
  "Exit codes: 0 done, 1 refused/failed, 2 bad usage.",
].join("\n");

export interface WallpaperCommandDeps {
  dataDir: string;
  cwd: string;
  download?: WallpaperDownloader;
  loadWallpaper?: () => WallpaperConfig | undefined;
  saveWallpaper?: (wallpaper: WallpaperConfig) => boolean;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

function takeValue(args: string[], flag: string): string | undefined | null {
  const at = args.indexOf(flag);
  if (at < 0) return undefined;
  const value = args[at + 1];
  args.splice(at, value === undefined || value.startsWith("--") ? 1 : 2);
  return value === undefined || value.startsWith("--") ? null : value;
}

function takeFlag(args: string[], flag: string): boolean {
  const at = args.indexOf(flag);
  if (at < 0) return false;
  args.splice(at, 1);
  return true;
}

export async function runWallpaperCommand(argv: string[], deps: WallpaperCommandDeps): Promise<number> {
  const out = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const err = deps.stderr ?? ((text: string) => process.stderr.write(text));
  const say = (line: string) => out(`${line}\n`);
  const usage = (message?: string) => {
    if (message) err(`${message}\n\n`);
    err(`${WALLPAPER_COMMAND_USAGE}\n`);
    return 2;
  };
  const refuse = (message: string) => {
    err(`wallpaper: ${message}\n`);
    return 1;
  };

  const loadWallpaper = deps.loadWallpaper ?? (() => loadConfig({ quiet: true }).wallpaper ?? DEFAULT_WALLPAPER_CONFIG);
  const saveWallpaper = deps.saveWallpaper ?? ((wallpaper: WallpaperConfig) => saveConfig({ wallpaper }));
  const downloadDeps = deps.download ? { download: deps.download } : {};

  const args = [...argv];
  const sub = args.shift();
  if (sub === undefined || sub === "--help" || sub === "-h" || args.includes("--help") || args.includes("-h")) {
    out(`${WALLPAPER_COMMAND_USAGE}\n`);
    return sub === undefined ? 2 : 0;
  }

  if (sub === "list" || sub === "search") {
    const json = takeFlag(args, "--json");
    let query = "";
    let limit = sub === "search" ? 50 : 24;
    let offset = 0;
    if (sub === "search") {
      const q = takeValue(args, "--query");
      if (q === null) return usage("--query needs a value.");
      if (args.length === 1 && !args[0]!.startsWith("-")) {
        query = args.shift()!;
      } else if (typeof q === "string") {
        query = q;
      } else {
        return usage("wallpaper search takes one query text.");
      }
    }
    const limitRaw = takeValue(args, "--limit");
    const offsetRaw = takeValue(args, "--offset");
    if (limitRaw === null || offsetRaw === null) return usage("--limit and --offset need numbers.");
    if (typeof limitRaw === "string") limit = Math.min(50, Math.max(1, Math.floor(Number(limitRaw) || 24)));
    if (typeof offsetRaw === "string") offset = Math.max(0, Math.floor(Number(offsetRaw) || 0));
    if (args.length > 0) return usage(`wallpaper ${sub} does not take ${args[0]}.`);

    let items: DreamSkinCatalogItem[] = [];
    let total = 0;
    if (sub === "search") {
      const needle = query.trim().toLowerCase();
      const collected: DreamSkinCatalogItem[] = [];
      for (let page = 0; page < 4; page++) {
        const answer = await wallpaperListAnswer(new URLSearchParams({ limit: "50", offset: String(page * 50) }), downloadDeps);
        if (answer.status !== 200) return refuse(`could not reach DreamSkin gallery: ${answer.body}`);
        const parsed = JSON.parse(answer.body) as { items?: DreamSkinCatalogItem[]; total?: number };
        const batch = parsed.items ?? [];
        total = typeof parsed.total === "number" ? parsed.total : total;
        collected.push(...batch);
        if (batch.length < 50) break;
      }
      items = collected.filter(
        (it) =>
          it.name.toLowerCase().includes(needle) ||
          (it.authorDisplayName ?? "").toLowerCase().includes(needle) ||
          (it.tags ?? []).some((tag) => tag.toLowerCase().includes(needle)),
      );
      total = items.length;
      if (offset > 0 || limit < 50) items = items.slice(offset, offset + limit);
    } else {
      const answer = await wallpaperListAnswer(new URLSearchParams({ limit: String(limit), offset: String(offset) }), downloadDeps);
      if (answer.status !== 200) return refuse(`could not reach DreamSkin gallery: ${answer.body}`);
      const parsed = JSON.parse(answer.body) as { items?: DreamSkinCatalogItem[]; total?: number };
      items = parsed.items ?? [];
      total = typeof parsed.total === "number" ? parsed.total : items.length;
    }

    if (json) {
      say(JSON.stringify({ items, total, limit, offset }));
    } else if (items.length === 0) {
      say("No matching DreamSkin themes.");
    } else {
      for (const item of items) {
        say(`${item.id}  "${item.name}"  by ${item.authorDisplayName ?? "unknown"}  [${item.license ?? "unknown"}]`);
      }
      say(`${items.length} shown (${total} total). Apply: plannotator wallpaper apply <id>`);
    }
    return 0;
  }

  if (sub === "apply") {
    if (args.length !== 1 || args[0]!.startsWith("-")) return usage("wallpaper apply takes one DreamSkin version id (ver_...).");
    const result = await importDreamSkinWallpaper({ versionId: args[0] }, deps.dataDir, downloadDeps);
    if (result.status !== 200) return refuse(typeof result.body.error === "string" ? result.body.error : "import failed");
    const item = result.body.item as { name?: string; id?: string } | undefined;
    say(`Using wallpaper "${item?.name ?? args[0]}" (${item?.id ?? args[0]}). New plan pages show it now.`);
    return 0;
  }

  if (sub === "local") {
    if (args.length !== 1 || args[0]!.startsWith("-")) return usage("wallpaper local takes one PNG, JPEG or WebP file path.");
    const file = resolve(deps.cwd, args[0]!);
    const result = importLocalWallpaper({ path: file }, deps.dataDir, { allowPathImport: true });
    if (result.status !== 200) return refuse(typeof result.body.error === "string" ? result.body.error : "local import failed");
    const item = result.body.item as { name?: string; id?: string } | undefined;
    say(`Using local wallpaper "${item?.name ?? file}" (${item?.id ?? ""}). New plan pages show it now.`);
    return 0;
  }

  if (sub === "zip") {
    if (args.length !== 1 || args[0]!.startsWith("-")) return usage("wallpaper zip takes one DreamSkin .zip package path.");
    const file = resolve(deps.cwd, args[0]!);
    const result = importDreamSkinZipPackage({ path: file }, deps.dataDir, { allowPathImport: true });
    if (result.status !== 200) return refuse(typeof result.body.error === "string" ? result.body.error : "zip import failed");
    const item = result.body.item as { name?: string; id?: string } | undefined;
    say(`Using DreamSkin package "${item?.name ?? file}" (${item?.id ?? ""}). New plan pages show it now.`);
    return 0;
  }

  if (sub === "off") {
    if (args.length > 0) return usage("wallpaper off takes no arguments.");
    const current = loadWallpaper() ?? DEFAULT_WALLPAPER_CONFIG;
    if (!saveWallpaper({ ...current, enabled: false })) {
      return refuse("config.json could not be saved (a file that is not valid JSON is never written over).");
    }
    say("Wallpaper off. Your theme palette is unchanged.");
    return 0;
  }

  if (sub === "remove") {
    if (args.length !== 1 || args[0]!.startsWith("-")) return usage("wallpaper remove takes one cached source id.");
    const result = deleteCachedWallpaper({ sourceId: args[0] }, deps.dataDir);
    if (result.status !== 200) return refuse(typeof result.body.error === "string" ? result.body.error : "remove failed");
    say(`Removed cached wallpaper ${args[0]}.`);
    return 0;
  }

  return usage(`unknown wallpaper command "${sub}".`);
}
