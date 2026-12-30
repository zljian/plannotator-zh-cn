/**
 * Pi-server routes for `/api/wallpapers/*` — mirrors packages/server/wallpaper-routes.ts.
 * Shared logic is vendored from packages/shared/wallpaper-store.ts.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { crossOriginRefusalBody, isSameOriginOrNoOrigin } from "../generated/request-origin.ts";
import type { WallpaperSurface } from "../generated/wallpaper.ts";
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
} from "../generated/wallpaper-store.ts";
import { json, send } from "./helpers.ts";

function sameOriginOk(req: IncomingMessage): boolean {
	return isSameOriginOrNoOrigin(req.headers.origin ?? null, req.headers.host ?? "", req.headers["sec-fetch-site"]);
}

function readCappedBuffer(req: IncomingMessage, maxBytes: number): Promise<Buffer | null> {
	const declared = Number(req.headers["content-length"] ?? "0");
	if (Number.isFinite(declared) && declared > maxBytes) {
		req.resume();
		return Promise.resolve(null);
	}
	return new Promise((resolvePromise) => {
		const chunks: Buffer[] = [];
		let size = 0;
		let over = false;
		req.on("data", (chunk: Buffer | string) => {
			if (over) return;
			const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
			size += buf.length;
			if (size > maxBytes) {
				over = true;
				chunks.length = 0;
				return;
			}
			chunks.push(buf);
		});
		req.on("end", () => resolvePromise(over ? null : Buffer.concat(chunks, size)));
		req.on("error", () => resolvePromise(null));
	});
}

export async function handleWallpaperRouteRequest(
	req: IncomingMessage,
	res: ServerResponse,
	url: URL,
	options: { isRemote: boolean; surface: WallpaperSurface },
): Promise<boolean> {
	if (!url.pathname.startsWith("/api/wallpapers")) return false;

	if (req.method === "GET") {
		if (url.pathname === "/api/wallpapers/themes") {
			const answer = await wallpaperListAnswer(url.searchParams);
			send(res, answer.body, answer.status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "private, max-age=15" });
			return true;
		}
		if (url.pathname === "/api/wallpapers/preview") {
			const preview = await wallpaperPreviewAnswer(url.searchParams);
			if (preview.status === 200 && preview.bytes && preview.mime) {
				send(res, preview.bytes, 200, { "Content-Type": preview.mime, "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff" });
			} else {
				json(res, { error: preview.error ?? "Thumbnail unavailable" }, preview.status);
			}
			return true;
		}
		if (url.pathname === "/api/wallpapers/active") {
			json(res, { ...activeWallpaperState(undefined, options.surface), wallpaper: currentWallpaperConfig() });
			return true;
		}
		if (url.pathname === "/api/wallpapers/local-list") {
			json(res, { items: listLocalWallpapers() });
			return true;
		}
		if (url.pathname.startsWith("/api/wallpapers/file/")) {
			let id = "";
			try { id = decodeURIComponent(url.pathname.slice("/api/wallpapers/file/".length)); } catch { id = ""; }
			const image = readWallpaperImage(id);
			if (image.status === 200 && image.bytes && image.mime) {
				send(res, image.bytes, 200, { "Content-Type": image.mime, "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff" });
			} else {
				json(res, { error: "Wallpaper image not found" }, 404);
			}
			return true;
		}
		json(res, { error: "Not found" }, 404);
		return true;
	}

	if (req.method === "POST") {
		if (!sameOriginOk(req)) {
			json(res, crossOriginRefusalBody(), 403);
			return true;
		}
		if (url.pathname === "/api/wallpapers/apply") {
			const buf = await readCappedBuffer(req, 16 * 1024);
			if (!buf) { json(res, { error: "Request body too large" }, 413); return true; }
			try {
				const result = applyCachedWallpaper(JSON.parse(buf.toString("utf8")));
				json(res, result.body, result.status);
			} catch {
				json(res, { error: "Invalid JSON body" }, 400);
			}
			return true;
		}
		if (url.pathname === "/api/wallpapers/import") {
			const buf = await readCappedBuffer(req, 64 * 1024);
			if (!buf) { json(res, { error: "Request body too large" }, 413); return true; }
			try {
				const result = await importDreamSkinWallpaper(JSON.parse(buf.toString("utf8")));
				json(res, result.body, result.status);
			} catch {
				json(res, { error: "Invalid JSON body" }, 400);
			}
			return true;
		}
		if (url.pathname === "/api/wallpapers/import-zip") {
			const buf = await readCappedBuffer(req, 50 * 1024 * 1024);
			if (!buf) { json(res, { error: "Theme package exceeds the size limit" }, 413); return true; }
			try {
				const result = importDreamSkinZipPackage(JSON.parse(buf.toString("utf8")), undefined, { allowPathImport: !options.isRemote });
				json(res, result.body, result.status);
			} catch {
				json(res, { error: "Invalid request body" }, 400);
			}
			return true;
		}
		if (url.pathname === "/api/wallpapers/local") {
			const buf = await readCappedBuffer(req, 29 * 1024 * 1024);
			if (!buf) { json(res, { error: "Image upload exceeds the size limit" }, 413); return true; }
			try {
				const result = importLocalWallpaper(JSON.parse(buf.toString("utf8")), undefined, { allowPathImport: !options.isRemote });
				json(res, result.body, result.status);
			} catch {
				json(res, { error: "Invalid request body" }, 400);
			}
			return true;
		}
		if (url.pathname === "/api/wallpapers/delete") {
			const buf = await readCappedBuffer(req, 16 * 1024);
			if (!buf) { json(res, { error: "Request body too large" }, 413); return true; }
			try {
				const result = deleteCachedWallpaper(JSON.parse(buf.toString("utf8")));
				json(res, result.body, result.status);
			} catch {
				json(res, { error: "Invalid JSON body" }, 400);
			}
			return true;
		}
		json(res, { error: "Not found" }, 404);
		return true;
	}

	json(res, { error: "Method not allowed" }, 405);
	return true;
}
