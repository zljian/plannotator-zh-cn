# 国产 AI 工具接入 Plannotator：安装、使用与问题排查指南

> 适用分支：`plannotator-zh-cn`（当前提交 `fc45ddf951` 及以后，基于 `v0.29.38`）。
> 本文详细介绍本分支新增的国产 AI 工具计划评审支持：支持哪些工具、怎么安装 hooks、怎么在 Plan 模式下完成评审闭环、如何卸载、背景壁纸怎么配合，以及常见使用问题怎么排查。
> 配套的设计与原理文档见同目录：[《WorkBuddy与国产AI工具接入及DreamSkin背景替换实现方案》](./WorkBuddy与国产AI工具接入及DreamSkin背景替换实现方案.md)。

---

## 目录

1. [支持范围与总体结论](#1-支持范围与总体结论)
2. [为什么主拦截走 PreToolUse（实现原理）](#2-为什么主拦截走-pretooluse实现原理)
3. [第一步：准备包含新代码的 plannotator 二进制（最容易踩的坑）](#3-第一步准备包含新代码的-plannotator-二进制最容易踩的坑)
4. [hooks 安装器命令详解](#4-hooks-安装器命令详解)
5. [各工具分步安装指南](#5-各工具分步安装指南)
6. [日常使用：计划评审与主动审阅](#6-日常使用计划评审与主动审阅)
7. [卸载、备份与数据安全规则](#7-卸载备份与数据安全规则)
8. [配套背景壁纸：DreamSkin 与本地主题包](#8-配套背景壁纸dreamskin-与本地主题包)
9. [国产 AI 使用问题与常见故障排查（FAQ）](#9-国产-ai-使用问题与常见故障排查faq)
10. [代码维护索引](#10-代码维护索引)

---

## 1. 支持范围与总体结论

本分支新增了 4 个 `origin` 标识，分别对应国内主流 AI 编程工具的不同发行版/形态：

| `--origin` 值 | 覆盖的工具与发行版 | 默认配置目录与文件 | 匹配的计划退出工具（`matcher`） | 计划工具名识别集合（忽略大小写） |
|---|---|---|---|---|
| `workbuddy` | WorkBuddy 国内版、WorkBuddy AI 国际版（CodeBuddy 内核桌面版） | `~/.workbuddy/settings.json`、`~/.workbuddy-ai/settings.json` | `ExitPlanMode` | `ExitPlanMode`、`exit_plan_mode` |
| `codebuddy` | CodeBuddy（CLI / IDE） | `~/.codebuddy/settings.json` | `ExitPlanMode` | `ExitPlanMode`、`exit_plan_mode` |
| `qoder` | Qoder 国际版、Qoder CN 国内版 | `~/.qoder/settings.json`、`~/.qoder-cn/settings.json` | `ExitPlanMode\|exit_plan_mode\|plan_exit` | `exitplanmode`、`exit_plan_mode`、`plan_exit` |
| `trae` | Trae IDE（国内版配置目录）与 Trae CLI | IDE：`~/.trae-cn/hooks.json`（另支持 `~/.trae/hooks.json`）<br>CLI：`~/.trae/cli/hooks.json` | IDE/CLI 均写：`ExitPlanMode\|exit_plan_mode` | `exitplanmode`、`exit_plan_mode` |

> 注意：
> - Qoder 官方文档未明确给出退出计划工具的唯一名称，因此安装器把 `ExitPlanMode|exit_plan_mode|plan_exit` 三个常见拼写都写进了正则 `matcher`。如果你的 Qoder 版本用了其他工具名，直接改配置文件里的 `matcher` 正则即可（见 [9.1](#91-装了-hooks-但退出计划时没弹-plannotator)）。
> - Kimi Code、iFlow、通义灵码当前不在自动 hooks 安装范围内。它们或任何支持 Markdown 的工具都可以使用「主动审阅」命令 `plannotator annotate <计划.md>`（见 [6.3](#63-主动审阅任意计划文件--兜底路径)）。

---

## 2. 为什么主拦截走 PreToolUse（实现原理）

所有这 4 个工具都采用 Claude 风格的命令钩子输入格式（JSON 从标准输入传入 `hook_event_name`、`tool_name`、`tool_input`、`session_id`、`transcript_path`、`cwd`、`session` 等），但原生审批钩子的可靠性各不相同。本分支统一以 **`PreToolUse`（写配置）** 作为主拦截点，同时程序本身也兼容手工挂载的 `PermissionRequest` 入参：

1. **WorkBuddy 桌面版的 `PermissionRequest` 命令钩子不可靠**：分析本机 WorkBuddy AI 5.13.4 运行时代码确认，桌面端 `triggerPermissionRequestHook` 只遍历 SDK 回调型 hook（`sdkHooksManager.hookCallbackIds`），会忽略返回值，且 `transcript_path` 为空——写在 `settings.json` 里的命令型 `PermissionRequest` 在这条路径上根本不会被调用。
   而 `PreToolUse` 会在原生确认卡片弹出之前调用 `runPreToolUseDecision` → `executeAndCachePreToolUseHooks`：
   - 返回 `hookSpecificOutput.permissionDecision = "allow"`：跳过原生审批确认卡片，直接进入执行。
   - 返回 `permissionDecision = "deny"` 并附带 `permissionDecisionReason`：阻止本次 `ExitPlanMode` 调用，把修改意见作为拒绝原因送回模型，且模型**仍保留在 Plan 模式**继续修改方案。
2. **Qoder**：官方文档说明当策略强制手动确认时 `PermissionRequest` 可能被跳过，而 `PreToolUse` 仍会执行。
3. **Trae IDE**：没有 `PermissionRequest` 事件；`PreToolUse` 输出 `hookSpecificOutput.permissionDecision`（`allow|deny|ask`）+ `permissionDecisionReason`。注意 Trae 官方规则：**工具手动确认模式优先级高于 hook 的 `allow`**（详见 [9.2](#92-批准了为什么还弹原生确认卡片--两次确认)）。

三条共同的安全与兼容约束：

- **绝不写 `updatedInput`**：WorkBuddy 的 `PreToolUse` 改写参数有 zod schema 校验（`checkHookRewrite`），且其 `ExitPlanMode` schema 只有 `allowedPrompts`，多塞 `plan` 或错误结构会直接触发校验报错。批准时只返回 `permissionDecision: "allow"`。
- **找不到计划就静默放行（fail-open）**：如果配置关闭了计划评审、或当前调用找不到可读的计划内容，进程打印一行 stderr 后直接 `exit(0)`，不会把用户卡死在工具调用上。
- **超时单位为秒，默认 4 天**：`timeout` 写为 `345600`（秒），足够用户在浏览器里慢慢审阅、讨论方案。如果你手动改过 `timeout`，重复安装会保留你改过的数值。

---

## 3. 第一步：准备包含新代码的 plannotator 二进制（最容易踩的坑）

hooks 写入配置文件的命令类似：

```text
"C:\path\to\plannotator.exe" --origin workbuddy
```

也就是说，**真正拦截工具调用的是配置文件里那个路径指向的 exe，不是源码目录**。下面几点非常关键：

### 3.1 不要直接使用官方原版二进制或运行 `plannotator update`

- 本仓库上游（`backnotprop/plannotator`）的官方发行版二进制**不包含**本分支新增的国产工具 `origin` 和壁纸功能。上游官方安装脚本（`scripts/install.ps1`、`install.sh`）下载的是上游 Release 资产，装出来的是原版。
- **不要执行 `plannotator update`**（或 Inbox 里的在线升级），它会把当前 exe 替换成上游官方版本，导致国产工具 hooks 失效（症状见 [9.10](#910-升级后国产工具支持突然消失)）。
- 请使用本分支源码自行编译的二进制，或直接使用本分支打好的 Windows 离线安装包（见 3.2）。

### 3.2 Windows 离线安装包安装方式（推荐）

在仓库最新代码下编译好的离线安装包位于 `dist-release/`（构建方法见《打包与安装指南》或本仓库构建命令）。当前已打好的包为：

- `dist-release/Plannotator-0.29.38-win-x64-offline.zip`
- `dist-release/plannotator-win32-x64.exe`（免安装独立二进制，官方资产命名）

安装步骤：

1. 把 ZIP 解压到一个普通目录。
2. **方式 A（图形终端双击）**：双击解压目录里的 `Install.cmd`。
   默认安装到 `%LOCALAPPDATA%\plannotator\plannotator.exe`，自动校验 SHA-256，并把该目录加到用户 `PATH` 最前面。若目标位置已有旧 exe，会先改名为 `plannotator.old-<时间戳>.exe` 备份再替换。
3. **方式 B（PowerShell 指定参数）**：在解压目录打开 PowerShell：

   ```powershell
   # 安装到默认目录（不改任何 AI 工具的 hooks）
   powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1

   # 安装并给全部国产工具写入 hooks
   powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -InstallHooks

   # 直接覆盖你现有的自定义安装位置，并写入 hooks
   powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -InstallDir "D:\java\plannotator" -InstallHooks
   ```

   `install.ps1` 支持的其他参数：
   - `-NoPathUpdate`：只写文件，不修改用户环境变量 `PATH`。
   - `-HookOrigins "workbuddy,qoder"`：配合 `-InstallHooks` 指定只给哪几个工具装。
   - `-Quiet`：安静输出（供脚本调用）。

### 3.3 验证终端里跑的是不是「新二进制」（重要）

由于本分支没有改 `package.json` 的版本号，**新版旧版的 `--version` 输出可能都是 `plannotator 0.29.38`**。例如某台机器上 `D:\java\plannotator\plannotator.exe` 是 12 月 21 日编译的旧 `0.29.38`，它的版本号和新版完全一样，但运行 `install-hooks` 会提示未知子命令。

用下面两条命令区分新旧：

```powershell
# 查看当前 PATH 会命中哪个 plannotator（第一行最优先）
where.exe plannotator

# 新二进制才有的子命令；旧二进制会报 unknown command / 用法错误
plannotator install-hooks --help
plannotator wallpaper --help
```

如果 `where.exe plannotator` 第一行指向旧目录（例如 `D:\java\plannotator\plannotator.exe`），有两种处理办法（任选其一）：

1. 把新版二进制更新到该旧路径（先备份旧 exe，或让安装器自动备份），然后用 `install-hooks` 重写命令路径。
2. 保留旧目录不动，直接用新二进制的**绝对路径**执行安装，让 hooks 写死指向新 exe：

   ```powershell
   & "C:\Users\Administrator\AppData\Local\plannotator\plannotator.exe" install-hooks --all
   ```

> GUI 客户端（WorkBuddy、Trae IDE、Qoder IDE 等）通常**不继承你在终端里临时改的 `PATH`**，所以 `install-hooks` 会自动把可执行文件的绝对路径写进 `settings.json` / `hooks.json`，不会因为客户端找不到 PATH 而失败。

### 3.4 从源码运行时的注意事项

如果你想直接从源码运行（不编译 exe）：

```bash
# 修改了 UI 后必须按顺序重新打包 HTML，否则 hooks 调起的是旧界面
bun run build:review && bun run build:hook && bun run build:opencode
```

**此时千万不要直接跑 `bun apps/hook/server/index.ts install-hooks --all`**：安装器默认用 `process.execPath` 当 `--binary`，在源码运行下它等于 `bun.exe`，会把 hook 命令写成 `"C:\...\bun.exe" --origin workbuddy`（少了入口脚本参数，无法工作）。

正确做法是显式用 `--binary` 指定编译好的二进制：

```bash
bun apps/hook/server/index.ts install-hooks --all --binary "D:\path\to\plannotator.exe"
```

---

## 4. hooks 安装器命令详解

安装与卸载使用同一组参数：

```text
plannotator install-hooks (--origin <workbuddy|codebuddy|qoder|trae> | --all) [options]
plannotator uninstall-hooks (--origin <workbuddy|codebuddy|qoder|trae> | --all) [options]

Options:
  --binary <path>       写入 hook 命令的可执行文件路径（默认取当前运行进程路径）
  --target <id>         只针对某个具体发行版/目录，可重复传多次：
                        workbuddy, workbuddy-ai, codebuddy, qoder, qoder-cn, trae-ide, trae-cli
  --config-dir <dir>    显式指定一个配置目录，可重复传多次（会额外写入，而不是替代 --origin/--target）
  --help                查看帮助
```

### 4.1 默认目标选择规则（`--origin` / `--all`）

当你按 `--origin` 安装时，安装器**只写磁盘上已经存在的配置目录**，不会为了没安装的工具乱建目录：

- **`workbuddy`**：依次检查 `WORKBUDDY_CONFIG_DIR`（环境变量若已设置）、`~/.workbuddy-ai`、`~/.workbuddy`。存在哪个写哪个（例如只装了国际版就只会写 `~/.workbuddy-ai`）。如果全都不存在，回退写第一个主默认目录 `~/.workbuddy-ai`。
- **`codebuddy`**：依次检查 `CODEBUDDY_CONFIG_DIR`（若设置）、`~/.codebuddy`。都不存在时回退写 `~/.codebuddy`。
- **`qoder`**：检查 `~/.qoder` 与 `~/.qoder-cn`，存在哪个写哪个；都不存在时回退写 `~/.qoder`。
- **`trae`**：检查 `~/.trae-cn`（写 `hooks.json`）、`~/.trae`（写 `hooks.json`，仅目录存在时）、`~/.trae/cli`（写 `hooks.json`，仅目录已存在时自动写）。都不存在时回退写 `~/.trae-cn`。

> **易错提醒：`--config-dir` 与 `--target` 混用会「两边都写」**
> 例如 `plannotator install-hooks --target workbuddy-ai --config-dir D:\test`，会同时写入默认发现的 `workbuddy-ai` 目录和你指定的 `D:\test`，不是二选一。
> `--config-dir` 的 `origin` 取自第一个 `--origin`；没传 `--origin` 时按第一个 `--target` 前缀推断（`qoder*` → `qoder`，`trae*` → `trae`，`codebuddy*` → `codebuddy`，其余 → `workbuddy`）。`origin` 为 `trae` 时写 `hooks.json` 且格式带 `version: 1`，其他写 `settings.json`。

### 4.2 `--target` 精确对照表

| `--target` 值 | 写入的配置文件 | 文件格式 | 配置的 origin | 技能安装位置 |
|---|---|---|---|---|
| `workbuddy` | `~/.workbuddy/settings.json` | `settings` | `workbuddy` | `~/.workbuddy/skills/plannotator-plan-review/SKILL.md` |
| `workbuddy-ai` | `~/.workbuddy-ai/settings.json` | `settings` | `workbuddy` | `~/.workbuddy-ai/skills/plannotator-plan-review/SKILL.md` |
| `codebuddy` | `~/.codebuddy/settings.json` | `settings` | `codebuddy` | `~/.codebuddy/skills/plannotator-plan-review/SKILL.md` |
| `qoder` | `~/.qoder/settings.json` | `settings` | `qoder` | `~/.qoder/skills/plannotator-plan-review/SKILL.md` |
| `qoder-cn` | `~/.qoder-cn/settings.json` | `settings` | `qoder` | `~/.qoder-cn/skills/plannotator-plan-review/SKILL.md` |
| `trae-ide` | `~/.trae-cn/hooks.json` | `hooks-ide`（缺省补 `"version": 1`） | `trae` | `~/.trae-cn/skills/plannotator-plan-review/SKILL.md` |
| `trae-cli` | `~/.trae/cli/hooks.json` | `hooks-cli`（不强制加 `version`） | `trae` | `~/.trae/skills/plannotator-plan-review/SKILL.md` |

### 4.3 写入后的配置文件长什么样

以 WorkBuddy 的 `~/.workbuddy-ai/settings.json` 为例（只展示新增片段，原有字段保留）：

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "ExitPlanMode",
        "hooks": [
          {
            "type": "command",
            "command": "\"C:\\Users\\Administrator\\AppData\\Local\\plannotator\\plannotator.exe\" --origin workbuddy",
            "timeout": 345600
          }
        ]
      }
    ]
  }
}
```

- `matcher` 与 `origin` 对照：
  - `workbuddy`：`matcher: "ExitPlanMode"`，命令尾参 `--origin workbuddy`
  - `codebuddy`：`matcher: "ExitPlanMode"`，命令尾参 `--origin codebuddy`
  - `qoder`：`matcher: "ExitPlanMode|exit_plan_mode|plan_exit"`，命令尾参 `--origin qoder`
  - `trae`：`matcher: "ExitPlanMode|exit_plan_mode"`，命令尾参 `--origin trae`
- Trae IDE 的 `~/.trae-cn/hooks.json` 根结构为 `{ "version": 1, "hooks": { "PreToolUse": [...] } }`（如果原来没有 `version` 字段会自动补 `1`；`settings.json` 和 Trae CLI 的 `hooks.json` 不会主动加 `version`）。
- 如果你希望重新生成受管条目（例如换了一个新的 exe 路径），只要不带自定义子命令或额外参数（例如纯粹的 `"<路径>" --origin workbuddy`），重复运行 `install-hooks` 就会自动把路径更新为新值。

---

## 5. 各工具分步安装指南

### 5.1 WorkBuddy（国内版 `~/.workbuddy` 与 AI 国际版 `~/.workbuddy-ai`）

1. 先确保已安装新版 `plannotator.exe`（见第 3 节）。
2. 关闭正在运行的 WorkBuddy（或准备装完后完全重启它，确保它重新读取 `settings.json`）。
3. 安装 hooks：
   ```powershell
   # 自动给已存在的 ~/.workbuddy-ai 和 ~/.workbuddy 中存在的目录安装
   plannotator install-hooks --origin workbuddy

   # 只装 WorkBuddy AI 国际版：
   plannotator install-hooks --target workbuddy-ai

   # 只装 WorkBuddy 国内版：
   plannotator install-hooks --target workbuddy
   ```
4. 检查输出，确认显示 `Configured ...`（首次写入）或 `Already configured ...`（内容已一致，幂等不重复写）。
5. 如果自定义了 WorkBuddy 配置目录环境变量 `WORKBUDDY_CONFIG_DIR`，安装器也会一并覆盖该目录。
6. 启动 WorkBuddy，在对话中开启 **Plan（计划）模式**，让模型先给一份实现计划。模型调用 `ExitPlanMode` 时会自动打开 Plannotator 评审页。

### 5.2 CodeBuddy（`~/.codebuddy`）

1. 安装 hooks：
   ```powershell
   plannotator install-hooks --origin codebuddy
   # 或显式用绝对路径二进制：
   & "C:\path\to\plannotator.exe" install-hooks --origin codebuddy --binary "C:\path\to\plannotator.exe"
   ```
2. 写入文件：`~/.codebuddy/settings.json`（支持环境变量 `CODEBUDDY_CONFIG_DIR` 指定的额外目录）。
3. 如果电脑上同时有 CodeBuddy 和 WorkBuddy（两者同源），安装器通过显式写入的 `--origin codebuddy` 区分宿主；环境变量自动探测也有防串台保护：当 `WORKBUDDY_SESSION_ID` / `WORKBUDDY_PROJECT_ID` 存在时优先识别为 `workbuddy`，不会误判为 `codebuddy`。

### 5.3 Qoder 国际版（`~/.qoder`）与 Qoder CN（`~/.qoder-cn`）

1. 安装 hooks：
   ```powershell
   # 自动给已存在的国际版 / CN 目录安装
   plannotator install-hooks --origin qoder

   # 只装国际版或 CN 版：
   plannotator install-hooks --target qoder
   plannotator install-hooks --target qoder-cn
   ```
2. 写入文件为 `settings.json` 的 `hooks.PreToolUse`，默认 `matcher` 为 `ExitPlanMode|exit_plan_mode|plan_exit`。
3. 安装后打开对应的 Qoder，开启 Plan 模式运行一次「退出计划」测试。若你的版本退出计划工具名不在上述三个里，按 [9.1](#91-装了-hooks-但退出计划时没弹-plannotator) 调整 `matcher` 并同步在代码支持的工具集合内（见 FAQ 中的处理办法）。

### 5.4 Trae IDE（`~/.trae-cn/hooks.json`，另支持 `~/.trae`）

1. 安装 hooks：
   ```powershell
   # 自动给存在的 ~/.trae-cn 或 ~/.trae 写入 hooks.json（Trae CLI 目录存在也会一并写）
   plannotator install-hooks --origin trae

   # 只给 Trae IDE 安装（不动 Trae CLI）：
   plannotator install-hooks --target trae-ide
   ```
2. 写入文件：`~/.trae-cn/hooks.json`（若不存在 `version` 字段会自动补 `"version": 1`）。
3. **完全退出并重启 Trae IDE** 让 hooks 生效。
4. 在 Plan / 计划相关模式下让模型退出计划。
   - 如果审批通过（`allow`），而 Trae 处于**手动工具确认**模式，Trae 原生确认框仍可能再弹一次——这是 Trae 官方规定的优先级（手动确认模式优先于 hook 的 `allow`），不是故障。
   - 如果你请求修改（`deny`），修改意见会作为 `permissionDecisionReason` 返回模型，模型继续修改计划。

### 5.5 Trae CLI（`~/.trae/cli/hooks.json`，必须手动信任）

Trae CLI 与 IDE 最大的不同是：**新出现或被修改过的 hook 默认不会被信任执行，必须由用户在 TUI 里确认信任。**

1. 安装 hooks（`--target trae-cli` 总是写 `~/.trae/cli/hooks.json`；`--origin trae` 只在 `~/.trae/cli` 目录已存在时才顺带写它）：
   ```powershell
   plannotator install-hooks --target trae-cli
   ```
   安装器会打印明确提示：`IMPORTANT: Trae CLI does not run new hooks until you review and trust them ...`。
2. **在 Trae CLI 的交互界面（TUI）中输入 `/hooks`**，在列表里找到 Plannotator 对应的命令并确认信任（Trust）。
3. 之后每次你修改了 hook 命令路径（比如重跑 `install-hooks --binary ...` 更换了 exe），都需要**重新执行一次 `/hooks` 信任**。
4. 该模式下安装器还会写入主动审阅技能：`~/.trae/skills/plannotator-plan-review/SKILL.md`。

---

## 6. 日常使用：计划评审与主动审阅

### 6.1 标准计划评审闭环（自动触发）

1. 在国产 AI 工具中开启 **Plan 模式**并描述你的需求。
2. 模型整理好方案后调用退出计划工具（如 `ExitPlanMode`）。
3. 宿主执行 `PreToolUse` 钩子 → 调用 `"<plannotator路径>" --origin <宿主>` → Plannotator 在本地启动评审服务并打开浏览器页面（页面左上角/徽标会显示对应宿主 WorkBuddy / CodeBuddy / Qoder / Trae 的颜色标签）。
4. 在浏览器中查看 Markdown 渲染后的计划，可以直接在文字上划线批注、写总体意见。
5. 提交决定：
   - **批准（Approve）**：进程输出
     ```json
     { "hookSpecificOutput": { "hookEventName": "PreToolUse", "permissionDecision": "allow" } }
     ```
     宿主跳过原生确认卡片（受 Trae 手动确认规则限制的除外）开始执行计划。
   - **要求修改（Request changes / 附带批注拒绝）**：进程输出
     ```json
     { "hookSpecificOutput": { "hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": "<整理后的修改意见与批注>" } }
     ```
     模型收到拒绝原因，**停留在 Plan 模式**按意见修改方案；再次 `ExitPlanMode` 时会重新触发新一轮 Plannotator 评审，直到你批准为止。

### 6.2 计划文本从哪里来（为什么有时不会误弹旧计划）

WorkBuddy 等宿主的 `ExitPlanMode` 参数里往往只有 `allowedPrompts`，并没有计划正文。`resolveHostPlan` 按以下优先级多源查找计划：

1. `tool_input.plan` 内联文本。
2. 计划文件路径（相对路径会按事件 `cwd` 解析）：
   - `tool_input.planFilePath` / `tool_input.plan_path`
   - `session.meta.planFilePath` / `session.meta["codebuddy.ai/planFilePath"]`
   - 顶层 `meta.planFilePath` / `meta["codebuddy.ai/planFilePath"]`
   文件必须存在、是 `.md` / `.markdown`、非空且不超过 10 MiB。
3. 元数据内联文本：`session.meta["codebuddy.ai/planContent"]`、`session.meta["codebuddy.ai/plan"]`、顶层 `meta["codebuddy.ai/planContent"]`、`meta["codebuddy.ai/plan"]`。
4. 兜底扫描宿主 `plans/` 目录中**最近 15 分钟内修改**的最新 `.md` / `.markdown` 文件：
   - 目录候选：`WORKBUDDY_CONFIG_DIR/plans`（若有）、`~/.workbuddy-ai/plans`、`~/.workbuddy/plans`；或 `CODEBUDDY_CONFIG_DIR/plans`、`~/.codebuddy/plans`；或 `~/.qoder/plans`、`~/.qoder-cn/plans`；或 `~/.trae-cn/plans`、`~/.trae/plans`。
   - 文件修改时间距当前时间在 `-60s ~ +15min` 内才算新鲜，避免几天前的旧方案被当成新方案弹出来。

全部找不到时：stderr 打印 `No plan content found for <origin> hook event; passing through.`，退出码 `0` 放行，**不弹窗、不拦截**。

### 6.3 主动审阅任意计划文件 / 兜底路径

每个工具安装 hooks 时还会自动安装一个技能 `plannotator-plan-review`（带 `<!-- plannotator-managed -->` 标记），它的内容指导模型：

1. 把当前方案保存为 Markdown 文件。
2. 在前台运行 `"<plannotator路径>" --origin <宿主> annotate <计划文件绝对路径>` 做交互审阅（命令会阻塞直到你批准或提出修改）。
3. 若收到修改意见，修改文件后再次运行该命令；只有审阅者批准后才把方案作为最终版。

你也可以在任何工具（包括 Kimi Code、iFlow、通义灵码等未做专门 hooks 的工具）里手动运行：

```powershell
# 直接批注任意 Markdown 计划文件
plannotator annotate "D:\path\to\plan.md"

# 显式带上宿主来源标识（徽标和提示词更合适）
plannotator --origin workbuddy annotate "D:\path\to\plan.md"
```

### 6.4 临时关闭计划评审拦截

两种方式都会让 hook 分支立即以退出码 `0` 放行（不弹评审页）：

- 在 Plannotator 的 `config.json` 中设置 `"planReview": false`。
- 在环境变量中设置 `PLANNOTATOR_PLAN_REVIEW=false`（也接受 `0`、`off`、`disabled`；设为 `1`/`true`/`on` 则重新开启）。

注意：这个开关是全局的，会影响所有走 `ExitPlanMode` 评审的工具。只是想卸载某一个国产工具的话，请用第 7 节的 `uninstall-hooks` 精确移除对应条目。

---

## 7. 卸载、备份与数据安全规则

### 7.1 卸载命令

```powershell
# 卸载全部国产工具的 hooks
plannotator uninstall-hooks --all

# 只卸载 WorkBuddy 的 hooks
plannotator uninstall-hooks --origin workbuddy

# 只卸载某一个具体配置目录（例如只卸载 WorkBuddy AI 国际版）
plannotator uninstall-hooks --target workbuddy-ai

# 卸载时同样支持 --config-dir 与 --binary 参数（卸载匹配主要看 --origin，与命令里的二进制路径无关）
```

### 7.2 卸载到底删什么、不删什么

卸载器严格区分「受管默认条目」和「用户自己定制的条目」：

- **会删除的 hook**：满足 `type: "command"`，且去掉 `--origin <当前origin>`（支持 `--origin=x` 或 `--origin x`）后，**只剩下一个可执行文件路径**（带双引号、带单引号或不带引号都可以），没有其他子命令或参数。典型如 `"C:\...\plannotator.exe" --origin workbuddy`。
- **绝不会删也不会覆盖的 hook**：
  - 你自己改成带其他子命令的命令，例如 `"...plannotator.exe" --origin workbuddy annotate something.md`；
  - 带有其他自定义 flag 的命令；
  - Orca 等其他第三方工具写入的 hooks（只要 `--origin` 不是对应值，或者根本不是 Plannotator 命令）；
  - 配置文件里除 `hooks.PreToolUse` 受管项以外的所有其他设置字段（权限、模型、主题、MCP 等全部原样保留）。
- **技能卸载保护**：只有当 `<home>/skills/plannotator-plan-review/SKILL.md` 内容里含有标记 `<!-- plannotator-managed -->` 时才会删除；如果你把这份技能改过并删掉了该标记，卸载器会保留它。安装时如果遇到同名但没有标记的文件，也不会覆盖（只打印提示）。

### 7.3 备份、原子写入与拒写保护

- **写前备份**：每次实际改动非空旧文件前，会把修改前内容复制为同目录下的 `<文件名>.plannotator-bak`（例如 `settings.json.plannotator-bak`、`hooks.json.plannotator-bak`）。该备份保留**最近一次改动前**的快照。
- **原子替换**：先写临时文件 `<file>.tmp-<pid>-<timestamp>`，再 `rename` 覆盖目标文件，避免写一半损坏 JSON。
- **幂等**：重复安装时若目标 JSON 内容一致，不执行任何磁盘写入，输出 `Already configured ...`。
- **损坏或格式异常时拒绝写入**：遇到以下情况，安装/卸载会报错（退出码 `1`），并保证**原文件一个字节都不改**：
  - 文件内容不是合法 JSON；
  - 根节点不是 JSON 对象（例如是数组）；
  - `hooks` 字段存在但不是对象；
  - `hooks.PreToolUse` 字段存在但不是数组。
  （例外：0 字节或纯空白的空文件按空配置 `{}` 处理。）

### 7.4 手动从备份恢复

如果你改乱了配置，可以直接在终端恢复最近一次的自动备份：

```powershell
Copy-Item "$env:USERPROFILE\.workbuddy-ai\settings.json.plannotator-bak" "$env:USERPROFILE\.workbuddy-ai\settings.json" -Force
```

---

## 8. 配套背景壁纸：DreamSkin 与本地主题包

背景壁纸作用在 **Plannotator 自己的评审页面**上（计划评审、代码评审、批注页），与宿主工具无关。所有 4 个国产工具调起的计划评审页都会共享这套设置。

### 8.1 默认行为与设置入口

- **默认生效范围**：仅**计划评审页**（`scope: "plan"`）。在设置面板里可以打开「同时应用到代码评审和批注页」切换为 `scope: "all"`。
- **设置入口**：打开 Plannotator 评审页 → **Options / Settings → Theme → Background wallpaper**（中文界面显示为「背景壁纸」区块）。
- 面板内可配置：
  - 显示背景图片开关（关闭后立即移除壁纸图层和所有内联颜色变量，完整恢复原主题）；
  - 同时应用配色开关（`applyPalette`，DreamSkin 包默认开，纯本地图片默认关）；
  - 遮罩浓度（`overlayOpacity`，0～0.85，默认 0.45；`full` 任务模式默认 0.2、`off` 模式 0.6）、面板不透明度（`panelOpacity`，0.2～1，默认 0.88；面板半透明色只在最外层容器绘制一层，内部 diff 层透明，避免多层叠乘遮住壁纸）、图片焦点位置（`focusX` / `focusY`）；
  - 画廊在线浏览、搜索、分页、本机代理缩略图预览；展示作者和许可证信息，非开源/受限许可标注 `Personal use`（仅供个人使用）；
  - 本地上传图片、按绝对路径导入、导入本地 DreamSkin `.zip` 主题包、管理已缓存主题。

### 8.2 壁纸命令行（适合在终端里直接换）

```powershell
# 在线搜索/列出 DreamSkin 画廊（联网请求 api.dreamskin.cc）
plannotator wallpaper list --limit 20
plannotator wallpaper search aurora

# 应用在线主题（下载 ZIP 并严格校验；已经缓存过的主题不会重复联网下载）
plannotator wallpaper apply ver_xxxxxxxx

# 离线导入本地 DreamSkin ZIP 主题包（例如官方导出的主题包）
plannotator wallpaper zip "C:\Users\Administrator\Downloads\taeyeon-0.1.0.zip"

# 导入本地纯图片（PNG / JPEG / WebP，最大 20 MB）
plannotator wallpaper local "D:\images\wallpaper.png"

# 关闭壁纸（恢复原有主题，配色不变）
plannotator wallpaper off

# 从缓存中删除某个已缓存主题（不影响当前正在用的配置会自动关闭对应项）
plannotator wallpaper remove ver_xxxxxxxx
```

### 8.3 壁纸安全与网络注意点

- **离线导入校验**：ZIP 限制压缩包 ≤ 32 MiB、条目 ≤ 32 个、解压总量 ≤ 64 MiB；校验整包及图片 SHA-256，防路径穿越（zip-slip）和符号链接，只接受 PNG/JPEG/WebP 魔数。
- **绝不使用 `theme.css`**：主题包里的 `theme.css` 从不读取、从不落盘、从不注入页面。颜色只从受信任的色值白名单解析（`#rrggbb` hex），文本颜色会做对比度修正（≥ 4.5）。
- **焦点比例兼容**：同时兼容 `theme.json` 里 `0~1` 小数（如 `0.5` 视为 `50%` 居中）和 `0~100` 百分数两种写法。
- **缓存位置与上限**：存放在 Plannotator 数据目录（默认 `~/.plannotator/wallpapers/`，或 `PLANNOTATOR_DATA_DIR/wallpapers`）下，上限 500 MB，超出后按修改时间自动淘汰最旧缓存（保留当前激活项）。
- **代理**：访问 `api.dreamskin.cc` 需要外网环境时，请给**启动评审服务的进程**设置 `HTTPS_PROXY` / `HTTP_PROXY`（例如 `http://127.0.0.1:7897`）。服务端下载器原生支持 HTTPS 代理 CONNECT 和 Basic 认证。壁纸图片通过本机接口 `/api/wallpapers/preview` 和 `/api/wallpapers/file/<id>` 加载，浏览器不跨域直连 DreamSkin。

### 8.4 壁纸透出覆盖范围与行号批注按钮（本轮修复）

- **单层透明渲染原理**：壁纸开启时，`paletteToCssVars` 输出的主题 token 保持实色 hex（保证文字与组件对比度），而半透明面板背景变量 `--pn-wallpaper-panel-bg`（`rgba(..., panelOpacity)`）只画在最外层外壳上；内部代码画布、行、行号槽位、Markdown 正文容器统一使用 `--pn-diff-canvas-bg`（壁纸开启时为 `transparent`）或 `bg-transparent`，避免多层半透明 alpha 相乘把壁纸挡死。
- **已覆盖并实机验证的视图**：
  1. 计划评审页 diff 与 Markdown Source / Read 视图；
  2. 代码评审（`plannotator review`）diff Source 视图；
  3. 代码评审左侧「全部」文件树中点击**未改动文件**打开的整文件视图（`RepoFileView` → `CodeFileView`，底层为 Pierre `<File>` / `CodeFilePopout`）；
  4. `plannotator annotate` 独立 Markdown 批注页的正文纸张（`article.bg-card`）与左右侧栏（`aside.bg-card`），主区域 `main.bg-card` 透明。
- **面板不透明度与吸顶头**：「面板不透明度」支持 **20%～100%** 实时调节（拖动滑块立即更新 `--pn-wallpaper-panel-bg`）；吸顶文件头使用实色 `--pn-diff-header-bg`，避免长代码滚动时文字穿透重叠。
- **行号 `+` 按钮**：Pierre 行号工具按钮 `[data-utility-button]` 的图标 `fill` 原本跟随 `--diffs-bg`，壁纸透明后图标会变隐形（只剩实心蓝块）。现已强制按钮图标 `color` / `fill` 为 `#ffffff` 并带圆角与阴影，点击正常弹出评论框。
- **更换安装包后务必重启进程**：`plannotator.exe` 把 HTML 页面内嵌在二进制里，**仅刷新浏览器标签页仍会连到内存中是旧 HTML 的旧进程**。替换 exe 后请关闭旧的评审/批注终端进程并重新触发评审（确认 `where plannotator` 指向新 exe）。

### 8.5 行内评论弹窗美化与选中文字「快捷批注」

- **行内评论弹窗（CommentPopover）美化**（不影响 Inbox 的 `comment-card` 卡片模式）：
  - 卡片圆角 16px（`rounded-2xl`），多层柔和阴影，边框低饱和（`border-border/60`）；
  - 输入区改为内嵌圆角容器，聚焦时使用低饱和描边与背景提亮（不再有突兀的亮蓝粗框）；
  - 点击右上角 **Expand** 展开为大对话框（`role="dialog"`）后保持同一套圆角、阴影与按钮样式；**Collapse** 可收回原位；所有快捷键（如 Cmd/Ctrl+Enter 保存、Escape 关闭）与原有按钮文本保持不变。
- **选中文字「快捷批注」（Quick annotate）工具条扩展**：
  - 在 Markdown / 计划正文选中一段文字，浮动工具条在原有「复制」「⚡ 快速标签」「👍 看起来不错」「取消」基础上新增星芒图标按钮 **「快捷批注」**（仅主文本选择工具条开启，代码块 hover 工具条不显示）。
  - 点击后打开紧凑菜单（空间不足时自动向上弹出，菜单内按 `Escape` 只关闭菜单并保留选区工具条）：
    - **一键标记（直接生成批注）**：5 个预设标签，点击立即在选区上生成批注并附带发给智能体的处理指令：
      - `🔴 重点修改`（Needs revision）：要求重点修改该处表述或逻辑；
      - `🟡 先与我确认`（Confirm first）：要求智能体修改前先与你确认方案；
      - `📝 补充细节`（Add details）：要求补充实现细节、步骤或边界条件；
      - `✂️ 精简表述`（Make concise）：要求删减冗余、精简措辞；
      - `🔍 核实依据`（Verify source）：要求核实事实依据、引用来源或接口签名。
    - **常用意见（预填到评论框）**：内置 5 句高频评审意见（如「这里表述不够清楚，请补充一个具体例子说明。」等），点击后自动打开评论弹窗并预填文字，可继续编辑后保存。
    - **建议替换文案**：打开评论弹窗并预填「建议修改为：」换行，方便直接续写替代文本。
    - **复制为 Markdown 引用**：将当前选中的原文按行加上 `> ` 前缀复制到系统剪贴板，按钮短暂显示 `Copied!` 后自动收起菜单（选区工具条保持可用）。

---

## 9. 国产 AI 使用问题与常见故障排查（FAQ）

### 9.1 装了 hooks 但退出计划时没弹 Plannotator

按顺序排查：

1. **命令指向的是旧 exe**：用文本编辑器打开对应工具的配置文件（如 `~/.workbuddy-ai/settings.json`），看 `command` 里的 exe 路径。直接运行该路径的 `--version` 和 `install-hooks --help`，确认它是支持 `install-hooks` 的新二进制（旧版 `0.29.38` 不支持，见 [3.3](#33-验证终端里跑的是不是新二进制重要)）。修正方法：用新二进制重跑一次 `install-hooks --binary "<新exe路径>"`。
2. **宿主没重读配置**：完全退出 WorkBuddy / CodeBuddy / Qoder / Trae（包括托盘进程）后重新打开。
3. **Trae CLI 未信任**：进入 TUI 执行 `/hooks`，信任 Plannotator 的命令（见 [5.5](#55-trae-cli-traeclihooksjson必须手动信任)）。
4. **`matcher` 没匹配上实际工具名**：触发时如果 hook 进程 stderr 有内容，可在宿主日志里查看；更直接的验证是手动模拟一次 hook 输入（在 PowerShell 里）：
   ```powershell
   '{"hook_event_name":"PreToolUse","tool_name":"ExitPlanMode","tool_input":{"plan":"# 测试计划\n\n1. 步骤一"},"cwd":"D:\\other\\agent\\plannotator-zh-cn"}' | & "C:\path\to\plannotator.exe" --origin workbuddy
   ```
   如果这样能弹出评审页，说明二进制和评审流程正常，问题在宿主的 `matcher` 或工具名上。
   - Qoder 若用了非默认工具名：先修改 `settings.json` 里的 `matcher` 正则加上该名字；同时注意代码里 `planToolNames` 也会二次校验 `tool_name`（目前仅认 `exitplanmode`、`exit_plan_mode`、`plan_exit`），如果是全新的第 4 种拼写，需要在 `apps/hook/server/hosts/adapters.ts` 的 `HOST_PLAN_SPECS[origin].planToolNames` 中补上并重新构建二进制。
5. **项目级配置覆盖了用户级配置**：如果项目目录下也有 `.workbuddy/settings.json`、`.codebuddy/settings.json` 或 `.qoder/settings.json` 且自定义了 `hooks`，检查是否覆盖了 `PreToolUse` 列表（不同客户端对 `hooks` 的合并策略不同，有的是数组拼接，有的是高优先级覆盖）。必要时用 `--config-dir` 或直接给项目级文件也加上对应 `PreToolUse` 条目。

### 9.2 批准了为什么还弹原生确认卡片 / 两次确认

- **Trae IDE / CLI**：官方规则规定「工具手动确认模式」优先于 hook 返回的 `allow`。如果你希望完全不弹原生确认，可在 Trae 的设置中把工具执行确认策略调整为自动模式（按团队安全要求自行权衡）。
- **WorkBuddy**：若命中宿主自身的 deny/ask 权限规则或 `isPlanModeWrite` 等特殊内部策略，宿主仍会按自身规则处理；普通 `ExitPlanMode` 默认返回 `allow` 即可跳过原生确认卡。
- **你在 hooks 里手动挂了 `PermissionRequest` 而不是 `PreToolUse`**：WorkBuddy 桌面会话的 `PermissionRequest` 命令钩子不会走命令执行路径。请确认 `settings.json` 里挂的是 `PreToolUse`（用安装器装默认就是对的）。

### 9.3 终端里能跑 `plannotator`，但 GUI 客户端里 hook 报错找不到命令

GUI 客户端不继承你终端会话的 `PATH`。不要手写 `"command": "plannotator --origin workbuddy"`，统一使用安装器生成带**双引号和绝对路径**的命令，或显式指定 `--binary`：

```powershell
plannotator install-hooks --origin workbuddy --binary "C:\Users\Administrator\AppData\Local\plannotator\plannotator.exe"
```

### 9.4 控制台看到 `No plan content found for ... hook event; passing through.`

这是正常的保护性放行（退出码 0，不会阻断 AI 执行）：

- 宿主这次退出计划既没有在 `tool_input` 里带 `plan`/`planFilePath`，也没在 `session.meta` 里带计划路径或内容，且候选 `plans/` 目录下 15 分钟内没有新修改的 `.md` 文件。
- 如果你知道宿主的计划保存在非标准路径，可以手动做一次主动审阅：`plannotator --origin <宿主> annotate "<计划文件.md>"`。
- 计划文件超过 10 MiB、为空文件、或扩展名不是 `.md`/`.markdown` 也会被视为不可读而放行。

### 9.5 安装/卸载时报 `is not a JSON object` 或 `PreToolUse is not an array`

配置文件损坏或结构被其他工具改成了非预期格式（例如把 `hooks` 写成了字符串，或 `PreToolUse` 写成了单个对象而非数组）。**此时安装器已经保护性退出，你的原文件没有被改动。** 处理方法：

1. 用 VS Code 等编辑器打开报错的文件，修正 JSON 语法或把 `PreToolUse` 改为数组；
2. 或者直接用最近一次备份恢复（见 [7.4](#74-手动从备份恢复)）；
3. 再重新执行 `install-hooks`。

### 9.6 提示同名技能已存在、未写入技能文件

如果你之前自己创建过 `<home>/skills/plannotator-plan-review/SKILL.md` 且文件里没有 `<!-- plannotator-managed -->` 这一行，安装器为了不覆盖你的劳动成果，会保留它并打印提示。这不影响 hooks 拦截功能；如果希望换成 Plannotator 自带的主动审阅指引，把原文件改名备份后再运行 `install-hooks` 即可。

### 9.7 模型没有按计划修改，而是直接退出了 Plan 模式

- 检查模型回复：当 Plannotator 返回 `deny` 时，修改意见放在 `permissionDecisionReason` 中作为拒绝消息送回。模型一般会据此继续修改计划；如果模型收到拒绝后直接向你解释而不是改计划，你可以在对话框里再补充一句「请按刚才的批注继续修改计划文件，再提交 ExitPlanMode」。
- 确认你没有手工篡改 hook 输出格式（例如多加 `updatedInput` 字段导致 WorkBuddy schema 校验失败）。

### 9.8 壁纸换了没生效或显示位置不对

- 壁纸默认只在**计划评审页**生效：如果你是在 `plannotator review` 打开的代码评审页或 `plannotator annotate` 打开的独立批注页看，需要在 **Settings → Theme → Background wallpaper**（中文：选项 → 设置 → 主题 → 背景壁纸）中勾选「同时应用到代码评审和批注页」（`scope: "all"`）。
- 若勾选了 `scope: "all"` 但打开某些 `.md` 文件后仍是实色底：请确认你运行的是最新编译的 `plannotator.exe`（见 8.4 节，已覆盖 `RepoFileView` 整文件视图、diff Source/Read 视图与独立批注页纸张/侧栏），并且**关闭旧评审进程后重新打开窗口**（仅刷新页面仍会连到旧进程内嵌的旧 HTML）。
- 人物头像/主体偏位时，用设置里的 `focusX` / `focusY` 滑块调整焦点；文字看不清时调低「面板不透明度」或调整「遮罩浓度」。
- 若在线 `search` / `apply` 报网络超时，给进程加 `HTTPS_PROXY` 环境变量，或者改用离线的 `plannotator wallpaper zip ...` 导入本地包。

### 9.9 想彻底回退到没有任何国产 hooks 的状态

```powershell
# 1. 卸载全部国产工具受管 hooks 和受管技能（不动你自己的其他配置）
plannotator uninstall-hooks --all

# 2. 如有个别手改过的命令没被自动清理，打开各 settings.json / hooks.json 手动删除对应 PreToolUse 项即可
```

卸载不会删除 `~/.plannotator` 下的历史评审记录、缓存壁纸或你的主题配置。

### 9.10 升级后国产工具支持突然消失

几乎都是因为执行了 `plannotator update`、Inbox 自动更新或上游官方安装脚本，把本分支定制的 exe 替换成了 `backnotprop` 上游官方二进制。解决方法：重新用本分支的安装包覆盖二进制（参考 [3.2](#32-windows-离线安装包安装方式推荐)），再运行一次 `install-hooks`（如果 exe 路径没变，重装二进制后 hooks 会自动恢复工作；如果路径变了，重跑 `install-hooks --binary "<新路径>"` 更新配置）。

---

## 10. 代码维护索引

方便后续二次开发时快速定位：

| 模块 | 文件位置 | 职责 |
|---|---|---|
| `origin` 注册与徽标 | `packages/core/agents.ts` | `AGENT_CONFIG` 中注册 `workbuddy`、`codebuddy`、`qoder`、`trae` |
| 技能参考与 `PLANNOTATOR_ORIGIN` | `apps/skills/core/plannotator/SKILL.md` | 与 origin 列表一致性测试同步 |
| 提示词工具名映射 | `packages/shared/prompts.ts` | `PLAN_TOOL_NAMES` 中各宿主对应 `ExitPlanMode` |
| 环境变量兜底识别 | `apps/hook/server/detect-origin.ts` | `WORKBUDDY_SESSION_ID` / `WORKBUDDY_PROJECT_ID`、`QODER_PROJECT_DIR`、`CODEBUDDY_SESSION_ID`（排除 WorkBuddy 串台） |
| 计划适配与输出组装 | `apps/hook/server/hosts/adapters.ts` | `HOST_PLAN_SPECS`、工具名集合、`resolveHostPlan` 多源解析、`hostPlanHookOutput` |
| 安装/卸载器与技能 | `apps/hook/server/hosts/installer.ts` | 幂等合并、拒写保护、`.plannotator-bak` 备份、原子写、受管技能标记保护 |
| CLI 主分发与评审分支 | `apps/hook/server/index.ts` | `install-hooks` / `uninstall-hooks` 分发与默认计划评审入口的新宿主页分支 |
| 壁纸配色与校验模型 | `packages/core/wallpaper.ts` | `WallpaperConfig` 清洗、hex 校验、对比度修正、`paletteToCssVars` |
| 壁纸存储与首屏注入 | `packages/shared/wallpaper-store.ts` | 代理下载、严格 ZIP 校验（无 `theme.css`）、本地 ZIP/图片导入、500 MB 缓存、`pageWithWallpaper` |
| 壁纸双服务端路由 | `packages/server/wallpaper-routes.ts`、`apps/pi-extension/server/wallpaper-routes.ts` | Bun 与 Pi 的 REST 路由与同源安全校验（共用 `packages/shared` 逻辑） |
| 前端背景层与画廊面板 | `packages/ui/utils/wallpaper.ts`、`packages/ui/components/wallpaper/WallpaperSection.tsx`、`packages/ui/components/ThemeTab.tsx` | DOM 内联变量管理、画廊/本地导入/滑块设置面板与入口 |
