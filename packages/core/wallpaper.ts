/**
 * Wallpaper config validation, DreamSkin colour mapping and panel CSS values.
 *
 * Browser-safe (no node imports): used by the servers, the vendored Pi code and
 * the UI's live-preview helper. Third-party theme.css from DreamSkin is NEVER
 * loaded — only its hex colours and art focus/mode fields are read, validated and
 * mapped onto Plannotator's tokens with WCAG contrast guards.
 */

import { THEME_TOKENS, type ThemeToken } from "./theme-file";
import type { WallpaperConfig } from "./config-types";

export type { WallpaperConfig, WallpaperScope, WallpaperAppearanceMode, WallpaperSourceType } from "./config-types";

export const DEFAULT_WALLPAPER_CONFIG: WallpaperConfig = {
  enabled: false,
  sourceId: null,
  sourceType: "dreamskin",
  scope: "plan",
  appearanceMode: "auto",
  applyPalette: true,
  overlayOpacity: 0.45,
  panelOpacity: 0.88,
  focusX: 50,
  focusY: 50,
};

/**
 * Pseudo-element background layer rules shared by first-paint injection and live preview.
 *
 * Panel fill is painted ONCE on the outer shell (`diffs-container`, `.review-sidebar`)
 * via `--pn-wallpaper-panel-bg`. Pierre's shadow DOM and nested file-tree paint
 * transparent (via `--pn-diff-canvas-bg` / `--tree-bg`), because stacking rgba fills
 * on nested elements multiplies their alpha and hides the wallpaper.
 */
export const WALLPAPER_CSS = `html.pn-wallpaper-on,html.pn-wallpaper-on body{background-color:transparent!important;background-image:none!important}html.pn-wallpaper-on .pn-app-viewport{background-color:transparent!important;background-image:none!important}html.pn-wallpaper-on diffs-container{background-color:var(--pn-wallpaper-panel-bg,var(--card))!important}html.pn-wallpaper-on .review-sidebar{background:var(--pn-wallpaper-panel-bg,var(--card))!important}html.pn-wallpaper-on .review-file-tree{background-color:transparent!important;--tree-bg:transparent;--trees-bg-override:transparent}html.pn-wallpaper-on main.bg-card{background-color:transparent!important}html.pn-wallpaper-on article.bg-card{background-color:var(--pn-wallpaper-panel-bg,var(--card))!important}html.pn-wallpaper-on .pn-app-viewport aside.bg-card{background-color:var(--pn-wallpaper-panel-bg,var(--card))!important}html.pn-wallpaper-on::before,html.pn-wallpaper-on::after{content:"";position:fixed;inset:0;z-index:-1;pointer-events:none}html.pn-wallpaper-on::before{background-image:var(--pn-wallpaper-image);background-size:cover;background-repeat:no-repeat;background-position:var(--pn-wallpaper-pos,50% 50%)}html.pn-wallpaper-on::after{background-color:var(--pn-wallpaper-scrim)}@media print{html.pn-wallpaper-on,html.pn-wallpaper-on body{background:#fff!important}html.pn-wallpaper-on::before,html.pn-wallpaper-on::after{display:none!important}}`;

export const DREAMSKIN_VERSION_PATTERN = /^ver_[a-z0-9]{8,64}$/;
const LOCAL_WALLPAPER_ID_PATTERN = /^local_[a-f0-9]{16,32}$/;
const SOLID_HEX_PATTERN = /^#[0-9a-f]{6}$/i;

export type WallpaperSourceIdCheck = { ok: true; sourceId: string; sourceType: "dreamskin" | "local" } | { ok: false };

export function checkWallpaperSourceId(value: unknown): WallpaperSourceIdCheck {
  if (typeof value !== "string") return { ok: false };
  if (DREAMSKIN_VERSION_PATTERN.test(value)) return { ok: true, sourceId: value, sourceType: "dreamskin" };
  if (LOCAL_WALLPAPER_ID_PATTERN.test(value)) return { ok: true, sourceId: value, sourceType: "local" };
  return { ok: false };
}

export type WallpaperSurface = "plan" | "review" | "annotate" | "goal";

/** Whether the wallpaper layer is drawn on `surface` (default: plan review only). */
export function wallpaperEnabledForSurface(cfg: WallpaperConfig | undefined | null, surface: WallpaperSurface): boolean {
  if (!cfg || !cfg.enabled || !cfg.sourceId) return false;
  if (!checkWallpaperSourceId(cfg.sourceId).ok) return false;
  return cfg.scope === "all" || surface === "plan";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Validate `body.wallpaper` for `POST /api/config`. Returns `undefined` when the
 * key is absent or not an object (so an unrelated config write never clobbers it),
 * and a clean `WallpaperConfig` with unknown keys and non-hex palette values dropped.
 */
export function wallpaperToSave(body: unknown): WallpaperConfig | undefined {
  const record = asRecord(body);
  if (!record || record.wallpaper === undefined) return undefined;
  const raw = asRecord(record.wallpaper);
  if (!raw) return undefined;

  const idCheck = checkWallpaperSourceId(raw.sourceId);
  const palette: Partial<Record<ThemeToken, string>> = {};
  const rawPalette = asRecord(raw.palette);
  if (rawPalette) {
    for (const token of THEME_TOKENS) {
      const value = rawPalette[token];
      if (typeof value === "string" && SOLID_HEX_PATTERN.test(value)) palette[token] = value.toLowerCase();
    }
  }

  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : false,
    sourceId: idCheck.ok ? idCheck.sourceId : null,
    sourceType: idCheck.ok ? idCheck.sourceType : raw.sourceType === "local" ? "local" : "dreamskin",
    scope: raw.scope === "all" ? "all" : "plan",
    appearanceMode: raw.appearanceMode === "light" || raw.appearanceMode === "dark" ? raw.appearanceMode : "auto",
    applyPalette: typeof raw.applyPalette === "boolean" ? raw.applyPalette : true,
    overlayOpacity: round2(clampNumber(raw.overlayOpacity, 0, 0.85, DEFAULT_WALLPAPER_CONFIG.overlayOpacity)),
    panelOpacity: round2(clampNumber(raw.panelOpacity, 0.2, 1, DEFAULT_WALLPAPER_CONFIG.panelOpacity)),
    focusX: round2(clampNumber(raw.focusX, 0, 100, 50)),
    focusY: round2(clampNumber(raw.focusY, 0, 100, 50)),
    palette,
  };
}

// ── Colour math (solid hex input/output; alpha is flattened on a backdrop) ─────

export interface Rgb { r: number; g: number; b: number }

export function parseColorHex(hex: unknown): { r: number; g: number; b: number; a: number } | null {
  if (typeof hex !== "string") return null;
  const s = hex.trim();
  if (!/^#[0-9a-f]{3,8}$/i.test(s)) return null;
  const body = s.slice(1);
  let r = 0, g = 0, b = 0, a = 1;
  if (body.length === 3 || body.length === 4) {
    r = parseInt(body[0]! + body[0], 16);
    g = parseInt(body[1]! + body[1], 16);
    b = parseInt(body[2]! + body[2], 16);
    if (body.length === 4) a = parseInt(body[3]! + body[3], 16) / 255;
  } else if (body.length === 6 || body.length === 8) {
    r = parseInt(body.slice(0, 2), 16);
    g = parseInt(body.slice(2, 4), 16);
    b = parseInt(body.slice(4, 6), 16);
    if (body.length === 8) a = parseInt(body.slice(6, 8), 16) / 255;
  } else {
    return null;
  }
  return { r, g, b, a };
}

export function rgbToHex(c: Rgb): string {
  const toHex = (n: number) => Math.round(Math.max(0, Math.min(255, n))).toString(16).padStart(2, "0");
  return `#${toHex(c.r)}${toHex(c.g)}${toHex(c.b)}`;
}

/** Flatten a #hex colour (which may carry alpha) over `backdropHex` into solid `#rrggbb`. */
export function flattenHex(hex: unknown, backdropHex: string, fallback: string): string {
  const parsed = parseColorHex(hex);
  if (!parsed) return fallback;
  const bg = parseColorHex(backdropHex) ?? { r: 24, g: 26, b: 32 };
  const a = Math.max(0, Math.min(1, parsed.a));
  return rgbToHex({
    r: parsed.r * a + bg.r * (1 - a),
    g: parsed.g * a + bg.g * (1 - a),
    b: parsed.b * a + bg.b * (1 - a),
  });
}

export function mixColors(aHex: string, bHex: string, bWeight: number): string {
  const a = parseColorHex(aHex) ?? { r: 0, g: 0, b: 0 };
  const b = parseColorHex(bHex) ?? { r: 255, g: 255, b: 255 };
  const w = Math.max(0, Math.min(1, bWeight));
  return rgbToHex({ r: a.r + (b.r - a.r) * w, g: a.g + (b.g - a.g) * w, b: a.b + (b.b - a.b) * w });
}

function channelLum(v: number): number {
  const s = v / 255;
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

export function relativeLuminance(hex: string): number {
  const c = parseColorHex(hex) ?? { r: 0, g: 0, b: 0 };
  return 0.2126 * channelLum(c.r) + 0.7152 * channelLum(c.g) + 0.0722 * channelLum(c.b);
}

export function contrastRatio(aHex: string, bHex: string): number {
  const l1 = relativeLuminance(aHex);
  const l2 = relativeLuminance(bHex);
  const [hi, lo] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}

/** Pick black or white (or the supplied dark/light pair) for best contrast on `bgHex`. */
export function bestForegroundOn(bgHex: string, dark = "#111318", light = "#f8fafc"): string {
  return contrastRatio(dark, bgHex) >= contrastRatio(light, bgHex) ? dark : light;
}

/** Nudge `fgHex` toward `towardHex` until contrast against `bgHex` reaches `minRatio` (or step budget runs out). */
export function ensureContrast(fgHex: string, bgHex: string, minRatio: number): string {
  if (contrastRatio(fgHex, bgHex) >= minRatio) return fgHex;
  const toward = relativeLuminance(bgHex) > 0.4 ? "#000000" : "#ffffff";
  let candidate = fgHex;
  for (let i = 1; i <= 20; i += 1) {
    candidate = mixColors(fgHex, toward, i / 20);
    if (contrastRatio(candidate, bgHex) >= minRatio) return candidate;
  }
  return toward;
}

/** DreamSkin displayMeta.colors / theme.json colors keys. */
export interface DreamSkinColors {
  background?: string;
  panel?: string;
  panelAlt?: string;
  accent?: string;
  accentAlt?: string;
  secondary?: string;
  highlight?: string;
  text?: string;
  muted?: string;
  line?: string;
  [key: string]: unknown;
}

export interface DreamSkinArt {
  focusX?: number;
  focusY?: number;
  safeArea?: "none" | "left" | "right" | string;
  taskMode?: "ambient" | "full" | "off" | string;
}

export function overlayDefaultForTaskMode(taskMode: unknown): number {
  if (taskMode === "full") return 0.2;
  if (taskMode === "off") return 0.6;
  return 0.45;
}

/**
 * Map DreamSkin's 10 theme colours onto Plannotator's THEME_TOKENS.
 * Semantic state colours (destructive/success/warning) are left to the active
 * theme so red/green meaning never gets swapped by a wallpaper palette. Text and
 * accent foregrounds are contrast-checked against their backgrounds.
 */
export function dreamSkinToPalette(colors: DreamSkinColors | undefined | null): Partial<Record<ThemeToken, string>> {
  if (!colors || typeof colors !== "object") return {};
  const background = flattenHex(colors.background, "#181a20", "#1e2129");
  const isLight = relativeLuminance(background) > 0.5;
  const baseTextFallback = isLight ? "#1c1f26" : "#eceef2";
  const panel = flattenHex(colors.panel, background, isLight ? "#f7f7f9" : "#262932");
  const panelAlt = flattenHex(colors.panelAlt, panel, isLight ? "#eceef2" : "#2f333d");
  const text = ensureContrast(flattenHex(colors.text, panel, baseTextFallback), panel, 4.5);
  const mutedText = ensureContrast(flattenHex(colors.muted, panel, text), panel, 4.2);
  const accent = flattenHex(colors.accent, panel, isLight ? "#3b6ef6" : "#6ea8fe");
  const accentAlt = flattenHex(colors.accentAlt ?? colors.highlight, panel, accent);
  const secondary = flattenHex(colors.secondary, panelAlt, panelAlt);
  const border = flattenHex(colors.line, panel, mixColors(panel, text, 0.2));

  const fgOnPrimary = bestForegroundOn(accent);
  const fgOnAccent = bestForegroundOn(accentAlt);

  return {
    "background": background,
    "foreground": text,
    "card": panel,
    "card-foreground": text,
    "popover": panel,
    "popover-foreground": text,
    "primary": accent,
    "primary-foreground": fgOnPrimary,
    "secondary": secondary,
    "secondary-foreground": ensureContrast(text, secondary, 4.5),
    "muted": panelAlt,
    "muted-foreground": ensureContrast(mutedText, panelAlt, 4.2),
    "accent": accentAlt,
    "accent-foreground": fgOnAccent,
    "border": border,
    "input": border,
    "ring": accent,
    "code-bg": panelAlt,
    "focus-highlight": mixColors(accent, background, 0.75),
  };
}

/**
 * Build the CSS custom property map from a palette.
 *
 * Tokens stay SOLID hex: semi-transparent global tokens get read back by Pierre
 * and card/menu children and stacked on nested elements, multiplying alpha into
 * near-total opacity. Translucency is confined to `wallpaperPanelVars`.
 */
export function paletteToCssVars(palette: Partial<Record<string, string>>): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const [key, hex] of Object.entries(palette)) {
    if (typeof hex !== "string" || !SOLID_HEX_PATTERN.test(hex)) continue;
    vars[`--${key}`] = hex.toLowerCase();
  }
  return vars;
}

/**
 * Variables that give the wallpaper a single translucent panel layer without
 * multi-layer alpha stacking:
 * - `--pn-wallpaper-panel-bg`: the one panel fill drawn by WALLPAPER_CSS on the outer shell.
 * - `--pn-diff-canvas-bg`: `transparent` for Pierre's nested fills (lines, pre/code, gutter).
 * - `--pn-diff-header-bg`: solid fill for sticky file headers so scrolling code never shows through.
 */
export function wallpaperPanelVars(
  palette: Partial<Record<string, string>>,
  panelOpacity: number,
  fallbackBgHex = "#12141a",
): Record<string, string> {
  const candidate = palette.card || palette.background || fallbackBgHex;
  const solid = (typeof candidate === "string" && parseColorHex(candidate)) ? candidate.toLowerCase() : fallbackBgHex;
  const rgb = parseColorHex(solid) ?? { r: 18, g: 20, b: 26 };
  const alpha = round2(clampNumber(panelOpacity, 0.2, 1, DEFAULT_WALLPAPER_CONFIG.panelOpacity));
  return {
    "--pn-wallpaper-panel-bg": `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${alpha})`,
    "--pn-diff-canvas-bg": "transparent",
    "--pn-diff-header-bg": solid,
  };
}
