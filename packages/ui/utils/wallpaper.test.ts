import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { applyWallpaperToDom } from './wallpaper';

beforeEach(() => {
  if (typeof document === 'undefined') GlobalRegistrator.register();
});

afterEach(() => {
  applyWallpaperToDom(null);
  GlobalRegistrator.unregister();
});

describe('applyWallpaperToDom', () => {
  test('enables pseudo-element layer, live-updates vars and fully restores original theme on disable', () => {
    const html = document.documentElement;
    html.style.setProperty('--card', '#original-card');
    html.classList.add('theme-plannotator');

    applyWallpaperToDom({
      enabled: true,
      state: {
        imageUrl: '/api/wallpapers/file/ver_test1234',
        focusX: 30,
        focusY: 60,
        scrim: 'rgba(16, 21, 29, 0.45)',
        vars: { '--card': 'rgba(27, 34, 48, 0.88)', '--background': 'rgba(17, 21, 29, 0.88)' },
      },
    });
    expect(html.classList.contains('pn-wallpaper-on')).toBe(true);
    expect(document.getElementById('pn-wallpaper-style')).not.toBeNull();
    expect(html.style.getPropertyValue('--card')).toBe('rgba(27, 34, 48, 0.88)');
    expect(html.style.getPropertyValue('--pn-wallpaper-pos')).toBe('30% 60%');

    // Switching palette off drops the old palette vars immediately.
    applyWallpaperToDom({
      enabled: true,
      state: { imageUrl: '/api/wallpapers/file/ver_test1234', focusX: 50, focusY: 50, scrim: 'rgba(0,0,0,0.45)', vars: {} },
    });
    expect(html.style.getPropertyValue('--card')).toBe('');

    applyWallpaperToDom(null);
    expect(html.classList.contains('pn-wallpaper-on')).toBe(false);
    expect(document.getElementById('pn-wallpaper-style')).toBeNull();
    expect(html.style.getPropertyValue('--pn-wallpaper-image')).toBe('');
    expect(html.classList.contains('theme-plannotator')).toBe(true);
  });

  test('disable removes vars written by the first-paint bootstrap window payload', () => {
    window.__PLANNOTATOR_WALLPAPER__ = {
      enabled: true,
      state: { imageUrl: '/x', focusX: 50, focusY: 50, scrim: 'rgba(0,0,0,0.4)', vars: { '--muted': 'rgba(1,2,3,0.88)' } },
    };
    document.documentElement.style.setProperty('--muted', 'rgba(1,2,3,0.88)');
    document.documentElement.classList.add('pn-wallpaper-on');

    applyWallpaperToDom(null);
    expect(document.documentElement.style.getPropertyValue('--muted')).toBe('');
    expect(document.documentElement.classList.contains('pn-wallpaper-on')).toBe(false);
  });
});
