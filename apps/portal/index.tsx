import React from 'react';
import ReactDOM from 'react-dom/client';
import App from '@plannotator/editor';
import '@plannotator/editor/styles';
import { configurePlannotatorUI } from '@plannotator/ui/configure';
import { currentUiLocale, loadZhCn } from '@plannotator/ui/i18n';
import { onCaughtRenderError, RegionBoundary } from '@plannotator/ui/components/RegionBoundary';

// The share portal: no copy shimmer. The editor turns it on for plan review and
// annotate when its module loads; imports run first, so this comes after it.
// Settings then shows no Copy shimmer switch here.
//
// 按语言设置（Settings → General 的 uiLocale，存在 cookie 里）合并注入各包的
// zh-CN 界面字典：'en' 不注入，保持英文缺省。切换语言经 Settings 整页刷新
// 回到这里重新注入。（同一设置也会写进 config.json，供终端与服务器用。）
//
// 词典按需动态导入（独立 chunk）：中文字典合计百余 KB，静态导入会进入首屏
// 入口包，share portal 的 first-load budget（check-budgets.ts）就会超。
// 英文访客不下载词典；中文访客在首次渲染前加载并注入。注入仍早于任何 React
// 渲染。
async function boot(): Promise<void> {
  const uiLocale = currentUiLocale();
  const translations = uiLocale === 'zh-CN'
    ? await loadZhCn([
        () => import('@plannotator/ui/i18n/zh-CN').then((m) => m.zhCN),
        () => import('@plannotator/editor/i18n/zh-CN').then((m) => m.zhCN),
      ])
    : undefined;

  configurePlannotatorUI({
    copyShimmer: false,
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
