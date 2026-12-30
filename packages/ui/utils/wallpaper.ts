/**
 * Live wallpaper DOM applier (plan/review/annotate pages).
 *
 * Mirrors the first-paint bootstrap in packages/shared/wallpaper-store.ts:
 * sets one class and CSS custom properties on `<html>` (never inserts app DOM nodes),
 * and on disable removes every variable and style element it (or the bootstrap
 * script) wrote so the active `.theme-*` palette is restored without a reload.
 */

import { WALLPAPER_CSS } from '@plannotator/core/wallpaper';

export interface WallpaperLayerState {
  imageUrl: string;
  focusX: number;
  focusY: number;
  scrim: string;
  vars: Record<string, string>;
}

export interface ActiveWallpaper {
  enabled: boolean;
  state?: WallpaperLayerState;
}

declare global {
  interface Window {
    __PLANNOTATOR_WALLPAPER__?: ActiveWallpaper;
  }
}

const managedVarKeys = new Set<string>();
const STYLE_ID = 'pn-wallpaper-style';

function ensureStyleElement(): void {
  if (typeof document === 'undefined') return;
  let styleEl = document.getElementById(STYLE_ID);
  if (!styleEl) {
    styleEl = document.createElement('style');
    styleEl.id = STYLE_ID;
    document.head.appendChild(styleEl);
  }
  if (styleEl.textContent !== WALLPAPER_CSS) styleEl.textContent = WALLPAPER_CSS;
}

function cssUrl(url: string): string {
  return `url(${JSON.stringify(url)})`;
}

export function applyWallpaperToDom(active: ActiveWallpaper | null | undefined): void {
  if (typeof document === 'undefined') return;
  const html = document.documentElement;
  const style = html.style;
  const previous = typeof window !== 'undefined' ? window.__PLANNOTATOR_WALLPAPER__ : undefined;
  if (typeof window !== 'undefined') window.__PLANNOTATOR_WALLPAPER__ = active ?? { enabled: false };

  const previousVarKeys = previous?.state?.vars ? Object.keys(previous.state.vars) : [];

  if (!active || !active.enabled || !active.state) {
    html.classList.remove('pn-wallpaper-on');
    style.removeProperty('--pn-wallpaper-image');
    style.removeProperty('--pn-wallpaper-pos');
    style.removeProperty('--pn-wallpaper-scrim');
    const toRemove = new Set<string>([...managedVarKeys, ...previousVarKeys]);
    for (const key of toRemove) style.removeProperty(key);
    managedVarKeys.clear();
    document.getElementById(STYLE_ID)?.remove();
    return;
  }

  ensureStyleElement();
  const state = active.state;
  html.classList.add('pn-wallpaper-on');
  style.setProperty('--pn-wallpaper-image', cssUrl(state.imageUrl));
  style.setProperty('--pn-wallpaper-pos', `${state.focusX}% ${state.focusY}%`);
  style.setProperty('--pn-wallpaper-scrim', state.scrim);

  const nextKeys = new Set(Object.keys(state.vars));
  for (const key of managedVarKeys) {
    if (!nextKeys.has(key)) style.removeProperty(key);
  }
  for (const [key, value] of Object.entries(state.vars)) {
    style.setProperty(key, value);
  }
  managedVarKeys.clear();
  for (const key of nextKeys) managedVarKeys.add(key);
}
