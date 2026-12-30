/**
 * @plannotator/ui 内置界面语言注册表。
 *
 * 这里只放语言代码与读取逻辑，**不静态导入任何词典**：zh-CN 词典体积很大，
 * 若从这里静态导出，任何导入 t() 或语言设置的模块都会把整份词典拉进首屏
 * 入口包（share portal 的 first-load budget 会超）。各应用入口按语言按需
 * 动态导入 `@plannotator/ui/i18n/zh-CN` 等词典，再经
 * configurePlannotatorUI({ translations }) 注入。
 *
 * 只有 ui 自己的词典在 ui 包里；editor / review-editor / inbox 的词典由各包
 * 的 i18n/zh-CN.ts 提供、由各应用入口合并（ui 不能反向依赖它们）。语言选择
 * 本身是设置 uiLocale（config/settings.ts），双写两处：cookie 供首帧渲染
 * （入口在 configurePlannotatorUI 之前直接读它，所以切换后整页刷新即生效），
 * config.json 供**没有 cookie 的终端与服务器**（更新、卸载、引导）说同一种语言。
 */
import { storage } from '../utils/storage';

/** uiLocale 设置的合法取值：'en' 为英文缺省。 */
export const UI_LOCALES = ['en', 'zh-CN'] as const;
export type UiLocale = (typeof UI_LOCALES)[number];

/** 非英文语言（Settings 的语言下拉用，顺序即 UI_LOCALES 顺序）。 */
export const UI_TRANSLATED_LOCALES: readonly Exclude<UiLocale, 'en'>[] = UI_LOCALES.filter(
  (locale): locale is Exclude<UiLocale, 'en'> => locale !== 'en',
);

/** uiLocale 的 cookie / storage 键（config/settings.ts 读写同一个键）。 */
export const UI_LOCALE_STORAGE_KEY = 'plannotator-locale';

/** 把任意存储值解析成合法 UiLocale（非法值回退英文）。 */
export function resolveUiLocale(raw: unknown): UiLocale {
  return raw === 'zh-CN' ? 'zh-CN' : 'en';
}

/** 读取当前浏览器选择的语言（不触发 configStore 的惰性初始化）。 */
export function currentUiLocale(): UiLocale {
  return resolveUiLocale(storage.getItem(UI_LOCALE_STORAGE_KEY));
}

/**
 * 按需加载并合并 zh-CN 词典，供各应用入口在 uiLocale === 'zh-CN' 时调用：
 *
 *   const translations = uiLocale === 'zh-CN'
 *     ? await loadZhCn([
 *         () => import('@plannotator/ui/i18n/zh-CN').then((m) => m.zhCN),
 *         () => import('@plannotator/editor/i18n/zh-CN').then((m) => m.zhCN),
 *       ])
 *     : undefined;
 *
 * 词典作为独立 chunk 只在中文界面下载，英文首屏不承担这部分字节。任一词典块
 * 加载失败时退回英文（返回 undefined），页面照常渲染。
 */
export async function loadZhCn(
  loaders: ReadonlyArray<() => Promise<Record<string, string>>>,
): Promise<Record<string, string> | undefined> {
  try {
    const parts = await Promise.all(loaders.map((load) => load()));
    return Object.assign({}, ...parts) as Record<string, string>;
  } catch (error) {
    console.error('[plannotator] failed to load the zh-CN dictionary, falling back to English', error);
    return undefined;
  }
}
