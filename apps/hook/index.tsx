import React from 'react';
import ReactDOM from 'react-dom/client';
import App from '@plannotator/editor';
import '@plannotator/editor/styles';
import { onCaughtRenderError, RegionBoundary } from '@plannotator/ui/components/RegionBoundary';
import { configurePlannotatorUI } from '@plannotator/ui/configure';
import { currentUiLocale, loadZhCn } from '@plannotator/ui/i18n';

// The page the plan review and annotate servers serve (Bun and Pi): they have
// /api/usage-count, so the toolbar's anonymous usage counts go there. The share
// portal renders the same App and leaves this off.
// 按语言设置（Settings → General 的 uiLocale，存在 cookie 里）合并注入 zh-CN
// 界面字典：'en' 不注入，保持英文缺省；切换语言经 Settings 整页刷新生效。
// 词典按需动态导入（独立 chunk）：英文首屏不下载中文字典，页面入口包也不被
// 词典撑大（entry-assets 的首屏字节预算）。注入仍早于任何 React 渲染。
// （同一设置也会写进 config.json，供终端与服务器用。）
async function boot(): Promise<void> {
  const uiLocale = currentUiLocale();
  const translations = uiLocale === 'zh-CN'
    ? await loadZhCn([
        () => import('@plannotator/ui/i18n/zh-CN').then((m) => m.zhCN),
        () => import('@plannotator/editor/i18n/zh-CN').then((m) => m.zhCN),
      ])
    : undefined;
  configurePlannotatorUI({
    usageCount: true,
    languageSetting: true,
    ...(translations ? { translations } : {}),
  });

  const rootElement = document.getElementById('root');
  if (!rootElement) {
    throw new Error("Could not find root element to mount to");
  }

  const root = ReactDOM.createRoot(rootElement, { onCaughtError: onCaughtRenderError });
  root.render(
    <React.StrictMode>
      {/* The last resort: a draw that throws past every region's own boundary never leaves the page blank. */}
      <RegionBoundary name="Plan review" page>
        <App />
      </RegionBoundary>
    </React.StrictMode>
  );
}

void boot();
