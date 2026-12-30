# WorkBuddy 与国产 AI 工具接入及 DreamSkin 背景替换实现方案

> 状态：**已确认（4 项全部按推荐方案执行）并完成代码实现、测试与构建**
> 适用仓库：`plannotator-zh-cn`（当前版本 `0.29.38`）
> 编写依据：本仓库源码、本机安装的 WorkBuddy AI `5.13.4`（`~/.workbuddy-ai`）/ WorkBuddy（`~/.workbuddy`）/ CodeBuddy / Qoder / Qoder CN / Trae 实际配置与静态运行时代码、DreamSkin 线上公开 API 与主题包实测、Qoder / Trae 官方 Hooks 文档。

---

## 0. 阅读指引与实施状态（先看这里）

本方案已按用户确认的推荐项完成实现：
- 首批宿主：WorkBuddy（`~/.workbuddy` + `~/.workbuddy-ai`）、CodeBuddy（`~/.codebuddy`）、Qoder（`~/.qoder` + `~/.qoder-cn`）、Trae（IDE `~/.trae-cn`/`~/.trae` + CLI `~/.trae/cli`）；主拦截走 `PreToolUse` `permissionDecision`（桌面 `PermissionRequest` 在 WorkBuddy 只走 SDK 回调、命令 hook 不可靠）。
- 安装/卸载：`plannotator install-hooks` / `plannotator uninstall-hooks`（支持 `--origin`、`--all`、`--target`、`--config-dir`、`--binary`），同时安装带 `<!-- plannotator-managed -->` 标记的主动审阅技能 `plannotator-plan-review`。
- DreamSkin 壁纸：`Settings → Theme` 新增“背景壁纸”面板（画廊分页浏览/搜索过滤、许可证标注、本地图片上传/绝对路径导入、遮罩/面板透明度与焦点滑块、配色开关与“扩展到代码评审/批注页”开关）；也可通过 `plannotator wallpaper list|search|apply|local|off|remove` 命令操作。
- 壁纸默认仅作用于计划评审页，首屏无闪注入，关闭后完整恢复原有主题变量；`theme.css` 从不读取、写入或注入。
- 支持导入本地下载好的 DreamSkin `.zip` 主题包（设置 → 主题 → 我的图片 →「导入 DreamSkin ZIP」，或 CLI `plannotator wallpaper zip <包路径>`，接口 `POST /api/wallpapers/import-zip`），离线校验 SHA-256/路径安全后按内容哈希缓存并应用 DreamSkin 配色（`art.focusX/Y` 的 0..1 小数已换算为 0..100% 焦点）。

---

## 0. 原始方案记录（保留备查）

1. **DreamSkin 背景替换的目标是什么？**
   - **方案 A（推荐，本方案默认按此展开）**：把 DreamSkin Gallery 的背景图、配色与构图参数应用到 **Plannotator 自己的评审/批注界面**（即在 Plannotator 里浏览图库、一键换背景）。
   - **方案 B（可选附加）**：把 DreamSkin 背景应用到 **Codex 桌面客户端**（调用 DreamSkin 官方换肤协议 `dreamskin://apply` 或导出官方主题包，**不做**自行 CDP 注入）。
   - **方案 C**：修改 `https://dreamskin.cc/gallery` 网页自身的背景图。这属于浏览器扩展 / 油猴脚本范畴，与 Plannotator 无关，**不建议纳入本项目**。
2. **首批国产工具支持范围**：
   - 推荐首批（P0+P1）：**WorkBuddy（国内版 `~/.workbuddy` + AI 国际版 `~/.workbuddy-ai`）、CodeBuddy（CLI/IDE）、Qoder（`~/.qoder` + `~/.qoder-cn`）、Trae（IDE `~/.trae-cn` 与 CLI `traecli` 分开支持）**。
   - 第二批（P2，机制预留、条件成熟后开启）：Kimi Code、iFlow CLI。
   - 封闭 IDE 兜底（如通义灵码）：走“技能 / 斜杠命令 + 本地批注页 / MCP”主动调用路径，不承诺拦截原生审批。
3. **WorkBuddy 的接入载体**：
   - 推荐 **“安装器安全写入用户级 `settings.json` 的 `hooks`（绝对路径二进制）” + “技能/斜杠命令兜底”**，不手改 WorkBuddy 内部插件缓存数据库。
   - 是否还需要额外生成一个可在 WorkBuddy 插件页可见的本地插件包（Skills + 可选 MCP，无 hooks）？见 4.5 节。
4. **壁纸生效范围**：建议默认只作用于**计划评审页**（可勾选扩展到代码评审 / 文档批注页），且提供一键开关与原主题回退。

---

## 1. 需求拆解与总体策略

原始诉求包含三部分：

| 需求 | 核心难点 | 总体策略 |
| --- | --- | --- |
| 接入 WorkBuddy | 当前完全不在 `Origin` 白名单；`ExitPlanMode` 参数里没有 `plan`；桌面审批存在多条代码路径；双配置目录（国内版/AI 版）；Windows GUI 环境 PATH 不可靠 | 先做一次极小的**实机审批链路 Spike（第 0 阶段）**确认 WorkBuddy 桌面端 `ExitPlanMode` 走的审批分支；用“计划正文多源解析 + PreToolUse/PermissionRequest 双事件适配 + 幂等安装器”接入 |
| 支持其他国产 AI 工具 | 各家配置格式、hook 事件、超时单位、计划工具名、审批信任策略差异大 | 抽象**统一宿主适配器（Host Adapter）**，把差异收敛为声明式描述符 + 少量宿主策略函数，避免在 `index.ts` 里堆 `if/else` |
| DreamSkin 背景替换 | 语义有歧义；API 无 CORS 头（浏览器不能直接 fetch）；ZIP 含第三方 CSS 与大图；许可不可随包分发；现有 `ThemeFile` 禁止 `url()` | 本地服务端代理 + 磁盘缓存 + 严格 ZIP 校验 + **只取背景图与配色、绝不注入第三方 CSS** + 独立壁纸配置/首屏注入层（不污染 `ThemeFile`） |

---

## 2. 现状诊断：为什么现在接不上 WorkBuddy

通过代码与本机 WorkBuddy AI `5.13.4` 运行时（`codebuddy-lite-wb.mjs`、`@genie/agent-harness` 的 `3317.cjs`）交叉验证，当前失败不是单一原因，而是 **6 个连续断点**：

### 2.1 `Origin` 白名单与 `--origin` 参数解析缺陷
- `packages/core/agents.ts` 的 `AGENT_CONFIG` 目前只有 15 个 key（`claude-code`、`amp`、`droid`、`kiro-cli`、`opencode`、`copilot-cli`、`pi`、`codex`、`gemini-cli`、`oh-my-pi`、`mistral-vibe`、`qwen-code`、`dsh`、`zcode`、`antigravity`），没有 `workbuddy` / `codebuddy` / `qoder` / `trae`。
- `apps/hook/server/detect-origin.ts` 的 `detectOrigin()` 无法识别 WorkBuddy 环境变量，会回退成 `claude-code`，导致按 Claude 语义输出和解析。
- **`takeOriginFlag()` 的具体 bug**：当传入未知值 `--origin workbuddy` 时，它只删除 `--origin` 标志本身、保留后面的 `workbuddy` token。随后 CLI 把 `workbuddy` 当成位置参数（子命令）解析，直接报“未知命令”。修复时必须：遇到 `--origin` 无论值是否在白名单内都连同下一个 token 一起消费（同时把合法值写入 originFlag）。

### 2.2 `ExitPlanMode` 工具入参里没有计划正文（核心断点）
Claude Code 的 `ExitPlanMode` 通常带 `tool_input.plan`，而 WorkBuddy 的静态代码明确显示：
- `ExitPlanMode` 的 zod schema 为 `z.object({ allowedPrompts: ... .optional() })`，**没有 `plan` 字段**；`needsApproval = true`；`isConcurrencySafe() = false`。
- 现有 `apps/hook/server/claude-plan.ts` 的 `resolveClaudePlan(toolInput)` 只读 `toolInput.plan` 或 `toolInput.planFilePath`，因此在 WorkBuddy 下会拿到空计划。
- 更不能照搬 Claude 的 `updatedInput: { ...event.tool_input, plan: planContent }` 回写方式——向 WorkBuddy 的 `ExitPlanMode` 注入 schema 外的 `plan` 字段有被 zod 严格校验拒绝的风险。

### 2.3 计划正文的实际存放位置
WorkBuddy 使用 `PlanStorageService` 将计划写入文件：
- 文件路径：`<WorkBuddy 配置主目录>/plans/<随机名称>.md`（例如 `C:\Users\<用户>\.workbuddy-ai\plans\xxx.md`）。
- 会话元数据：`session.meta.planFilePath` 保存该路径；桌面 UI 卡片通过 meta 键 `codebuddy.ai/planFilePath`、`codebuddy.ai/plan`、`codebuddy.ai/planContent` 获取内容。
- Hook payload 中的实际结构（`executePermissionRequestHooks` 组装）：
  - 包含 `session_id`、`session`（含 `meta` 的对象）、`transcript_path`、`cwd`、`hook_event_name: "PermissionRequest"`、`tool_name`、`tool_input`、`permission_suggestions`。
  - 结果读取 `hookSpecificOutput.decision`（`allow` / `deny`）。

### 2.4 桌面端审批链路存在两条分支（必须 Spike 实测）
在 WorkBuddy 运行时代码中发现两条不同的审批调用路径：
1. **`toolPermissionService` 的 `case "ask"` 分支**：调用 `dispatchPermissionRequestHook`（即 `executePermissionRequestHooks`），**真正消费命令型 hook 返回的 `allow`/`deny`**。`allow` 会写入 `cachePreToolUseResult` 并跳过原生确认；`deny` 会把 `message` 作为拒绝原因返回。
2. **主机/SDK 审批路径**（`requestHostPermission` / `requestSessionAskUserQuestion` 中调用的 `triggerPermissionRequestHook`）：只遍历 `sdkHooksManager` 的**回调型 hooks（`hookCallbackIds`）并忽略返回值**，且 `transcript_path: ""`。如果桌面端 `ExitPlanMode` 走这条路径，纯命令型 `PermissionRequest` hook 的 allow/deny 结果可能不被采纳。

> 结论：不能靠猜。**实施第 0 阶段先用一个记录 payload 的本地调试 hook 在本机 WorkBuddy AI 里触发一次 Plan 审批**，确认 `ExitPlanMode` 走哪条路径、命令 hook 返回 allow/deny 是否生效；若不生效或行为不符，立即启用预设计的兜底链路（见 4.3.4）。这是整个接入能否“无感审批”的关键验证点。

### 2.5 Hook 配置加载与 `timeout` 单位
- 已在 WorkBuddy bundle 中确认：`getHooks(event)` 首先执行 `await this.settingsManager.get("hooks")`，然后合并插件 hooks（`loadHooksFromPlugins`）和 `scopedHookRegistry`。
- 说明**直接写入用户级 `settings.json` 的 `hooks` 字段会被加载**，不需要手改 `known_marketplaces.json` 或 `installed_plugins.json`。
- 命令 hook 的 `timeout` 字段单位是**秒**（内部 `1e3 * timeout` 转毫秒），支持 `type: "command"`、`shell` 等字段。默认超时给 30 秒之类的值远远不够 Plan 评审（用户看计划可能要几分钟），Plannotator 现有 Claude hook 超时为 `345600`（4 天，单位秒），WorkBuddy / Qoder 写入时应沿用**秒**级长超时（切勿像 Qwen 的毫秒配置那样写错单位）。

### 2.6 双配置目录与 Windows GUI 环境
- WorkBuddy 代码中配置目录解析优先级为：`WORKBUDDY_CONFIG_DIR || CODEBUDDY_CONFIG_DIR || ~/.workbuddy`。
- 本机同时存在国内版 `~/.workbuddy` 与国际版 WorkBuddy AI `~/.workbuddy-ai`（当前会话宿主就是 WorkBuddy AI）。只写 `~/.workbuddy` 会导致在 WorkBuddy AI 里完全没反应。
- Windows 桌面 GUI 进程启动子进程时 PATH 不一定包含用户 npm/bun 全局目录；命令 hook 的 `command` 必须写入 **Plannotator 可执行文件的绝对路径**（路径含空格时正确加双引号）并显式带 `--origin workbuddy`。
- WorkBuddy 的插件 `modules`（Mod 引擎）要求引用**编译后的 `.mjs` / `.js`**，不能直接照搬 Claude 插件的 `./mod/register.ts`。

---

## 3. 国产 AI 工具接入能力调研矩阵

以下信息来自官方文档、本机配置文件（如 Orca 已写入的 hooks）与公开仓库验证；**未证实项明确标注“待实机探测”，不在方案里编造工具名或字段**。

| 宿主 | 配置目录 / Hook 文件 | 审批相关事件与格式 | 超时单位 | 计划工具 / 拦截可行性 | 特殊限制与备注 | 优先级 |
| --- | --- | --- | --- | --- | --- | --- |
| **WorkBuddy（国内版）** | `~/.workbuddy/settings.json`（也受 `WORKBUDDY_CONFIG_DIR` / `CODEBUDDY_CONFIG_DIR` 影响） | 支持 `PreToolUse`（`hookSpecificOutput.permissionDecision`）与 `PermissionRequest`（`hookSpecificOutput.decision.behavior`）；支持 command/prompt/agent/http/mcp_tool | **秒** | 工具名 `ExitPlanMode`（已确认）；正文在 `<home>/plans/*.md` 与 `session.meta.planFilePath` | 桌面审批两条代码路径需 Spike 验证命令 hook 是否生效；Mod 模块须编译为 JS/MJS | **P0** |
| **WorkBuddy AI（国际版）** | `~/.workbuddy-ai/settings.json` | 同上（本机运行版本 5.13.4 已静态确认） | **秒** | 同上 | 默认 `WORKBUDDY_CONFIG_DIR` 未设时指向 `~/.workbuddy`，因此**安装器必须显式处理 `~/.workbuddy-ai`**（探测目录存在则同时写入，或用对应环境变量启动时隔离） | **P0** |
| **CodeBuddy CLI / IDE** | `~/.codebuddy/settings.json`（本机已有标准 hooks 配置，含 `PermissionRequest`、`shell: "powershell"`） | 与 WorkBuddy 同源（CodeBuddy 系），兼容 Claude hooks 格式 | **秒** | `ExitPlanMode`（计划文件目录需在 Spike 中确认是否为 `~/.codebuddy/plans`） | 本机 `codebuddy` CLI 会访问凭据/注册表，**开发与测试阶段绝不运行真实 CLI**，仅写配置并用模拟 payload 验证 | **P1** |
| **Qoder / Qoder CN** | `~/.qoder/settings.json`、`~/.qoder-cn/settings.json`（本机两个文件已有 `hooks`，`shell: "powershell"`） | `PermissionRequest`：`hookSpecificOutput.{hookEventName:"PermissionRequest", decision:{behavior:"allow"\|"deny"}}`；`PreToolUse`：`permissionDecision: "allow"\|"deny"\|"ask"` + `permissionDecisionReason` | **秒**（默认 600） | Plan 退出工具名**文档未确认**（静态未搜到 `ExitPlanMode`），需首次探测确认是否为 `ExitPlanMode` / `exit_plan_mode` / 内置 Plan 审批 | 官方文档明确：**管理员策略要求用户亲自确认时，CLI 跳过 PermissionRequest hook**；hook `command` 支持 `args` 数组（推荐用 `command` + `args` 避免 Windows shell 转义） | **P1** |
| **Trae IDE** | 用户级 `~/.trae-cn/hooks.json`、项目级 `<项目>/.trae/hooks.json`（也读 `~/.claude/settings.json` 与 `.claude/settings.json`） | 事件仅 `SessionStart`、`UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`Stop`、`Notification`（**无 `PermissionRequest`**）。`PreToolUse` 输出 `hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow"\|"deny"\|"ask", permissionDecisionReason, updatedInput }`（已从官方参考页核实）；退出码 2 等价 deny，stderr 作为原因给模型；优先级 `deny > ask > allow` | **秒**（默认 30） | 官方 `Notification` 包含“Plan 或 Spec 工作流中的文档审阅流程”，但它是**异步通知**非阻塞审批；`PreToolUse` 是否拦截内置 Plan 提交工具待实机确认 | **关键 UX 限制**：官方说明即使 hook 返回 `allow`，若工具运行模式为“手动确认”，仍需用户确认。内置 Plan/Spec 审批可能无法被同步 hook 接管，需“主动审阅计划文档”兜底 | **P1（能力分级）** |
| **Trae CLI (`traecli`)** | `~/.trae/cli/hooks.json`、`<项目>/.trae/cli/hooks.json` 或 `traecli.toml` 的 `[hooks]` | 支持 `PreToolUse` 和 `PermissionRequest`；Shell 规范工具名 `Bash`，补丁 `apply_patch` | 秒（配置文件约定） | 计划模式工具名待实机确认 | **信任门槛**：首次出现的用户/项目 hook **不会直接执行**，必须由用户在 TUI 里运行 `/hooks` 审查并信任；修改关键配置后需重新信任。安装器完成后必须明确提示用户去 `/hooks` 信任 | **P1** |
| **Kimi Code / 旧 kimi-cli** | 旧版无 hooks（支持 MCP）；本机 Orca 存在 `kimi-hook.cmd` 暗示新版可能有 hooks，但本机未安装 `~/.kimi` | 待核实最新官方文档 | 待核实 | 待核实 | 官方正从 `kimi-cli` 迁移到 `kimi-code` | **P2（预留）** |
| **iFlow CLI** | `~/.iflow/`（本机未安装） | 官方 README 标注支持 Hook ✅ 与 Plan mode ✅（Gemini CLI 系 fork），精确字段待核实 | 待核实 | Plan mode 已支持 | 可复用 Gemini CLI 的适配逻辑，接入成本低，但需先核对新版 hook 字段 | **P2（预留）** |
| **通义灵码** | 本机 `~/.lingma` 仅有 `skills`、`vscode`，无本地 hook 证据 | 无公开本地阻塞 hook 证据 | — | 不可拦截原生审批 | 走 **Skills + Plannotator CLI 批注/计划审阅页** 的主动调用方案 | **P2（技能兜底）** |

另外，仓库**已经内置**的国产/本土运行时可直接复用其模式：
- **Qwen Code**（`apps/qwen-code`）：`PermissionRequest` on `exit_plan_mode`；allow 后仍需在 Qwen 终端二次确认，因此审批反馈策略与文案已做过专门处理。
- **ZCode**（`apps/hook/server/zcode-install.ts`）：`~/.zcode/cli/config.json` 中 `hooks.events` + `type: "process"` + `timeoutMs`；其 `mergeConfig`（幂等、保留用户字段、拒绝覆盖损坏 JSON、只管理自己的条目、绝对路径二进制写入）是本次通用安装器的最佳参考实现。
- **DeepSeek Harness**（`apps/dsh-plugin`）：已接入。

---

## 4. 统一接入架构与 WorkBuddy 详细方案

### 4.1 总体设计：Host Adapter（宿主适配器）

现状中 Claude、Qwen、ZCode、Gemini 的分支散落在 `apps/hook/server/index.ts`、`claude-plan.ts`、`qwen-plan.ts`、`zcode-plan.ts` 中。本次不推翻重写（遵守 AGENTS.md“不重建可用代码”的精神），而是：

1. 新建 `apps/hook/server/hosts/` 目录，定义 `HostAdapter` 接口与各宿主描述符；Claude 保持默认分支不动，新接入的国产宿主统一走适配器表驱动。
2. 把“**计划正文解析**”“**hook 输出编码**”“**配置合并/卸载**”拆成可独立单测的纯函数。

建议接口（示意）：

```ts
export type PlanHookEvent = "PreToolUse" | "PermissionRequest";

export interface HostHookPayload {
  raw: Record<string, unknown>;
  sessionId?: string;
  cwd?: string;
  transcriptPath?: string;
  toolName?: string;
  toolInput: Record<string, unknown>;
  meta: Record<string, unknown>; // 从 session.meta 或顶层 meta 提取
}

export interface HostAdapter {
  readonly origin: string;                 // 例如 "workbuddy"
  readonly agentConfigKey: string;         // AGENT_CONFIG 的 key
  readonly toolNames: readonly string[];   // 例如 ["ExitPlanMode"] 或探测到的别名
  readonly events: readonly PlanHookEvent[]; // 例如 ["PreToolUse", "PermissionRequest"] 或仅其一
  readonly timeoutSeconds: number;         // 例如 345600（4 天）
  detectEnv(env: NodeJS.ProcessEnv): boolean;
  configHomes(env: NodeJS.ProcessEnv, osHome: string): string[]; // 支持 WorkBuddy 双目录
  resolvePlan(p: HostHookPayload): Promise<ResolvedPlan | null>; // 多源计划正文解析
  encodeAllow(p: HostHookPayload, ctx: { feedback?: string }): HookOutput;
  encodeDeny(p: HostHookPayload, feedback: string): HookOutput;
  buildCommand(binaryPath: string, extraArgs?: string[]): string; // 绝对路径 + 引号 + --origin
}
```

### 4.2 Origin、`AGENT_CONFIG`、参数解析与 Prompt 运行时扩展

1. **`packages/core/agents.ts`**
   - 在 `AGENT_CONFIG` 新增 key（命名与现有 kebab-case 一致）：
     - `workbuddy`（展示名 `WorkBuddy`，badge 中文/英文按现有 badge 规范）
     - `codebuddy`（展示名 `CodeBuddy`）
     - `qoder`（展示名 `Qoder`）
     - `trae`（展示名 `Trae`）
   - `workbuddy-ai` 是否单独作为 Origin？
     - **建议不单独设 Origin**：WorkBuddy 国内版与 AI 版协议相同，统一用 `origin = workbuddy`；区分配置目录由安装器与 `configHomes()` 处理（`~/.workbuddy` 与 `~/.workbuddy-ai` 都写入 `--origin workbuddy`）。
     - 同理 CodeBuddy CLI/IDE 用 `codebuddy`；Qoder 国内版与国际版共用 `qoder`（`~/.qoder` 与 `~/.qoder-cn` 都写）；Trae 若 IDE 与 CLI 的计划解析/输出协议一致则共用 `trae`，若 `hooks.json` 与 CLI `PermissionRequest` 输出差异大则内部按事件分支处理（不额外污染 Origin 数量，因为 Trae 的 badge 展示都是 Trae）。
2. **`apps/hook/server/detect-origin.ts`**
   - 修复 `takeOriginFlag`：只要扫描到 `--origin`（或 `--origin=xxx`），就把值 token 一并移除，合法值放入 `originFlag`，非法值忽略并记录 debug（不落入位置参数）。
   - `detectOrigin` 增加环境变量线索（仅作辅助，优先级低于显式 `--origin`）：
     - `WORKBUDDY_CONFIG_DIR` / `CODEBUDDY_PLUGIN_ROOT`（注意 `CODEBUDDY_*` 也可能出现在 CodeBuddy CLI，需结合 `WORKBUDDY_*` 专属变量区分，避免把 CodeBuddy 误判成 WorkBuddy；不确定时保持 `claude-code` 默认，靠显式 `--origin` 兜底）。
     - Qoder / Trae 的环境标记（如 `QODER_PLUGIN_ROOT`、`TRAE_*`）同理只作辅助。
3. **`packages/shared/prompts.ts` 与 `packages/core/config-types.ts`**
   - 扩展 `PromptRuntime` 联合类型与 `PLAN_TOOL_NAMES`，使反馈提示词里出现的“请重新调用 ExitPlanMode”等工具名与目标宿主一致（例如 Qwen 用小写 `exit_plan_mode`，WorkBuddy 用 `ExitPlanMode`）。
   - 检查反馈文案中关于权限模式（`PermissionMode`）的说明：WorkBuddy 计划模式批准后不保证支持 Claude 的 `acceptEdits` 等权限模式参数，不得把 Claude 专属的 `permissionMode` 字段塞进 `updatedInput` 或 `decision` 里（见下条）。

### 4.3 WorkBuddy 接入细节

#### 4.3.1 计划正文多源解析器 `resolveWorkBuddyPlan(payload)`
按以下顺序解析，命中即止，全程做路径与大小安全检查（拒绝非 `.md`、拒绝超限文件、限制在配置目录 `plans/` 或会话工作区内，防止 hook 被恶意 payload 诱导读取任意敏感文件）：

1. `tool_input.plan`（非空字符串时直接使用，兼容未来版本或兼容层注入）。
2. `tool_input.planFilePath`（绝对路径、`.md`、存在且可读）。
3. `session.meta.planFilePath`（WorkBuddy 主路径，`PlanStorageService` 写入的 `<home>/plans/*.md`）。
4. `session.meta["codebuddy.ai/planContent"]` 或 `session.meta["codebuddy.ai/plan"]`（ACP meta 直传正文时直接采用）。
5. `session.meta["codebuddy.ai/planFilePath"]`（meta 中的路径变体）。
6. 会话日志 `transcript_path` 尾部提取最近一条助手计划消息（仅作兜底，限制读取最后 N KB，不全量读大文件）。
7. **最新计划文件兜底（谨慎）**：当 `meta.planFilePath` 缺失且 `<配置主目录>/plans/` 存在时，查找最近 10 分钟内修改的 `.md` 文件，且要求 `mtime >= hook 触发时间 - 10min`；多于一个候选时取最新并记录来源标记 `planSource: "recent-plans-dir"`。解析结果中始终记录 `source` 便于排查“审错计划”的问题。

#### 4.3.2 输出编码：绝不污染 `updatedInput`
- 工作目录与工具参数保持原样。对于 WorkBuddy `ExitPlanMode`：
  - **`allow`（批准）**：
    - `PermissionRequest` 事件输出：
      ```json
      { "hookSpecificOutput": { "hookEventName": "PermissionRequest", "decision": { "behavior": "allow" } } }
      ```
    - `PreToolUse` 事件输出：
      ```json
      { "hookSpecificOutput": { "hookEventName": "PreToolUse", "permissionDecision": "allow" } }
      ```
    - **不写 `updatedInput`**（避免把 `plan`、Claude 的 `permissionMode` 等字段注入只接受 `allowedPrompts` 的 zod schema）。若用户在 Plannotator 里点了“批准并附言”（一般 Qwen/部分模式不支持附带意见，默认遵循现有 Qwen 的克制策略：仅在目标宿主明确支持 feedback 时附带，否则忽略或写回计划文件）。
  - **`deny`（要求修改，携带 Plannotator 批注反馈）**：
    - 反馈文本格式复用现有 Plannotator 格式化器（把标注转成 markdown 反馈）。
    - `PermissionRequest`：`hookSpecificOutput.decision = { behavior: "deny", message: feedback }`（具体 message 字段名在 Spike 中核对 `dispatchPermissionRequestHook` 读取的是 `message` 还是 `reason`，两者静态确认后写准）。
    - `PreToolUse`：`hookSpecificOutput = { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: feedback }`。
    - 若进程非零退出更稳妥（如某些路径对非零退出才读 stderr），在 Spike 中一并验证，优先用标准 JSON stdout。

#### 4.3.3 第 0 阶段 Spike（改正式代码前用临时脚本做，需你确认后再执行）
在本机沙箱化的临时配置目录或受控测试中，不碰用户真实配置：
1. 用一个临时 Node 脚本作为命令 hook 写入**测试用**配置（或直接挂到独立测试 profile），打印收到的完整 stdin JSON（脱敏 token/密钥）和 `settings.json` 加载来源。
2. 在 WorkBuddy AI 中进入 Plan 模式写一段测试计划并提交审批，观察：
   - 触发的是 `PreToolUse`、`PermissionRequest` 还是两者都触发（若两者都触发，要避免重复弹窗——用 `<dataDir>/workbuddy-inflight/<sessionId>.lock` 做同一次调用的去重与结果复用）。
   - payload 中 `session.meta.planFilePath` 是否存在。
   - 返回 `allow` 后是否跳过原生确认卡片直接继续执行；返回 `deny` 后反馈是否回到模型上下文、模型是否继续留在 Plan 模式修改计划。
3. Spike 结果决定默认挂载事件：
   - 情况 ①：`PermissionRequest` 完整生效 → 只挂 `PermissionRequest`（最干净）。
   - 情况 ②：只有 `PreToolUse` 生效 → 挂 `PreToolUse`（matcher `ExitPlanMode`），用 deny + `permissionDecisionReason` 把修改意见送回模型。
   - 情况 ③：桌面 `ExitPlanMode` 走 `requestHostPermission`（命令 hook 结果被忽略或桌面原生卡片无法跳过）→ 采用 4.3.4 的兜底组合。

#### 4.3.4 兜底方案（若桌面原生卡片无法被命令 hook 替代）
- **组合 A（拦截重审）**：`PreToolUse` 中先用 Plannotator 打开审阅页；用户点“批准”时 hook 输出 `allow`（若 WorkBuddy 仍弹一次原生确认，则产品语义与 Qwen 一致：“Plannotator 批注已确认，请在终端/桌面确认卡片上点击允许以放行工具”），并在 UI 上给出一次性中文提示说明，不欺骗用户“已完全跳过确认”。
- **组合 B（非阻塞评审 + 主动修订）**：如果 `PreToolUse` deny 能阻断并回传反馈（哪怕 allow 仍需桌面确认一次），也能形成完整闭环：
  1. `ExitPlanMode` 触发 → Plannotator 打开带批注的计划页；
  2. 用户在 Plannotator 写批注 → 点“要求修改” → hook deny → WorkBuddy 收到批注并修改计划 → 再次触发 Plannotator（形成多轮审阅闭环）；
  3. 用户点“批准” → hook allow → 若桌面再弹一次确认卡片，用户确认一次即可。
  这与 Qwen Code 已上线的体验一致，**即使最坏情况下也能用**，不会卡死流程。
- **组合 C（非阻塞 Mod / 技能入口）**：
  - 提供斜杠命令或技能（如 `/plannotator-review` 或自然语言触发技能）：把当前计划文件路径交给 `plannotator` CLI 打开审阅页，适合主动审阅任意 Markdown 计划。
  - 若后续验证 Mod（编译后的 `.mjs`）能稳定拦截 `tool.run` 并弹出自定义 UI，再作为增强项，**不作为首期依赖**（因为 Mod 需要随包分发编译产物，且跨版本兼容成本高于命令 hook）。
- **`present_files` 联动（体验加分项，可选）**：WorkBuddy AI 的 `present_files` 支持 `http://localhost:<port>` URL 在内置预览面板直接打开。若用户希望不弹外部浏览器，可在 Skill 兜底流程中指导模型拿到 Plannotator URL 后调用 `present_files` 在内置面板展示。首期默认仍走 Plannotator 原生打开浏览器机制，避免依赖特定宿主 UI 行为。

#### 4.3.5 安装器设计（幂等、可卸载、不破坏用户配置）

参考 `apps/hook/server/zcode-install.ts` 的成熟模式，新增通用安装模块 `packages/shared/host-hooks-install.ts`（供 CLI `plannotator install-hooks` / 安装脚本调用）：

1. **配置目录发现**：
   - WorkBuddy：检查 `WORKBUDDY_CONFIG_DIR`、`CODEBUDDY_CONFIG_DIR`、`~/.workbuddy`、`~/.workbuddy-ai`。对存在的目录（或显式 `--target workbuddy-cn` / `workbuddy-ai` 指定的目录）安装。若目录不存在则默认创建 `~/.workbuddy`（或仅提示未安装对应客户端，不擅自创建空壳目录）。
   - Qoder：`~/.qoder` 与 `~/.qoder-cn`（目录存在才写，或 `--target` 指定）。
   - Trae IDE：`~/.trae-cn/hooks.json`（兼容 `~/.trae` 若存在）；Trae CLI：`~/.trae/cli/hooks.json`。
2. **安全合并规则**：
   - 读取已有 `settings.json` / `hooks.json`：若文件存在但不是合法 JSON，**拒绝覆盖**，报错并提示用户手动修复（绝不写坏 Orca 等工具已写入的配置——本机 `~/.codebuddy/settings.json`、`~/.qoder-cn/settings.json` 里已经有第三方 Orca 的 hook！）。
   - 写入前在内存中深合并 `hooks.PreToolUse` / `hooks.PermissionRequest`：先过滤掉**由 Plannotator 自己写入的旧条目**（通过 command 中包含可执行文件路径特征 + 参数中 `--origin <name>` 识别，或在条目上加自定义标记字段若 schema 允许；为兼容严格 schema 校验，优先用 command 匹配识别，不往 hook entry 里加未知字段），再追加新条目，保留其他工具（如 Orca）的所有 hook。
   - 命令字符串使用 `JSON.stringify` 或 Windows 兼容的双引号包裹绝对二进制路径，例如：
     - Windows：`"C:\path\to\plannotator.exe" hook --origin workbuddy`（具体子命令以 `apps/hook/server/cli.ts` 实际入口为准，与现有 Claude/Qwen hooks.json 的 command 形式保持一致）。
   - `timeout` 写秒数 `345600`（Trae 等若对超大 timeout 有限制，以其实际上限为准并在文档/日志说明）。
   - Qoder 优先使用 `command` + `args` 形式（如果其 settings schema 与官方文档一致），Windows 下彻底避开 PowerShell 引号转义地狱；若实测 settings.json 不支持 `args` 则回退到单条 `command` 字符串。
3. **Trae CLI 信任提醒**：安装器检测到写入 Trae CLI hooks 时，输出醒目的中文提示：“请在 Trae CLI 中执行 `/hooks` 审查并信任 Plannotator 钩子，否则不会执行。”
4. **卸载**：`plannotator uninstall-hooks --origin workbuddy`（或纳入现有 uninstall 流程）只删除匹配 Plannotator 命令 + 对应 `--origin` 的条目，空数组则清理对应 key，不动其他工具配置；不删除用户的 `plans/` 目录。

#### 4.3.6 关于 WorkBuddy“插件形态”的可选补充
如果希望用户在 WorkBuddy 的“插件”界面里能看到并管理 Plannotator，可以额外提供一个本地插件目录，但需清楚两条通道的边界：
- **CodeBuddy 兼容插件格式**（`.codebuddy-plugin/plugin.json`，支持 `"hooks": "./hooks/hooks.json"`、`skills`）：
  - 优点：插件页可启用/禁用，自带 hooks。
  - 缺点：需要放入插件市场目录并注册到 `known_marketplaces.json` / `installed_plugins.json`（这些是 WorkBuddy 内部维护的文件，手动写入有版本升级被覆盖或缓存哈希校验风险）；`hooks.json` 里的相对路径/`${CODEBUDDY_PLUGIN_ROOT}` 指向包内二进制，跨机器更新时要重新发布版本号。
- **Agent Plugins 1.0.0 本地标准包**（`$schema: https://agent-plugins.org/schemas/1.0.0/plugin.schema.json` + `extensions["ai.workbuddy"]`）：
  - 已核实官方 `plugin-creator` 规范：**本地标准插件暂不支持 agents、hooks、commands**，只支持 `skills/`、根 `mcp.json`（须在 `connectors[]` 声明）和 `ai.workbuddy/cli.json`。因此它**不能替代 hooks 安装**，只能作为“Skills + 可选 MCP 连接器”的补充入口。
- **建议**：首期用 **settings.json hooks 安装器**（可靠、无内部缓存依赖）+ **Skills/斜杠命令目录复制到配置目录的 `skills/`（或 commands）**（如果 WorkBuddy 扫描 `~/.workbuddy/skills`——需 Spike 顺带确认目录扫描规则，确认后再启用，不确认则走项目级 `.workbuddy/skills` 或 `AGENTS.md` 提示）。本地标准插件包仅作为可选交付物，不作为核心链路。

### 4.4 CodeBuddy、Qoder、Trae 的接入要点

- **CodeBuddy（`origin = codebuddy`）**
  - 配置写入 `~/.codebuddy/settings.json`（若本机装有 Orca hook 则并存）。
  - `ExitPlanMode` 计划解析优先复用 WorkBuddy 的解析器（先测 `<codebuddyHome>/plans/` 与 `session.meta`），同时兼容 `tool_input.plan`。
  - 开发与测试**不执行 `codebuddy` CLI**，全部通过模拟 stdin JSON 调用 hook 二进制验证。
- **Qoder（`origin = qoder`）**
  - 写入 `~/.qoder/settings.json` 与 `~/.qoder-cn/settings.json` 的 `hooks`。
  - 事件与输出：优先 `PermissionRequest`（若工具名确定）+ `PreToolUse` 兜底；输出 `decision.behavior` / `permissionDecision`。
  - **Plan 工具名探测**：安装器提供只读探测函数（读取 `~/.qoder` 下已有插件 manifest、历史 transcript 中的 tool 名称记录，或让用户在安装参数里 `--plan-tool <name>` 覆盖），未确认前默认 `matcher` 同时覆盖候选（正则 `ExitPlanMode|exit_plan_mode|plan.*exit` 等，以 Qoder 支持正则 matcher 的文档为依据），并在实机首次触发时自动记录真实 `tool_name` 用于收敛 matcher。
  - 已知限制如实呈现：管理员策略强制用户确认或交互模式直接弹确认时，Qoder 可能跳过 `PermissionRequest`；遇到 skip 时不报错、不阻塞。
- **Trae IDE（`origin = trae`）**
  - 能力定位为 **“尽力拦截 + 计划文档主动审阅”**，不承诺替换内置 Plan/Spec 审阅弹窗。
  - 写入 `~/.trae-cn/hooks.json`（格式 `{ hooks: { PreToolUse: [...] } }` 或顶层事件对象——以官方 `hooks.json` 文件实际根结构为准：官方参考页示例的 `matcher` + `hooks` 结构与 `hooks` 外层字段在 Spike/读取示例时最终核对一次）。
  - 由于官方明确“工具运行模式为手动确认时仍以手动确认优先”，若 `ExitPlanMode`/计划工具无法稳定拦截，则提供：
    - `Notification` hook 监听“Plan 或 Spec 工作流中的文档审阅流程”通知（异步）：收到后提取计划文件路径，可选自动打开或提示在 Plannotator 中批注，批注结果通过反馈文件/剪贴板/`annotate` 回传给用户贴给 Trae；
    - 技能/规则（`.trae/rules` 或 skills）引导模型在提交 Plan 审批前先调用 `plannotator` 审阅当前计划 Markdown 文件，审阅通过后再提交原生审批（**这是 Trae IDE 最可靠的闭环方式**，类似人工先过一道 PR review）。
- **Trae CLI**
  - 支持 `PermissionRequest` 与 `PreToolUse`，按 CLI 的 hooks schema 写入 `~/.trae/cli/hooks.json`；安装后强提示 `/hooks` 信任。

### 4.5 代码改造文件清单（宿主接入部分）

| 文件路径 | 改动类型 | 说明 |
| --- | --- | --- |
| `packages/core/agents.ts` | 修改 | `AGENT_CONFIG` 增加 `workbuddy`、`codebuddy`、`qoder`、`trae` |
| `packages/core/` 相关 Origin 类型定义处（随 `AGENT_CONFIG` 推导） | 自动/核对 | 确认 `Origin` 类型从 `keyof typeof AGENT_CONFIG` 推导或同步补字面量 |
| `apps/hook/server/detect-origin.ts` | 修改 | 修复 `takeOriginFlag` 对未知 origin 值残留 token 的 bug；补充新宿主环境变量线索 |
| `apps/hook/server/hosts/types.ts` | 新增 | `HostAdapter`、`HostHookPayload` 等类型 |
| `apps/hook/server/hosts/workbuddy.ts` | 新增 | WorkBuddy 适配器（多源计划解析、防路径穿越、双配置目录、输出编码、inflight 去重） |
| `apps/hook/server/hosts/codebuddy.ts` | 新增 | CodeBuddy 适配器（复用 CodeBuddy 系计划解析，独立 origin 与目录） |
| `apps/hook/server/hosts/qoder.ts` | 新增 | Qoder 适配器（matcher 工具名探测与回退、PermissionRequest/PreToolUse 编码） |
| `apps/hook/server/hosts/trae.ts` | 新增 | Trae IDE / CLI 适配器（`PreToolUse` 编码、退出码 2 兼容、Notification 辅助解析） |
| `apps/hook/server/hosts/installer.ts` | 新增 | 通用 settings/hooks.json 幂等合并与卸载（参考 `zcode-install.ts`，损坏 JSON 拒写，写前备份 `.bak`） |
| `apps/hook/server/index.ts` | 修改 | 在现有 Claude/Qwen/ZCode 分支旁接入适配器分发（新 origin 走统一 handler，最小侵入现有分支） |
| `apps/hook/server/cli.ts` | 修改 | 增加 `install-hooks` / `uninstall-hooks` 子命令（或接入现有安装命令），支持 `--origin` 与 `--target` |
| `packages/shared/prompts.ts` | 修改 | `PromptRuntime` 与 `PLAN_TOOL_NAMES` 增加新 origin 的退出计划工具名映射 |
| `apps/hook/server/uninstall.ts`（若存在，以实际文件为准） | 修改 | 把新宿主纳入卸载清理范围，只清理 Plannotator 写入项 |
| `scripts/install.sh`、`scripts/install.ps1`、`scripts/install.cmd`（以及 Windows 安装器/打包脚本） | 核对/修改 | 安装完成后可选自动执行对应宿主 hook 注册（或打印一键命令，默认不静默改用户配置，遵循仓库“不增加摩擦但透明”的原则——建议安装脚本显式提示并执行或提供开关，待确认） |
| `docs/agent-guides/` 对应接入指南 | 修改 | 按 AGENTS.md“新文档放入对应 guide”的规则，更新宿主支持与 origin 说明 |

> **范围克制原则**：Qwen Code、ZCode、DSH 已有实现本次只抽取公共安装/合并工具，不改变其已验证的运行行为，避免回归。

---

## 5. DreamSkin 背景替换功能详细设计

### 5.1 DreamSkin 事实核查结果（已实测）

- **平台性质**：DreamSkin（`dreamskin.cc`）是 **Codex 桌面客户端**的非官方换肤社区（开源客户端 `Fei-Away/Codex-Dream-Skin`，代码 MIT 许可），其换肤原理是通过 `127.0.0.1` 本地 CDP 注入 Codex 客户端。**它的 `theme.css` 与 DOM 选择器（`[data-ds-part="sidebar"|"composer"|"message"]`）与 Plannotator 完全无关。**
- **公开 API（无需登录）**：
  - 列表：`GET https://api.dreamskin.cc/v1/themes?limit=...&offset=...`（实测总数 1049，支持分页）。
  - 详情：`GET https://api.dreamskin.cc/v1/themes/{id}`（`id` 形如 `ver_...`）。
  - 缩略图：`https://api.dreamskin.cc/v1/themes/{id}/preview/thumbnail?variant=home`。
  - 下载包：`GET https://api.dreamskin.cc/v1/themes/{id}/download` → ZIP。
- **主题元数据**：`name`、`authorDisplayName`、`license`、`packageBytes`、`packageSha256`、`tags`、`downloadCount`、`applyCompatible`、`displayMeta`：
  - `displayMeta.appearance`: `light | dark | auto`
  - `displayMeta.art`: `{ focusX, focusY, safeArea: none|left|right, taskMode: ambient|full|off }`
  - `displayMeta.colors`: `{ background, panel, panelAlt, accent, accentAlt, secondary, highlight, text, muted, line }`（hex，部分带 8 位 alpha）
  - `displayMeta.platforms`: `["macos","windows"]` —— **注意**：这表示 Codex 客户端支持的平台，**不能**用它过滤可用于 Plannotator 的壁纸！
- **CORS 实测**：带 `Origin: http://127.0.0.1:5000` 请求 API 时，响应**没有 `Access-Control-Allow-Origin`**。因此前端绝对不能直接 `fetch` DreamSkin，必须由 Plannotator 本地服务端代理。
- **主题包 ZIP 契约（实测下载验证）**：
  - `manifest.json`：`packageVersion: 1`、`themeId`、`version`、`capabilities`、`license`、`provenance`、`files: [{ path, mediaType, bytes, sha256 }]`。
  - `theme.json`：`schemaVersion: 1`、`id`、`name`、`image: "background.png"`、`appearance`、`art`、`colors`。
  - 恰好一张 `background.webp | background.jpg | background.png`（实测样例 PNG 达 9.5MB）。
  - `theme.css`：第三方 CSS，**严禁注入 Plannotator 页面**。
- **许可证风险**：图库中存在大量 `Personal use`、`All Rights Reserved` 主题（也有 CC BY 4.0、MIT），`provenance` 还可能注明图片来自网络、来源未完全核实。因此：**只能由用户在本机主动点击下载后缓存到本地数据目录，绝不预打包任何 DreamSkin 图片进 Plannotator 发布包**；UI 必须展示作者、许可证与来源链接。
- **官方包安全上限（沿用其导入规范）**：ZIP ≤ 32 MiB、条目数 ≤ 32、解压总大小 ≤ 64 MiB；文件可位于根目录或唯一一层目录；需核对 manifest 声明的字节数与 SHA-256；`manifest.sig` 当前官方也不验签，我们不伪称“已验签”。

### 5.2 功能架构总览（解释 A：Plannotator 界面换背景）

```
浏览器 UI (DreamSkin 主题画廊 Tab / 设置面板)
      │  同源 fetch（无 CORS 问题）
      ▼
Plannotator 本地服务端（Bun 与 Pi 双运行时共用 handler）
  ├─ /api/wallpapers/themes?limit&offset&q=     → 代理 api.dreamskin.cc（内存 TTL 缓存）
  ├─ /api/wallpapers/themes/:id                 → 代理详情
  ├─ /api/wallpapers/proxy-image?...            → 代理缩略图（仅白名单 URL 形态）
  ├─ POST /api/wallpapers/import { versionId }  → 下载 ZIP → 安全校验 → 解压图片 → 提取配色 → 写缓存
  ├─ POST /api/wallpapers/local                 → 本地图片上传/路径导入（≤ 20MB，校验魔数）
  ├─ GET  /api/wallpapers/file/<cacheKey>.webp  → 返回本地缓存壁纸（带 ETag / Cache-Control）
  ├─ POST /api/wallpapers/delete { id }         → 删除缓存文件（若正在使用则拒绝或先回退）
  └─ POST /api/config { wallpaper: ... }         → 持久化到 config.json
```

### 5.3 服务端代理与安全规则

1. **网络出口与代理**
   - 只允许请求固定主机 `https://api.dreamskin.cc` 下的 `/v1/themes...` 与 `/v1/themes/{id}/preview/...`，禁止用户传入任意 URL 由服务端代抓（防 SSRF）。
   - 版本 ID 严格校验正则 `^ver_[a-z0-9]{8,64}$`（与 DreamSkin 前端一致），`limit` 限制 `1..50`，`offset` 限制 `0..100000`。
   - 网络请求支持环境代理：尊重 `HTTPS_PROXY` / `HTTP_PROXY`（本机开发环境实测需要走 `http://127.0.0.1:7897` 或系统代理才能稳定访问外网），提供 15 秒连接/下载超时、最多 2 次重试；超时时画廊显示“网络连接失败，可重试或使用本地图片”的友好空态，不影响任何本地评审功能。
2. **缓存策略**
   - 缓存根目录：`<dataDir>/wallpapers/`（即 `PLANNOTATOR_DATA_DIR` 下；测试全部指向临时目录，绝不碰真实 `~/.plannotator`）。
   - 目录布局：
     - `<dataDir>/wallpapers/cache/<versionId>/meta.json`（保存清洗后的元数据、作者、license、art、colors）
     - `<dataDir>/wallpapers/cache/<versionId>/background.<ext>`（原始或转码后的背景图）
     - `<dataDir>/wallpapers/cache/<versionId>/preview.webp`（可选：用已有 `sharp` 依赖生成 ≤ 1920px 宽、WebP quality 82 的压缩壁纸，大幅加快页面首屏与切换速度；若保留原图作为高清选项，仅按需加载）
     - `<dataDir>/wallpapers/local/<hash>/...`（用户本地导入的图片）
   - **LRU 清理**：缓存总容量上限默认 500 MB（可在设置中调整，仅清理未被当前配置引用的缓存项）；绝不设并发下载数量的人为阻塞上限（遵守 AGENTS.md “No limits, no friction”，并发保护只针对同一 versionId 的重复下载去重）。
3. **ZIP 安全校验流程（防 zip-slip / 炸弹 / 伪造）**
   - 下载流式读取并累计字节，超过 32 MiB 立即中止并删除临时文件。
   - 校验整包 SHA-256 是否等于详情接口返回的 `packageSha256`（不一致则拒绝导入并提示“包校验失败”）。
   - 用 `unzip` 库（确认仓库现有依赖中的 zip 解析库，或新增轻量纯 JS zip 库到 `packages/server` 依赖，**不进首屏前端 bundle**）读取中央目录：
     - 条目数 ≤ 32；解压后声明总字节 ≤ 64 MiB。
     - 每条目路径规范化后不得含 `..`、盘符、前导 `/`、反斜杠混淆；只允许根目录或单层子目录（子目录内文件同样扁平映射校验）。
     - 找出 `manifest.json`、`theme.json` 与唯一背景图；对照 `manifest.files[]` 逐项核对 `bytes` 与 `sha256`（`crypto.subtle.digest` / Node `createHash`）。
   - 背景图魔数校验（PNG `\x89PNG`、JPEG `FF D8 FF`、WebP `RIFF....WEBP`），并用 `sharp`（仓库已有依赖）读取 metadata 确认是有效图片、宽高在合理范围（如 64..12000 px），可选转码压缩以去除畸形文件潜在风险。**注意：在 Bun 与 Pi（Node）运行时都要确认 `sharp` 可用性——若 Pi 运行时环境不便引入 native `sharp`，则回退为“魔数 + 大小校验 + 浏览器 `<img>` 解码错误兜底”，避免破坏 Pi 扩展打包。**（实施时先查 `apps/pi-extension` 的打包配置再决定。）
   - **`theme.css` 直接忽略并随临时解压目录删除，绝不落盘到缓存目录、绝不在响应中返回给前端执行。**
   - `theme.json` 中的 `colors` 与 `art` 需通过白名单校验：颜色只接受 `#RRGGBB` 或 `#RRGGBBAA` 正则，再转换为内部 RGB/OKLab 结构，杜绝 CSS 注入。

### 5.4 壁纸配置模型与配色映射

#### 5.4.1 为什么不用现有 `ThemeFile`
`packages/core/theme-file.ts` 的 `ThemeFile` 只允许 25 个颜色 token，颜色值采用封闭语法（明确拒绝 `url()`、`var()`、分号等），`CUSTOM_THEME_LIMIT = 32`，且通过 `customThemesScript` 在首屏注入。壁纸涉及背景图层、图片 URL、遮罩透明度、焦点位置，硬塞进 `ThemeFile` 会破坏其安全边界和 `custom-themes` 镜像测试。

**正确做法**：新增独立的 `WallpaperConfig`，与 `ThemeConfig` 平级共存（壁纸决定“背景图 + 面板半透明 + 可选配色覆盖”，基础主题决定明暗基调与代码高亮色）。

#### 5.4.2 `WallpaperConfig` 数据结构（存于 `config.json` 的 `wallpaper` 字段）
```ts
export interface WallpaperConfig {
  enabled: boolean;
  /** 来源：dreamskin 版本 ID 或本地导入 ID；null 表示纯配色/纯色模式 */
  sourceId: string | null;
  sourceType?: 'dreamskin' | 'local';
  /** 作用范围：默认仅计划评审 */
  scope: 'plan' | 'all'; // plan = 计划评审页；all = 计划+代码评审+批注页
  /** 明暗适配模式：跟随 DreamSkin appearance、或锁定当前主题明暗 */
  appearanceMode: 'auto' | 'light' | 'dark';
  /** 是否把主题包 colors 映射为 Plannotator token 覆盖（默认开启，可一键关闭只留壁纸） */
  applyPalette: boolean;
  /** 正文阅读遮罩强度 0..0.85（默认按 art.taskMode 给预设：ambient 0.45 / full 0.15 / off 0.62） */
  overlayOpacity: number;
  /** 面板不透明度 0.65..1（默认 0.88，保证批注编辑区清晰可读） */
  panelOpacity: number;
  /** 背景图定位（0..100，来自 art.focusX / focusY） */
  focusX: number; // 0..100
  focusY: number; // 0..100
  /** 映射后的 token 覆盖（仅存合法 hex/rgb，服务端 save 前用 theme-file 同款校验器过滤） */
  palette?: Partial<Record<ThemeToken, string>>;
}
```
- 更新 `packages/shared/config.ts` 的 `PlannotatorConfig` 增加 `wallpaper?: WallpaperConfig`，新增 `wallpaperToSave(body)` 白名单校验函数（与现有 `permissionModeToSave`、`uiLocaleToSave` 同款风格：非法字段忽略，不让整批保存失败）。
- 在 `POST /api/config` 的组装处（`packages/server/index.ts`、`review.ts`、`annotate.ts`、`goal-setup.ts` 以及 Pi server 对应路由）加入 `wallpaperToSave`，并同步更新 GET config 返回。写入继续使用 `saveConfig` 的原子写与文件锁，保留已有锁机制。

#### 5.4.3 DreamSkin colors → Plannotator 25 token 映射表

| DreamSkin `colors` | 映射到 Plannotator token | 处理规则 |
| --- | --- | --- |
| `background` | `background` | 若启用壁纸图，`--background` 仍作为图片未加载完时的底色与 `code-bg` 基准 |
| `text` | `foreground`、`card-foreground`、`popover-foreground` | 与 `card`/`popover` 做 WCAG 对比度检查，若 < 4.5 则按亮度方向微调至 ≥ 4.5 |
| `panel` | `card`、`popover` | 配合 CSS alpha 转成半透明面板色（`color-mix(in oklab, <panel> calc(var(--pn-panel-opacity)*100%), transparent)` 或服务端直接输出 rgba 值，优先服务端算好 rgba 以兼容旧浏览器） |
| `panelAlt` | `muted`、`secondary`、`code-bg` | 半透明面板时 `code-bg` 的不透明度适当提高到 ≥ 0.92，保证代码 diff 可读性 |
| `muted` | `muted-foreground` | 对比度不足 3.5（次要文字建议 4.5）时向 `text` 靠拢修正 |
| `accent` | `primary`、`ring`、`focus-highlight` | `primary-foreground` 自动选黑/白（或 `accent` 亮度计算对比度更高的一方） |
| `accentAlt` | `accent` | `accent-foreground` 同理自动保证对比度 |
| `secondary` / `highlight` | `secondary` 辅助色（若 `secondary` 太暗） | 复用仓库已有的 OKLab/对比度工具函数（在 `packages/core` 或 `theme-file.ts` 附近查找现有 color util，不重复造轮子） |
| `line` | `border`、`input` | 低透明度混合 |
| —（沿用当前主题） | `destructive`、`success`、`warning` 及其 foreground | 不强行用主题包颜色覆盖语义色，保证“删除/通过/警告”状态语义稳定 |

### 5.5 前端渲染与“首屏无闪屏”设计

1. **独立背景层 DOM / CSS，不改动编辑器内部背景**
   - 开启壁纸后，在 `<html>` 上添加 `pn-wallpaper-on` class，并在根节点最前插入一个固定定位的 `<div id="pn-wallpaper-layer" aria-hidden="true">`（`position: fixed; inset: 0; z-index: -1; pointer-events: none`），内部含背景图层（`background-image: url('/api/wallpapers/file/...')`、`background-size: cover`、`background-position: {focusX}% {focusY}%`）和遮罩层（纯色或渐变 `rgba(overlay, overlayOpacity)`）。
   - 各面板（`card`、`popover` 等）背景使用带 alpha 的 token 变量；**Markdown 正文区、代码块/diff 区、`@media print` 打印视图**强制使用高不透明度背景，避免壁纸花纹干扰文字批注和 diff 阅读。
   - 弹窗、Popover、Tooltip 的背景要不透明度足够（建议 ≥ 0.96），否则浮层叠在正文上无法看清。
2. **首屏防闪屏（FOUC / 闪烁白底）**
   - 现有 `packages/shared/theme-files.ts` 的 `pageWithCustomThemes` 已在 HTML `<head>` 的 `<script src="/plannotator-themes.js">` 位置内联脚本，在首屏绘制前给 `<html>` 加主题 class。
   - 在**同一个内联机制旁**（复用 `pageWithCustomThemes` 所在 HTML 模板注入点）增加一个极小的内联 `<script>`（仅几百字节，不依赖外部 JS bundle）：从服务端注入的 `window.__PLANNOTATOR_WALLPAPER__` 读取当前生效的 `{ url, focusX, focusY, overlayColor, overlayOpacity, palette }`，同步在 `<html>` 上设置 `pn-wallpaper-on` 与对应 CSS 变量，并用内联 `<style>` 直接画背景色/背景图占位，避免先渲染白底再跳成壁纸。
   - 壁纸配置不开启（默认 `enabled: false`）时：**不注入任何壁纸样式和额外 DOM**，页面 HTML 与现状字节级一致（保护 `app-html.test.ts` 与 `entry-assets` 预算）。
   - React 侧在 `ThemeProvider.tsx`（或新建轻量 `WallpaperProvider.tsx` 挂在其内）同步配置状态；切换壁纸时给 `<html>` 加短暂过渡 class（类似现有 `pn-theme-switching`），卸载/关闭时完整移除 `pn-wallpaper-on` 与变量，回退到原来的 `theme-*`。
3. **主题色 half 与壁纸的关系**
   - `ThemeTab.tsx` 目前提供明/暗两半配色网格（`theme.light` / `theme.dark`）。壁纸面板只**附加覆盖一层 token**，不修改用户保存的 `theme` 配置；关闭壁纸开关后立即恢复原来的明/暗配色，无残留状态。

### 5.6 壁纸画廊 UI 与 CLI

1. **UI 入口**
   - 在设置面板（现有 `ThemeTab.tsx` 所在设置抽屉/弹窗）新增 **“背景壁纸”** 子标签（或在 Theme 标签内分“配色主题 / 背景壁纸”两块——建议独立子标签，避免 `ThemeTab.tsx` 超大文件触碰尺寸基线）。
   - 子组件放在新目录（例如 `packages/ui/components/wallpaper/`）：**按 AGENTS.md 硬规则检查并添加 Tailwind `@source` 到对应 app 的 `index.css`**。
   - 画廊功能：
     - 搜索框（客户端过滤当前页 + 服务端分页加载）、加载更多分页、缩略图网格（懒加载 `loading="lazy"`，缩略图也走本地服务端代理，避免直连失败）。
     - 卡片展示主题名、作者、许可证徽标（`Personal use` 显示“仅限个人使用”提示）、`light/dark` 标签；点击卡片弹出预览（大图预览 + 配色色板 + 来源链接 + “应用到 Plannotator”按钮）。
     - 应用前若本地尚未缓存 ZIP，显示下载进度与“下载主题包”状态；下载失败给出原因（网络、校验失败、超限）。
     - 提供“本地图片导入”（文件选择器上传到 `/api/wallpapers/local`，或填写本机绝对路径——**注意：服务端接收本地路径时必须校验是绝对路径、扩展名白名单、大小上限，且该接口仅接受本机回环 Origin 请求，沿用现有 `/api/config` 的 Origin/Host 防护**，参考 `vscode-proxy-writes.test.ts` 与 `request-host.scenarios.ts` 的防护规范）。
     - 滑块调节：遮罩强度、面板不透明度、背景焦点位置（带“重置为主题推荐值”按钮）；“同时应用主题配色”复选框；生效范围选择（仅计划评审 / 全部评审页）。
   - 文案语言：中文（`zh-CN`）与英文（`en`）双语接入现有 i18n 体系，**沿用仓库已建立的 `loadZhCn()` 动态导入模式**，严禁把新增中文词典静态打包进首屏 bundle（此前已经修过一次同类超限问题）。

2. **CLI 命令**（参照 `apps/hook/server/theme-command.ts`）
   - `plannotator wallpaper list [--limit N]`：列出本地已缓存壁纸。
   - `plannotator wallpaper search <keyword>`：搜索在线图库（走本地服务端或直接走共享 fetch 模块）。
   - `plannotator wallpaper apply <versionId | localPath>`：下载/导入并写入 `config.json`。
   - `plannotator wallpaper off`：关闭壁纸（保留缓存）。
   - `plannotator wallpaper remove <id>`：删除缓存。

### 5.7 双运行时与包体积约束

- **Bun 与 Pi 双服务端同步**：AGENTS.md 明确规定端点变更必须同时落在 `packages/server/`（Bun）与 `apps/pi-extension/server/`（Pi）。实现时把壁纸的核心逻辑（DreamSkin fetch、ZIP 校验、颜色映射、`wallpaperToSave`）放在 `packages/shared/wallpaper/`（纯 TS、无 Bun 专属 API，文件哈希用 Web Crypto 或 Node `crypto` 兼容封装），两侧 server 只做薄薄的 HTTP 路由适配，并各写镜像路由测试（参照 `custom-themes-route.test.ts` 与 `apps/pi-extension/custom-themes-route.test.ts` 的模式）。
- **CSRF / Origin 检查**：所有写接口（import、local、delete、`/api/config`）继续走现有的同源/Host 检查，不因为“本地工具”就放宽（仓库有 `request-host.scenarios.ts` 专门防 DNS rebinding）。
- **首屏预算**：ZIP 解析、颜色转换重计算、画廊组件全部走**动态 `import()` 懒加载**；首屏内联 bootstrap 只注入当前壁纸的最小必要 CSS 值（不注入主题色板全集和画廊数据）。检查 `scripts/` 下 `entry-assets` 相关预算测试确保通过。

### 5.8 备选解释 B（若你指的是“给 Codex 桌面客户端换背景”）

如果你说的“替换此地址中的背景图片”是指**把 DreamSkin 主题应用到本机 Codex 桌面 App**（而不是 Plannotator 界面），实现方式完全不同且更轻量：
- 在 Plannotator 设置里提供同一个 DreamSkin 图库浏览器，点击“应用到 Codex”时：
  - Windows 下通过 `start dreamskin://apply?version=<id>`（`child_process` 调用系统协议处理器，只拼严格校验过 `^ver_[a-z0-9]{8,64}$` 的 id）唤起官方 DreamSkin 客户端完成换肤；
  - 或者把官方主题 ZIP 原样保存到 `%LOCALAPPDATA%\CodexDreamSkin\themes\` 等官方导入目录（具体目录以 `Codex-Dream-Skin` 仓库源码为准）。
- **明确不做**：不自行对 Codex 进程做 CDP 注入（CDP 端口无身份认证，官方文档明示同机任意进程可连，自行注入会扩大本机攻击面且可能破坏 Codex 客户端稳定性）。
- 若选 B，前述 Plannotator 界面的 `WallpaperConfig` 与背景层就**不需要开发**，可大幅缩减前端工作量。

---

## 6. 测试与质量保障计划（严格遵守 AGENTS.md Testing Rules）

1. **测试安全红线**：
   - 所有测试在临时 `PLANNOTATOR_DATA_DIR` 与临时 HOME/配置目录下运行，绝不读写真实 `~/.plannotator`、`~/.workbuddy*`、`~/.qoder*`。
   - 测试通过 `tests/helpers/no-browser.ts` 设置 `NO_BROWSER`，绝不打开浏览器。
   - **绝不运行真实的 `codebuddy`、`qoder` CLI**；WorkBuddy / Qoder / Trae 的 hook 输入全部用录制脱敏后的 fixture JSON 喂给本地 hook handler。
2. **单元测试（针对可回归的真实行为，不做文案快照）**：
   - `detect-origin.test.ts`：`--origin workbuddy` / `--origin unknown-x` / `--origin=workbuddy` 均不残留位置参数 token；环境变量误判防护。
   - `workbuddy-plan.test.ts`：从 `tool_input.plan`、`session.meta.planFilePath`、`codebuddy.ai/planContent`、plans 目录兜底解析的优先级；非绝对路径、`..` 越界、非 `.md`、超大文件拒绝；allow 输出不含 `updatedInput.plan`；deny 输出包含批注反馈。
   - `host-hooks-install.test.ts`：在已有 Orca hooks 的 `settings.json` fixture 上做合并 → 保留 Orca 条目；重复安装幂等（不重复追加）；卸载只删 Plannotator 条目；损坏 JSON 拒绝写入且原文件字节不变；Windows 含空格路径引号正确；超时单位为秒。
   - `wallpaper-package.test.ts`：构造 ZIP fixture 测试 SHA-256 不符拒收、zip-slip 条目（`../evil.png`）拒收、超 32 MiB / 超 64 MiB 解压拒收、缺 `manifest.json` 拒收、`theme.css` 不进入缓存目录、合法包只提取图片与校验后的颜色。
   - `wallpaper-config.test.ts`：`wallpaperToSave` 拒绝非 hex 颜色（如 `url(evil)`）、越界透明度并回退默认值；`config.json` 保存不丢其他字段。
   - 颜色对比度测试：给定一组极端 DreamSkin 配色，映射后的 `foreground`/`card-foreground` 对比度 ≥ 4.5。
3. **双运行时镜像集成测试**：
   - Bun server 与 Pi server 各跑一遍壁纸路由测试：画廊列表（mock 上游 fetch）、导入缓存复用（第二次 apply 同一 `versionId` 不发网络请求）、图片流 Content-Type 与缓存头、写接口跨 Origin 拒绝。
   - 模拟 hook 端到端：向本地 hook HTTP/stdin 入口发送 WorkBuddy `ExitPlanMode` payload（带 `session.meta.planFilePath` 指向临时 md），验证服务启动、读取计划、deny 返回格式正确（mock 用户审批结果，不开浏览器）。
4. **实机人工冒烟清单（代码完成后、发布前手动执行）**：
   - [ ] WorkBuddy AI（`~/.workbuddy-ai`）Plan 模式提交计划 → Plannotator 自动弹出且内容正确 → 写批注要求修改 → 模型收到批注并修订计划 → 再次弹出 Plannotator → 批准 → 正常进入执行（记录原生确认卡片是否仍出现一次）。
   - [ ] WorkBuddy 国内版（`~/.workbuddy`）同上（若本机已安装）。
   - [ ] Qoder / Qoder CN Plan 模式实测工具名与审批闭环（根据实测结果固化 matcher）。
   - [ ] Trae IDE 验证主动审阅技能与 hook 行为，确认提示文案与实际表现一致。
   - [ ] Trae CLI 确认 `/hooks` 信任后 hook 正常触发。
   - [ ] 壁纸：弱网/无代理环境下打开画廊有友好报错；切换 3 个不同明暗壁纸首屏无白屏闪烁；代码 diff、批注弹窗、打印视图清晰可读；关闭壁纸后完全恢复原主题；重启 hook 服务后壁纸保持。

---

## 7. 分阶段实施计划与回滚方案

| 阶段 | 内容 | 交付物 / 验收标准 | 预估工作量 |
| --- | --- | --- | --- |
| **Phase 0：审批链路 Spike**（需你先确认开始改代码/跑测试配置） | 在临时配置或受控 hook 下实测 WorkBuddy AI `ExitPlanMode` 触发的事件、payload 字段与 allow/deny 生效路径 | 一份实测结论记录（确定挂 `PermissionRequest` 还是 `PreToolUse` 或组合） | 0.5 天 |
| **Phase 1：WorkBuddy + CodeBuddy 接入** | `Origin`/`AGENT_CONFIG`/`takeOriginFlag` 修复；`hosts/` 适配器框架与安装器；WorkBuddy/CodeBuddy 计划解析与反馈闭环；单测 | WorkBuddy 国内/AI 双目录可安装、卸载干净；模拟测试全绿；实机冒烟通过 | 2–3 天 |
| **Phase 2：Qoder + Trae（IDE / CLI）+ P2 预留** | Qoder 双目录与工具名探测；Trae IDE `hooks.json` + 计划审阅技能；Trae CLI hooks 安装与信任提示；文档 | 模拟测试全绿；各宿主已知限制在 UI/文档中如实说明；灵码/Kimi/iFlow 有明确扩展点说明 | 2–3 天 |
| **Phase 3：DreamSkin 背景替换**（若确认为解释 A） | 共享包下载/ZIP 校验/配色映射模块；Bun+Pi 双端 API；首屏防闪注入；壁纸设置面板与本地导入；i18n 动态加载；测试 | 图库浏览、下载应用、本地导入、配色开关、范围开关、卸载缓存全部可用；双端镜像测试与首屏预算测试通过 | 3–4 天 |
| **（可选）Phase 3B：DreamSkin → Codex 客户端联动**（若选解释 B） | `dreamskin://apply` 唤起或官方包导出 | 在 Codex 桌面客户端验证换肤成功 | 0.5–1 天 |

**回滚方案**：
- 宿主配置合并前自动备份原文件为 `settings.json.plannotator-bak-<timestamp>`（备份最多保留 5 份，避免无限堆积）；卸载命令只移除带 Plannotator `--origin` 标记的 hook 条目，可随时完全还原。
- 壁纸功能默认关闭，`enabled: false` 时不改变现有 HTML/样式行为；出现异常时在设置里一键关闭或删除 `config.json` 的 `wallpaper` 键即可完全恢复。
- Git 层面按 Phase 拆成独立 commit（commit message 不含任何 AI 署名，遵守 AGENTS.md），每个 Phase 独立可 revert，不 rebase 共享分支。

---

## 8. 主要风险与应对汇总

| 风险 | 影响 | 应对 |
| --- | --- | --- |
| WorkBuddy 桌面 `ExitPlanMode` 走忽略命令 hook 返回值的审批分支 | 批准后仍弹一次原生确认，或 allow 被忽略 | Phase 0 先 Spike；最坏情况走“多轮批注修订闭环 + 批准时一次原生确认”（与 Qwen 一致），不伪造无感体验；辅以技能/MCP 入口 |
| Qoder 跳过 `PermissionRequest`（管理员策略/交互模式）或 Plan 工具名不同 | Qoder hook 不触发 | 正则 matcher 覆盖候选工具名 + 实机探测日志；提供技能主动审阅计划文件兜底 |
| Trae IDE 手动确认优先级高于 `allow`，内置 Plan 审阅不可被同步 hook 替换 | Trae IDE 不能无缝替换原生计划弹窗 | 定位为“计划文档提交前主动审阅技能 + 异步 Notification 辅助”，在文档和安装输出中讲清边界，不夸大 |
| Trae CLI `/hooks` 信任门槛导致 hook 看似没生效 | 用户以为安装失败 | 安装器输出醒目中文操作指引，并在文档中配图说明 |
| WorkBuddy 未来升级收紧 settings hooks 或计划 meta 格式 | 升级后失效 | 计划解析做多源 fallback（meta、入参、plans 目录时间窗、transcript），并记录 debug 日志；安装器不依赖内部缓存文件 |
| 壁纸图过大（样例 PNG 9.5MB）或配色刺眼导致正文看不清 | 首屏加载慢、批注体验差 | 优先本地压缩 WebP + 遮罩默认预设 + 面板最小不透明度限制 + 语义色不覆盖 + 一键关闭 |
| 壁纸包版权与第三方 CSS 安全 | 法律/许可证风险、XSS 风险 | 不随包分发图片；展示作者/许可证与来源；只读图片与 hex 颜色，绝不注入 `theme.css` |
| 双运行时（Bun/Pi）行为漂移或首屏包体积超标 | 测试失败、VS Code/Codex 扩展体验不一致 | 核心逻辑放 `packages/shared`、两侧镜像测试；画廊与词典动态 `import()`，跑 `entry-assets` 检查 |

---

## 9. 与仓库硬规则（AGENTS.md）对齐自检

- 不修改 `packages/ui` 的整体架构、不重建 document UI；壁纸只在现有主题层上叠加独立覆盖层。
- 所有服务端端点改动同步到 `packages/server/`（Bun）与 `apps/pi-extension/server/`（Pi），公共逻辑放 `packages/shared/`。
- 构建顺序严格为 `bun run build:review && bun run build:hook && bun run build:opencode`（或仓库 `build:hook` 对应的完整顺序），避免拷贝陈旧 HTML。
- 新建含 Tailwind 类的 `.tsx` 目录时同步更新对应 app `index.css` 的 `@source`。
- 测试全部沙箱化在临时目录，不开真实浏览器、不调真实 GitHub CLI、不调真实国产 CLI、不碰真实 `~/.plannotator`。
- 遵守“不新增未经批准的 Inbox 快捷键”“不设置人为并发/任务数量上限”“提交信息无 AI 署名”等规则。

---

## 10. 决策确认表（请回复确认后我再开始改代码）

请按下面格式回复您的选择（也可以直接说“全部按推荐方案执行”）：

1. **DreamSkin 背景替换的目标**：
   - [ ] **A（推荐）**：把 DreamSkin 背景图与配色应用到 **Plannotator 自己的界面**。
   - [ ] **B**：把 DreamSkin 背景应用到 **Codex 桌面客户端**（调官方换肤协议/导出主题包）。
   - [ ] **A + B 都要**。
2. **首批国产 AI 工具范围**：
   - [ ] **按推荐范围**：WorkBuddy（国内版 + AI 国际版）、CodeBuddy、Qoder（国际版 + 国内版）、Trae（IDE + CLI）；Kimi Code / iFlow / 灵码先留扩展接口或技能兜底。
   - [ ] 自定义范围（请列出您最优先的工具，例如“先只做 WorkBuddy 和 Qoder”）。
3. **WorkBuddy 接入载体**：
   - [ ] **按推荐（A+C）**：安装器安全合并用户级 `settings.json` hooks（自动备份、支持卸载）+ 技能/斜杠命令主动审阅兜底。
   - [ ] 额外再做一个本地标准插件包（Skills + 可选 MCP，仅作技能入口，hooks 仍靠 settings 安装）。
4. **壁纸默认作用范围与生效方式**（若选 DreamSkin A）：
   - [ ] **按推荐**：默认只在计划评审页生效，可在设置里勾选扩展到代码评审/批注页；提供“同时应用配色”开关（默认开）。
   - [ ] 其他偏好：________

**确认后我将先执行 Phase 0 的最小验证，再按确认的范围分阶段实现并补齐测试。**
