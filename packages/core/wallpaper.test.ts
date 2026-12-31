import { describe, expect, test } from "bun:test";
import {
  contrastRatio,
  DEFAULT_WALLPAPER_CONFIG,
  dreamSkinToPalette,
  paletteToCssVars,
  WALLPAPER_CSS,
  wallpaperEnabledForSurface,
  wallpaperPanelVars,
  wallpaperToSave,
} from "./wallpaper";

describe("wallpaper config and palette", () => {
  test("wallpaperToSave ignores absent/non-object wallpaper so unrelated saves never clobber it", () => {
    expect(wallpaperToSave({})).toBeUndefined();
    expect(wallpaperToSave({ wallpaper: null })).toBeUndefined();
    expect(wallpaperToSave({ wallpaper: "x" })).toBeUndefined();
  });

  test("wallpaperToSave keeps only solid #rrggbb tokens and clamps numbers", () => {
    const saved = wallpaperToSave({
      wallpaper: {
        enabled: true,
        sourceId: "ver_abc12345",
        sourceType: "local",
        scope: "all",
        appearanceMode: "dark",
        applyPalette: false,
        overlayOpacity: 4,
        panelOpacity: -2,
        focusX: 140,
        focusY: -10,
        palette: {
          card: "#AABBCC",
          accent: "url(https://evil.example/x.css)",
          border: "rgb(1,2,3)",
          "not-a-token": "#112233",
        },
      },
    });
    expect(saved).toBeDefined();
    expect(saved!.sourceId).toBe("ver_abc12345");
    expect(saved!.sourceType).toBe("dreamskin"); // derived from ver_ prefix
    expect(saved!.overlayOpacity).toBe(0.85);
    expect(saved!.panelOpacity).toBe(0.2); // minimum translucent panel floor
    expect(saved!.focusX).toBe(100);
    expect(saved!.focusY).toBe(0);
    expect(saved!.palette).toEqual({ card: "#aabbcc" });
  });

  test("invalid source ids are cleared", () => {
    const saved = wallpaperToSave({ wallpaper: { enabled: true, sourceId: "../../etc/passwd" } });
    expect(saved!.sourceId).toBeNull();
  });

  test("scope gates plan-only by default and all surfaces only for scope=all", () => {
    const cfg = { ...DEFAULT_WALLPAPER_CONFIG, enabled: true, sourceId: "ver_abc12345", scope: "plan" as const };
    expect(wallpaperEnabledForSurface(cfg, "plan")).toBe(true);
    expect(wallpaperEnabledForSurface(cfg, "review")).toBe(false);
    expect(wallpaperEnabledForSurface(cfg, "annotate")).toBe(false);
    const all = { ...cfg, scope: "all" as const };
    expect(wallpaperEnabledForSurface(all, "review")).toBe(true);
    expect(wallpaperEnabledForSurface(all, "annotate")).toBe(true);
    expect(wallpaperEnabledForSurface({ ...cfg, enabled: false }, "plan")).toBe(false);
  });

  test("dreamSkinToPalette maps text with >= 4.5:1 contrast and preserves semantic colours", () => {
    const palette = dreamSkinToPalette({
      background: "#10131a",
      panel: "#171b24",
      panelAlt: "#202634",
      accent: "#3b82f6",
      accentAlt: "#60a5fa",
      text: "#555b66", // intentionally low contrast on #171b24
      muted: "#333a45",
    });
    const panel = "#171b24";
    expect(contrastRatio(palette.foreground!, palette.card ?? panel)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(palette["card-foreground"]!, panel)).toBeGreaterThanOrEqual(4.5);
    expect(palette.destructive).toBeUndefined();
    expect(palette.success).toBeUndefined();
    expect(palette.warning).toBeUndefined();

    const lightPalette = dreamSkinToPalette({
      background: "#f7f8fa",
      panel: "#ffffff",
      panelAlt: "#eef0f4",
      accent: "#2563eb",
      text: "#cccccc",
    });
    expect(contrastRatio(lightPalette.foreground!, "#ffffff")).toBeGreaterThanOrEqual(4.5);
  });

  test("paletteToCssVars keeps tokens solid so nested UI and diff layers never multiply alpha", () => {
    const vars = paletteToCssVars({ background: "#101010", card: "#202020", popover: "#303030", "code-bg": "#404040", accent: "#FF0000" });
    expect(vars["--background"]).toBe("#101010");
    expect(vars["--card"]).toBe("#202020");
    expect(vars["--popover"]).toBe("#303030");
    expect(vars["--code-bg"]).toBe("#404040");
    expect(vars["--accent"]).toBe("#ff0000");
  });

  test("wallpaperPanelVars isolates panel alpha to the outer shell and keeps sticky diff headers solid", () => {
    const vars = wallpaperPanelVars({ card: "#202830", background: "#101010" }, 0.65);
    expect(vars["--pn-wallpaper-panel-bg"]).toBe("rgba(32, 40, 48, 0.65)");
    expect(vars["--pn-diff-canvas-bg"]).toBe("transparent");
    expect(vars["--pn-diff-header-bg"]).toBe("#202830");
    expect(WALLPAPER_CSS).toContain("diffs-container{background-color:var(--pn-wallpaper-panel-bg");
    expect(WALLPAPER_CSS).toContain(".review-file-tree{background-color:transparent!important");
  });
});
