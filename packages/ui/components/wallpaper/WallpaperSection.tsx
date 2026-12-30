import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_WALLPAPER_CONFIG,
  type WallpaperConfig,
} from '@plannotator/core/wallpaper';
import { t } from '../../utils/i18n';
import { applyWallpaperToDom, type ActiveWallpaper } from '../../utils/wallpaper';

interface CatalogItem {
  id: string;
  name: string;
  authorDisplayName?: string;
  license?: string;
  downloadCount?: number;
  tags?: string[];
  thumbnailUrl: string;
  licenseWarning?: boolean;
  displayMeta?: { appearance?: string; colors?: { background?: string; accent?: string; panel?: string } };
}

interface CachedItem {
  id: string;
  sourceType: 'dreamskin' | 'local';
  name: string;
  author?: string;
  license?: string;
  imageUrl: string;
}

const PAGE_SIZE = 12;

function Toggle({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
}) {
  return (
    <label className="flex items-center justify-between gap-3 text-xs text-foreground cursor-pointer">
      <span>{label}</span>
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="h-3.5 w-3.5 accent-primary"
      />
    </label>
  );
}

function SliderRow({
  label,
  value,
  min,
  max,
  step,
  format,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  format?: (v: number) => string;
  onChange: (value: number) => void;
}) {
  return (
    <label className="block space-y-1">
      <div className="flex items-center justify-between text-[11px] text-muted-foreground">
        <span>{label}</span>
        <span className="font-mono">{format ? format(value) : value.toFixed(2)}</span>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-full accent-primary"
      />
    </label>
  );
}

export const WallpaperSection: React.FC = () => {
  const [config, setConfig] = useState<WallpaperConfig>(DEFAULT_WALLPAPER_CONFIG);
  const [gallery, setGallery] = useState<CatalogItem[]>([]);
  const [total, setTotal] = useState(0);
  const [galleryLoading, setGalleryLoading] = useState(false);
  const [galleryError, setGalleryError] = useState<string | null>(null);
  const [cachedItems, setCachedItems] = useState<CachedItem[]>([]);
  const [query, setQuery] = useState('');
  const [subTab, setSubTab] = useState<'gallery' | 'local'>('gallery');
  const [localPath, setLocalPath] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: 'error' | 'ok'; text: string } | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const zipInputRef = useRef<HTMLInputElement | null>(null);
  const configRef = useRef(config);
  configRef.current = config;
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const refreshActive = useCallback(async (applyPreview: boolean) => {
    const res = await fetch('/api/wallpapers/active', { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as ActiveWallpaper & { wallpaper?: WallpaperConfig };
    if (data.wallpaper) setConfig(data.wallpaper);
    if (applyPreview) applyWallpaperToDom(data.enabled && data.state ? { enabled: true, state: data.state } : null);
  }, []);

  const refreshLocal = useCallback(async () => {
    try {
      const res = await fetch('/api/wallpapers/local-list', { cache: 'no-store' });
      if (res.ok) {
        const data = (await res.json()) as { items?: CachedItem[] };
        setCachedItems(Array.isArray(data.items) ? data.items : []);
      }
    } catch {
      // Non-fatal: cached list simply stays empty.
    }
  }, []);

  const loadGalleryPage = useCallback(async (offset: number, append: boolean) => {
    setGalleryLoading(true);
    setGalleryError(null);
    try {
      const res = await fetch(`/api/wallpapers/themes?limit=${PAGE_SIZE}&offset=${offset}`, { cache: 'no-store' });
      const body = (await res.json()) as { items?: CatalogItem[]; total?: number; error?: string };
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      const items = Array.isArray(body.items) ? body.items : [];
      setGallery((prev) => (append ? [...prev, ...items.filter((it) => !prev.some((p) => p.id === it.id))] : items));
      setTotal(typeof body.total === 'number' ? body.total : offset + items.length);
    } catch (err) {
      setGalleryError(err instanceof Error ? err.message : String(err));
    } finally {
      setGalleryLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshActive(false).catch(() => undefined);
    void refreshLocal();
    void loadGalleryPage(0, false);
  }, [refreshActive, refreshLocal, loadGalleryPage]);

  const postJson = async (path: string, payload: unknown): Promise<Record<string, unknown>> => {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) throw new Error(typeof body.error === 'string' ? body.error : `HTTP ${res.status}`);
    return body;
  };

  const persist = useCallback(
    async (next: WallpaperConfig, quiet = false) => {
      try {
        await postJson('/api/config', { wallpaper: next });
        await refreshActive(true);
        if (!quiet) setNotice(null);
      } catch (err) {
        setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
        await refreshActive(false).catch(() => undefined);
      }
    },
    [refreshActive],
  );

  const updateConfig = useCallback(
    (patch: Partial<WallpaperConfig>, immediate: boolean) => {
      const next = { ...configRef.current, ...patch };
      setConfig(next);
      if (immediate) {
        if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
        void persist(next);
      } else {
        if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
        saveTimerRef.current = setTimeout(() => void persist(configRef.current, true), 250);
      }
    },
    [persist],
  );

  useEffect(() => () => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
  }, []);

  const applyDreamSkin = async (item: CatalogItem) => {
    setBusy(`apply:${item.id}`);
    setNotice(null);
    try {
      const body = await postJson('/api/wallpapers/import', { versionId: item.id });
      if (body.wallpaper) setConfig(body.wallpaper as WallpaperConfig);
      await refreshActive(true);
      await refreshLocal();
      setNotice({ kind: 'ok', text: t('Wallpaper applied.') });
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(null);
    }
  };

  const applyCached = async (sourceId: string) => {
    setBusy(`apply:${sourceId}`);
    setNotice(null);
    try {
      const body = await postJson('/api/wallpapers/apply', { sourceId });
      if (body.wallpaper) setConfig(body.wallpaper as WallpaperConfig);
      await refreshActive(true);
      setNotice({ kind: 'ok', text: t('Wallpaper applied.') });
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(null);
    }
  };

  const importLocal = async (payload: { path?: string; dataBase64?: string; fileName?: string }, key: string) => {
    setBusy(key);
    setNotice(null);
    try {
      const body = await postJson('/api/wallpapers/local', payload);
      if (body.wallpaper) setConfig(body.wallpaper as WallpaperConfig);
      await refreshActive(true);
      await refreshLocal();
      setNotice({ kind: 'ok', text: t('Wallpaper applied.') });
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(null);
    }
  };

  const onPickFile = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (file.size > 20 * 1024 * 1024) {
      setNotice({ kind: 'error', text: t('Image exceeds the 20 MB limit') });
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const base64 = result.includes(',') ? result.slice(result.indexOf(',') + 1) : result;
      void importLocal({ dataBase64: base64, fileName: file.name }, `file:${file.name}`);
    };
    reader.onerror = () => setNotice({ kind: 'error', text: t('Could not read the image file.') });
    reader.readAsDataURL(file);
  };

  const onPickZip = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (file.size > 32 * 1024 * 1024) {
      setNotice({ kind: 'error', text: t('Theme package exceeds the 32 MiB limit') });
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const base64 = result.includes(',') ? result.slice(result.indexOf(',') + 1) : result;
      void importZip({ zipBase64: base64, fileName: file.name }, `zip:${file.name}`);
    };
    reader.onerror = () => setNotice({ kind: 'error', text: t('Could not read the image file.') });
    reader.readAsDataURL(file);
  };

  const importZip = async (payload: { zipBase64: string; fileName?: string }, key: string) => {
    setBusy(key);
    setNotice(null);
    try {
      const body = await postJson('/api/wallpapers/import-zip', payload);
      if (body.wallpaper) setConfig(body.wallpaper as WallpaperConfig);
      await refreshActive(true);
      await refreshLocal();
      setNotice({ kind: 'ok', text: t('Wallpaper applied.') });
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(null);
    }
  };

  const removeCached = async (sourceId: string) => {
    setBusy(`del:${sourceId}`);
    try {
      await postJson('/api/wallpapers/delete', { sourceId });
      await refreshActive(true);
      await refreshLocal();
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(null);
    }
  };

  const cachedIds = useMemo(() => new Set(cachedItems.map((i) => i.id)), [cachedItems]);
  const filteredGallery = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return gallery;
    return gallery.filter(
      (it) =>
        it.name.toLowerCase().includes(q) ||
        (it.authorDisplayName ?? '').toLowerCase().includes(q) ||
        (it.tags ?? []).some((tag) => tag.toLowerCase().includes(q)),
    );
  }, [gallery, query]);
  const libraryItems = useMemo(() => cachedItems, [cachedItems]);

  return (
    <div className="space-y-3 border-t border-border pt-5">
      <div className="flex items-center justify-between">
        <label className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
          {t('Background wallpaper')}
        </label>
        <span className="text-[10px] text-muted-foreground/70">DreamSkin</span>
      </div>

      <Toggle
        checked={config.enabled}
        onChange={(on) => updateConfig({ enabled: on }, true)}
        label={t('Show background image')}
      />

      {config.enabled && (
        <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3">
          <Toggle
            checked={config.scope === 'all'}
            onChange={(all) => updateConfig({ scope: all ? 'all' : 'plan' }, true)}
            label={t('Also apply to code review and annotate pages')}
          />
          <Toggle
            checked={config.applyPalette}
            onChange={(on) => updateConfig({ applyPalette: on }, true)}
            label={t('Apply wallpaper colors to panels')}
          />
          <SliderRow
            label={t('Overlay opacity')}
            value={config.overlayOpacity}
            min={0}
            max={0.85}
            step={0.05}
            format={(v) => `${Math.round(v * 100)}%`}
            onChange={(v) => updateConfig({ overlayOpacity: v }, false)}
          />
          <SliderRow
            label={t('Panel opacity')}
            value={config.panelOpacity}
            min={0.65}
            max={1}
            step={0.01}
            format={(v) => `${Math.round(v * 100)}%`}
            onChange={(v) => updateConfig({ panelOpacity: v }, false)}
          />
          <div className="grid grid-cols-2 gap-3">
            <SliderRow
              label={t('Focus X')}
              value={config.focusX}
              min={0}
              max={100}
              step={1}
              format={(v) => `${Math.round(v)}%`}
              onChange={(v) => updateConfig({ focusX: v }, false)}
            />
            <SliderRow
              label={t('Focus Y')}
              value={config.focusY}
              min={0}
              max={100}
              step={1}
              format={(v) => `${Math.round(v)}%`}
              onChange={(v) => updateConfig({ focusY: v }, false)}
            />
          </div>
        </div>
      )}

      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => setSubTab('gallery')}
          className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${
            subTab === 'gallery' ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground hover:text-foreground'
          }`}
        >
          {t('DreamSkin Gallery')}
        </button>
        <button
          type="button"
          onClick={() => {
            setSubTab('local');
            void refreshLocal();
          }}
          className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${
            subTab === 'local' ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground hover:text-foreground'
          }`}
        >
          {t('My images ({count})', { count: libraryItems.length })}
        </button>
        <button
          type="button"
          onClick={() => {
            void refreshActive(true);
          }}
          className="ml-auto text-[11px] text-muted-foreground hover:text-foreground"
          title={t('Reload saved wallpaper state')}
        >
          {t('Refresh')}
        </button>
      </div>

      {notice && (
        <p className={`text-xs ${notice.kind === 'error' ? 'text-destructive' : 'text-muted-foreground'}`} role="status">
          {notice.text}
        </p>
      )}

      {subTab === 'gallery' ? (
        <div className="space-y-2.5">
          <div className="flex gap-2">
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('Filter loaded wallpapers by name, author or tag…')}
              className="flex-1 rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground placeholder:text-muted-foreground/60"
            />
            <button
              type="button"
              onClick={() => void loadGalleryPage(0, false)}
              disabled={galleryLoading}
              className="px-2.5 py-1.5 rounded-md text-xs bg-muted text-muted-foreground hover:text-foreground disabled:opacity-50"
            >
              {t('Reload')}
            </button>
          </div>

          {galleryError && (
            <p className="text-xs text-destructive">
              {galleryError}
            </p>
          )}

          <div className="grid grid-cols-3 gap-2 max-h-72 overflow-y-auto pr-1">
            {filteredGallery.map((item) => {
              const selected = config.sourceId === item.id;
              const isCached = cachedIds.has(item.id);
              return (
                <div
                  key={item.id}
                  className={`group relative flex flex-col rounded-md border overflow-hidden transition-colors ${
                    selected ? 'border-primary ring-1 ring-primary/40' : 'border-border hover:border-muted-foreground/40'
                  }`}
                >
                  <div className="relative aspect-video bg-muted overflow-hidden">
                    <img
                      src={item.thumbnailUrl}
                      alt={item.name}
                      loading="lazy"
                      className="h-full w-full object-cover"
                    />
                    {isCached && (
                      <span className="absolute top-1 left-1 rounded bg-background/85 px-1 py-0.5 text-[9px] font-medium text-foreground">
                        {t('Cached')}
                      </span>
                    )}
                  </div>
                  <div className="p-1.5 space-y-1">
                    <p className="text-[11px] font-medium text-foreground truncate" title={item.name}>
                      {item.name}
                    </p>
                    <p className="text-[10px] text-muted-foreground truncate" title={`${item.authorDisplayName ?? ''} · ${item.license ?? ''}`}>
                      {item.authorDisplayName || '—'}
                    </p>
                    {item.license && (
                      <p
                        className={`text-[9px] truncate ${item.licenseWarning ? 'text-warning' : 'text-muted-foreground/60'}`}
                        title={item.licenseWarning ? t('Check the licence terms; personal use only for non-open licences.') : item.license}
                      >
                        {item.license}
                        {item.licenseWarning ? ` · ${t('Personal use')}` : ''}
                      </p>
                    )}
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => void applyDreamSkin(item)}
                      className={`w-full rounded px-2 py-1 text-[11px] font-medium transition-colors disabled:opacity-50 ${
                        selected
                          ? 'bg-primary/15 text-primary'
                          : 'bg-muted text-foreground hover:bg-primary hover:text-primary-foreground'
                      }`}
                    >
                      {busy === `apply:${item.id}` ? t('Downloading…') : selected ? t('Reapply') : t('Apply')}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          {!galleryLoading && !galleryError && filteredGallery.length === 0 && (
            <p className="text-xs text-muted-foreground">{t('No wallpapers to show yet.')}</p>
          )}

          {!query.trim() && gallery.length < total && (
            <div className="flex justify-center pt-1">
              <button
                type="button"
                disabled={galleryLoading}
                onClick={() => void loadGalleryPage(gallery.length, true)}
                className="px-3 py-1 rounded-md text-xs bg-muted text-foreground hover:bg-muted/70 disabled:opacity-50"
              >
                {galleryLoading ? t('Loading…') : t('Load more ({loaded} / {total})', { loaded: gallery.length, total })}
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => fileInputRef.current?.click()}
              className="px-2.5 py-1.5 rounded-md text-xs font-medium bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
            >
              {busy?.startsWith('file:') ? t('Importing…') : t('Upload image (PNG, JPEG, WebP)')}
            </button>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => zipInputRef.current?.click()}
              className="px-2.5 py-1.5 rounded-md text-xs font-medium bg-muted text-foreground hover:bg-primary hover:text-primary-foreground disabled:opacity-50"
            >
              {busy?.startsWith('zip:') ? t('Importing…') : t('Import DreamSkin ZIP')}
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              className="hidden"
              onChange={onPickFile}
            />
            <input
              ref={zipInputRef}
              type="file"
              accept=".zip,application/zip"
              className="hidden"
              onChange={onPickZip}
            />
          </div>
          <div className="flex gap-2">
            <input
              type="text"
              value={localPath}
              onChange={(e) => setLocalPath(e.target.value)}
              placeholder={t('Or enter an absolute image path on this computer…')}
              className="flex-1 rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground placeholder:text-muted-foreground/60"
            />
            <button
              type="button"
              disabled={busy !== null || !localPath.trim()}
              onClick={() => void importLocal({ path: localPath.trim() }, 'path')}
              className="px-2.5 py-1.5 rounded-md text-xs bg-muted text-foreground hover:bg-muted/70 disabled:opacity-50"
            >
              {busy === 'path' ? t('Importing…') : t('Use path')}
            </button>
          </div>

          {libraryItems.length > 0 && (
            <div className="grid grid-cols-3 gap-2 max-h-56 overflow-y-auto pr-1">
              {libraryItems.map((item) => {
                const selected = config.sourceId === item.id;
                return (
                  <div
                    key={item.id}
                    className={`rounded-md border overflow-hidden ${selected ? 'border-primary ring-1 ring-primary/40' : 'border-border'}`}
                  >
                    <div className="aspect-video bg-muted">
                      <img src={item.imageUrl} alt={item.name} loading="lazy" className="h-full w-full object-cover" />
                    </div>
                    <div className="p-1.5 space-y-1">
                      <p className="text-[11px] text-foreground truncate" title={item.name}>
                        {item.name}
                      </p>
                      <div className="flex gap-1">
                        <button
                          type="button"
                          disabled={busy !== null}
                          onClick={() => void applyCached(item.id)}
                          className="flex-1 rounded px-1.5 py-1 text-[11px] font-medium bg-muted text-foreground hover:bg-primary hover:text-primary-foreground disabled:opacity-50"
                        >
                          {selected ? t('Reapply') : t('Apply')}
                        </button>
                        <button
                          type="button"
                          disabled={busy !== null}
                          onClick={() => void removeCached(item.id)}
                          title={t('Remove from cache')}
                          className="rounded px-1.5 py-1 text-[11px] text-muted-foreground hover:text-destructive hover:bg-destructive/10 disabled:opacity-50"
                        >
                          {t('Remove')}
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
