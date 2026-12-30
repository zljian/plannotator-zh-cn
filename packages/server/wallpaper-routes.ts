/**
 * Bun-server routes for `/api/wallpapers/*` (plan, review and annotate servers).
 * Mirrors the Pi route adapter in apps/pi-extension/server/wallpaper-routes.ts;
 * all logic and caching live in packages/shared/wallpaper-store.ts.
 */

import { crossOriginRefusalBody, isSameOriginOrNoOrigin } from "@plannotator/shared/request-origin";
import { isSameOriginRequest } from "./request-origin-guard";
import { readCappedText } from "./capped-body";
import {
  activeWallpaperState,
  applyCachedWallpaper,
  currentWallpaperConfig,
  deleteCachedWallpaper,
  importDreamSkinWallpaper,
  importDreamSkinZipPackage,
  importLocalWallpaper,
  listLocalWallpapers,
  readWallpaperImage,
  wallpaperListAnswer,
  wallpaperPreviewAnswer,
} from "@plannotator/shared/wallpaper-store";
import type { WallpaperSurface } from "@plannotator/core/wallpaper";

const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } as const;

function jsonBody(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

export interface WallpaperRouteOptions {
  isRemote: boolean;
  surface: WallpaperSurface;
}

export async function handleWallpaperRoute(req: Request, url: URL, options: WallpaperRouteOptions): Promise<Response | null> {
  if (!url.pathname.startsWith("/api/wallpapers")) return null;
  const sameOrigin = isSameOriginOrNoOrigin(req.headers.get("origin"), url.host, req.headers.get("sec-fetch-site"));

  if (req.method === "GET") {
    if (url.pathname === "/api/wallpapers/themes") {
      const answer = await wallpaperListAnswer(url.searchParams);
      return new Response(answer.body, { status: answer.status, headers: { ...JSON_HEADERS, "Cache-Control": "private, max-age=15" } });
    }
    if (url.pathname === "/api/wallpapers/preview") {
      const preview = await wallpaperPreviewAnswer(url.searchParams);
      if (preview.status === 200 && preview.bytes && preview.mime) {
        return new Response(new Uint8Array(preview.bytes), { status: 200, headers: { "Content-Type": preview.mime, "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff" } });
      }
      return jsonBody({ error: preview.error ?? "Thumbnail unavailable" }, preview.status);
    }
    if (url.pathname === "/api/wallpapers/active") {
      return new Response(JSON.stringify({ ...activeWallpaperState(undefined, options.surface), wallpaper: currentWallpaperConfig() }), { status: 200, headers: JSON_HEADERS });
    }
    if (url.pathname === "/api/wallpapers/local-list") {
      return jsonBody({ items: listLocalWallpapers() });
    }
    if (url.pathname.startsWith("/api/wallpapers/file/")) {
      const id = decodeURIComponent(url.pathname.slice("/api/wallpapers/file/".length));
      const image = readWallpaperImage(id);
      if (image.status === 200 && image.bytes && image.mime) {
        return new Response(new Uint8Array(image.bytes), { status: 200, headers: { "Content-Type": image.mime, "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff" } });
      }
      return jsonBody({ error: "Wallpaper image not found" }, 404);
    }
    return jsonBody({ error: "Not found" }, 404);
  }

  if (req.method === "POST") {
    if (!sameOrigin) return jsonBody(crossOriginRefusalBody(), 403);
    if (url.pathname === "/api/wallpapers/apply") {
      const text = await readCappedText(req, 16 * 1024);
      if (text === null) return jsonBody({ error: "Request body too large" }, 413);
      try {
        const result = applyCachedWallpaper(JSON.parse(text));
        return jsonBody(result.body, result.status);
      } catch {
        return jsonBody({ error: "Invalid JSON body" }, 400);
      }
    }
    if (url.pathname === "/api/wallpapers/import") {
      const text = await readCappedText(req, 64 * 1024);
      if (text === null) return jsonBody({ error: "Request body too large" }, 413);
      try {
        const result = await importDreamSkinWallpaper(JSON.parse(text));
        return jsonBody(result.body, result.status);
      } catch {
        return jsonBody({ error: "Invalid JSON body" }, 400);
      }
    }
    if (url.pathname === "/api/wallpapers/import-zip") {
      if (!isSameOriginRequest(req)) return jsonBody(crossOriginRefusalBody(), 403);
      const text = await readCappedText(req, 50 * 1024 * 1024);
      if (text === null) return jsonBody({ error: "Theme package exceeds the size limit" }, 413);
      try {
        const result = importDreamSkinZipPackage(JSON.parse(text), undefined, { allowPathImport: !options.isRemote });
        return jsonBody(result.body, result.status);
      } catch {
        return jsonBody({ error: "Invalid request body" }, 400);
      }
    }
    if (url.pathname === "/api/wallpapers/local") {
      // Local file path reads never run on a remote session; uploads are same-origin only.
      if (!isSameOriginRequest(req)) return jsonBody(crossOriginRefusalBody(), 403);
      const text = await readCappedText(req, 29 * 1024 * 1024);
      if (text === null) return jsonBody({ error: "Image upload exceeds the size limit" }, 413);
      try {
        const result = importLocalWallpaper(JSON.parse(text), undefined, { allowPathImport: !options.isRemote });
        return jsonBody(result.body, result.status);
      } catch {
        return jsonBody({ error: "Invalid request body" }, 400);
      }
    }
    if (url.pathname === "/api/wallpapers/delete") {
      const text = await readCappedText(req, 16 * 1024);
      if (text === null) return jsonBody({ error: "Request body too large" }, 413);
      try {
        const result = deleteCachedWallpaper(JSON.parse(text));
        return jsonBody(result.body, result.status);
      } catch {
        return jsonBody({ error: "Invalid JSON body" }, 400);
      }
    }
    return jsonBody({ error: "Not found" }, 404);
  }

  return jsonBody({ error: "Method not allowed" }, 405);
}
