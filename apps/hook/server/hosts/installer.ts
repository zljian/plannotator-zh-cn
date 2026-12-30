/**
 * Installer / uninstaller for Plannotator's plan hooks on WorkBuddy, CodeBuddy,
 * Qoder and Trae.
 *
 * Follows zcode-install.ts's rules: idempotent, preserves every unrelated key
 * and other tools' hooks (e.g. Orca's hooks already in settings.json), refuses
 * to overwrite a file that is not valid JSON or holds a non-array hook list, and
 * only removes Plannotator's own entries on uninstall. Writes an atomic replace
 * and keeps one `.plannotator-bak` backup of the last pre-change content.
 *
 * Also writes a `plannotator-plan-review` skill under `<home>/skills/` (only when
 * absent or already carrying our marker), giving hosts whose native approval
 * cannot be intercepted (Trae IDE's Plan/Spec review, policy-skipped Qoder
 * PermissionRequest) a reliable "review the plan file with Plannotator first"
 * path. Windows GUI processes do not inherit a shell's PATH, so hook commands
 * and skill snippets embed the absolute binary path.
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { isHostPlanOrigin, hostPlanMatcher, HOST_PLAN_ORIGINS, type HostPlanOrigin } from "./adapters";

export const HOOK_TIMEOUT_SECONDS = 345600; // 4 days, in seconds (hook timeout unit is seconds).
const SKILL_DIR_NAME = "plannotator-plan-review";
const MANAGED_MARKER = "<!-- plannotator-managed -->";
const BACKUP_SUFFIX = ".plannotator-bak";

export type HookFileFormat = "settings" | "hooks-ide" | "hooks-cli";

export interface HookTarget {
  origin: HostPlanOrigin;
  /** Directory holding settings.json or hooks.json. */
  dir: string;
  fileName: "settings.json" | "hooks.json";
  format: HookFileFormat;
  label: string;
  /** Trae CLI is only targeted when its directory already exists (unless explicit). */
  optionalDir?: boolean;
}

export interface InstallDeps {
  homeDir: string;
  env: Record<string, string | undefined>;
  platform: string;
}

function defaultDeps(deps: Partial<InstallDeps> = {}): InstallDeps {
  return { homeDir: deps.homeDir ?? homedir(), env: deps.env ?? process.env, platform: deps.platform ?? process.platform };
}

function quoteCommandPath(binary: string, platform: string): string {
  if (platform === "win32" || binary.includes("\\")) {
    return `"${binary.replace(/"/g, "")}"`;
  }
  return `'${binary.replace(/'/g, `'\\''`)}'`;
}

export function planHookCommandString(binary: string, origin: HostPlanOrigin, platform: string): string {
  return `${quoteCommandPath(binary, platform)} --origin ${origin}`;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** Extract `--origin <value>` from a command string (token or `--origin=value`). */
function originOfCommand(command: unknown): string | undefined {
  if (typeof command !== "string" || !command) return undefined;
  const match = /(?:^|\s)--origin(?:=|\s+)([a-z0-9-]+)(?=\s|$|")/.exec(command);
  return match?.[1];
}

/**
 * Strip the `--origin <origin>` tokens and inspect what remains: our managed
 * command is ONLY the binary path plus that flag (no subcommand or extra flags
 * a person added themselves). A custom command keeps its own meaning and is
 * never touched or duplicated by the installer.
 */
function isBareOriginCommand(command: unknown, origin: HostPlanOrigin): boolean {
  if (typeof command !== "string" || !command) return false;
  const withoutOrigin = command.replace(/(?:^|\s)--origin(?:=|\s+)[a-z0-9-]+(?=\s|$|")/g, " ").trim();
  if (!withoutOrigin) return false;
  const binaryPart = withoutOrigin.startsWith('"') || withoutOrigin.startsWith("'")
    ? (withoutOrigin.match(/^"[^"]+"|^'[^']+'/)?.[0] ?? "")
    : withoutOrigin.split(/\s+/)[0] || "";
  if (!binaryPart) return false;
  const remainder = withoutOrigin.slice(binaryPart.length).trim();
  if (remainder) return false;
  void binaryPart;
  return true;
}

/** True when this hook entry is Plannotator's own default hook for `origin` (bare binary + our `--origin`). */
export function isOurManagedHook(entry: unknown, origin: HostPlanOrigin): boolean {
  const obj = asObject(entry);
  if (!obj || obj.type !== "command") return false;
  return originOfCommand(obj.command) === origin && isBareOriginCommand(obj.command, origin);
}

function readConfigFile(path: string): { config: Record<string, unknown>; before: string } {
  if (!existsSync(path)) return { config: {}, before: "" };
  const before = readFileSync(path, "utf8");
  // An empty (0-byte) file created by the host is treated as empty settings.
  const parsed: unknown = before.trim() === "" ? {} : JSON.parse(before);
  const config = asObject(parsed);
  if (!config) throw new Error(`${path} is not a JSON object; left the file unchanged`);
  return { config, before };
}

function writeConfigAtomic(path: string, config: Record<string, unknown>, before: string): void {
  const after = JSON.stringify(config, null, 2) + "\n";
  if (after === before) return;
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path) && before.trim() !== "") {
    copyFileSync(path, path + BACKUP_SUFFIX);
  }
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, after);
  renameSync(tmp, path);
}

export interface MergeResult {
  changed: boolean;
  notes: string[];
}

export function installHooksInFile(
  target: Pick<HookTarget, "dir" | "fileName" | "format" | "origin">,
  binary: string,
  deps?: Partial<InstallDeps>,
): MergeResult {
  const d = defaultDeps(deps);
  const path = join(target.dir, target.fileName);
  const { config, before } = readConfigFile(path);
  const notes: string[] = [];
  const origin = target.origin;

  const hooks = config.hooks === undefined ? {} : asObject(config.hooks);
  if (!hooks) throw new Error(`${path}: hooks is not a JSON object; left the file unchanged`);
  const preToolUse = hooks.PreToolUse === undefined ? [] : hooks.PreToolUse;
  if (!Array.isArray(preToolUse)) throw new Error(`${path}: hooks.PreToolUse is not an array; left the file unchanged`);

  const nextGroups: unknown[] = [];
  let foundOurs = false;
  let custom = false;
  let savedTimeout: number | undefined;

  for (const group of preToolUse) {
    const groupObj = asObject(group);
    if (!groupObj) {
      nextGroups.push(group);
      continue;
    }
    const groupHooks = groupObj.hooks;
    if (!Array.isArray(groupHooks)) {
      nextGroups.push(group);
      continue;
    }
    const kept: unknown[] = [];
    for (const entry of groupHooks) {
      if (isOurManagedHook(entry, origin)) {
        foundOurs = true;
        const timeout = asObject(entry)?.timeout;
        if (typeof timeout === "number" && savedTimeout === undefined) savedTimeout = timeout;
      } else {
        if (originOfCommand(asObject(entry)?.command) === origin) custom = true;
        kept.push(entry);
      }
    }
    if (kept.length === 0 && groupHooks.length > 0) {
      // Every entry in this group was ours and was just replaced below.
      continue;
    }
    nextGroups.push(kept.length === groupHooks.length ? group : { ...groupObj, hooks: kept });
  }

  if (custom && !foundOurs) {
    notes.push(`${path} already has a customized Plannotator hook for --origin ${origin}; left it unchanged.`);
  } else {
    const command = planHookCommandString(binary, origin, d.platform);
    const timeout = savedTimeout ?? HOOK_TIMEOUT_SECONDS;
    nextGroups.push({ matcher: hostPlanMatcher(origin), hooks: [{ type: "command", command, timeout }] });
  }

  const nextHooks = { ...hooks, PreToolUse: nextGroups };
  const nextConfig: Record<string, unknown> = { ...config, hooks: nextHooks };
  if (target.format === "hooks-ide" && nextConfig.version === undefined) nextConfig.version = 1;

  // Compare through a stable write shape: JSON key order stays stable because
  // spread preserves insertion order, and a repeat install changes nothing.
  const changed = JSON.stringify(nextConfig, null, 2) + "\n" !== before;
  if (changed) writeConfigAtomic(path, nextConfig, before);
  return { changed, notes };
}

export function uninstallHooksFromFile(
  target: Pick<HookTarget, "dir" | "fileName" | "origin">,
  deps?: Partial<InstallDeps>,
): MergeResult {
  const path = join(target.dir, target.fileName);
  if (!existsSync(path)) return { changed: false, notes: [] };
  const { config, before } = readConfigFile(path);
  const notes: string[] = [];
  const hooks = asObject(config.hooks);
  if (!hooks) return { changed: false, notes };
  if (hooks.PreToolUse !== undefined && !Array.isArray(hooks.PreToolUse)) {
    throw new Error(`${path}: hooks.PreToolUse is not an array; left the file unchanged`);
  }
  const preToolUse = (hooks.PreToolUse as unknown[] | undefined) ?? [];
  const nextGroups: unknown[] = [];
  let removed = false;
  for (const group of preToolUse) {
    const groupObj = asObject(group);
    if (!groupObj || !Array.isArray(groupObj.hooks)) {
      nextGroups.push(group);
      continue;
    }
    const kept = groupObj.hooks.filter((entry) => {
      if (isOurManagedHook(entry, target.origin)) {
        removed = true;
        return false;
      }
      return true;
    });
    if (kept.length === 0 && groupObj.hooks.length > 0) continue;
    nextGroups.push(kept.length === groupObj.hooks.length ? group : { ...groupObj, hooks: kept });
  }
  if (!removed) return { changed: false, notes };
  const nextHooks: Record<string, unknown> = { ...hooks };
  if (nextGroups.length > 0 || hooks.PreToolUse !== undefined) nextHooks.PreToolUse = nextGroups;
  const nextConfig = { ...config, hooks: nextHooks };
  writeConfigAtomic(path, nextConfig, before);
  return { changed: true, notes };
}

function skillMarkdown(binary: string, origin: HostPlanOrigin, platform: string): string {
  const quoted = quoteCommandPath(binary, platform);
  return `---
name: ${SKILL_DIR_NAME}
description: Review a plan file interactively with Plannotator before finalizing a plan, and revise it from the reviewer's feedback. Use when the user asks for Plannotator review or when preparing a plan document for approval.
---

${MANAGED_MARKER}
# Plannotator plan review

1. Save the current plan to a Markdown file (or find the active plan file path for this session).
2. Run Plannotator's annotation review on it in the foreground (this blocks until the person approves or requests changes):
   - Command: ${quoted} --origin ${origin} annotate <absolute-path-to-plan.md>
3. If the command returns change requests, revise the plan file to address every point and run the command again.
4. Only present the plan as final once the reviewer approves it without change requests.
`;
}

function installSkill(targetDir: string, binary: string, origin: HostPlanOrigin, platform: string): string | null {
  const skillsDir = join(targetDir, "skills");
  // Only create skills/ where the host home already exists (or inside it once hooks were installed).
  if (!existsSync(targetDir) && !existsSync(skillsDir)) return null;
  const dir = join(skillsDir, SKILL_DIR_NAME);
  const file = join(dir, "SKILL.md");
  if (existsSync(file)) {
    const existing = readFileSync(file, "utf8");
    if (!existing.includes(MANAGED_MARKER)) return `${file} exists and was not written by Plannotator; left it unchanged.`;
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, skillMarkdown(binary, origin, platform));
  return null;
}

function uninstallSkill(targetDir: string): void {
  const dir = join(targetDir, "skills", SKILL_DIR_NAME);
  const file = join(dir, "SKILL.md");
  try {
    if (existsSync(file) && readFileSync(file, "utf8").includes(MANAGED_MARKER)) {
      rmSync(file, { force: true });
      try { rmSync(dir, { recursive: false, force: true }); } catch { /* not empty */ }
    }
  } catch {
    // Leave non-empty directories alone.
  }
}

/** Known named targets (`--target <id>`), for users who want a specific flavor only. */
export function namedTarget(id: string, homeDir: string, env: Record<string, string | undefined>): HookTarget | null {
  switch (id) {
    case "workbuddy": return { origin: "workbuddy", dir: join(homeDir, ".workbuddy"), fileName: "settings.json", format: "settings", label: "WorkBuddy (~/.workbuddy)" };
    case "workbuddy-ai": return { origin: "workbuddy", dir: join(homeDir, ".workbuddy-ai"), fileName: "settings.json", format: "settings", label: "WorkBuddy AI (~/.workbuddy-ai)" };
    case "codebuddy": return { origin: "codebuddy", dir: join(homeDir, ".codebuddy"), fileName: "settings.json", format: "settings", label: "CodeBuddy (~/.codebuddy)" };
    case "qoder": return { origin: "qoder", dir: join(homeDir, ".qoder"), fileName: "settings.json", format: "settings", label: "Qoder (~/.qoder)" };
    case "qoder-cn": return { origin: "qoder", dir: join(homeDir, ".qoder-cn"), fileName: "settings.json", format: "settings", label: "Qoder CN (~/.qoder-cn)" };
    case "trae-ide": return { origin: "trae", dir: join(homeDir, ".trae-cn"), fileName: "hooks.json", format: "hooks-ide", label: "Trae IDE (~/.trae-cn)" };
    case "trae-cli": return { origin: "trae", dir: join(homeDir, ".trae", "cli"), fileName: "hooks.json", format: "hooks-cli", label: "Trae CLI (~/.trae/cli)" };
    default: {
      void env;
      return null;
    }
  }
}

/** Default targets for an origin: existing config homes only (unless none exist yet, then the primary default). */
export function defaultTargetsForOrigin(origin: HostPlanOrigin, deps: Partial<InstallDeps>): HookTarget[] {
  const d = defaultDeps(deps);
  const all: HookTarget[] = [];
  if (origin === "workbuddy") {
    if (d.env.WORKBUDDY_CONFIG_DIR) {
      all.push({ origin: "workbuddy", dir: resolve(d.env.WORKBUDDY_CONFIG_DIR), fileName: "settings.json", format: "settings", label: "WorkBuddy (WORKBUDDY_CONFIG_DIR)" });
    }
    all.push(namedTarget("workbuddy-ai", d.homeDir, d.env)!);
    all.push(namedTarget("workbuddy", d.homeDir, d.env)!);
  } else if (origin === "codebuddy") {
    if (d.env.CODEBUDDY_CONFIG_DIR) {
      all.push({ origin: "codebuddy", dir: resolve(d.env.CODEBUDDY_CONFIG_DIR), fileName: "settings.json", format: "settings", label: "CodeBuddy (CODEBUDDY_CONFIG_DIR)" });
    }
    all.push(namedTarget("codebuddy", d.homeDir, d.env)!);
  } else if (origin === "qoder") {
    all.push(namedTarget("qoder", d.homeDir, d.env)!, namedTarget("qoder-cn", d.homeDir, d.env)!);
  } else {
    all.push(
      namedTarget("trae-ide", d.homeDir, d.env)!,
      { ...namedTarget("trae-ide", d.homeDir, d.env)!, dir: join(d.homeDir, ".trae"), label: "Trae IDE (~/.trae)" },
      { ...namedTarget("trae-cli", d.homeDir, d.env)!, optionalDir: true },
    );
  }
  const dedup = new Map<string, HookTarget>();
  for (const t of all) if (!dedup.has(t.dir)) dedup.set(t.dir, t);
  const list = [...dedup.values()];
  const existing = list.filter((t) => !t.optionalDir && (existsSync(t.dir) || existsSync(join(t.dir, t.fileName))) || (t.optionalDir && existsSync(t.dir)));
  if (existing.length > 0) return existing;
  // Nothing exists on disk yet: use the primary directory so an explicit install still works.
  return list.filter((t) => !t.optionalDir).slice(0, 1);
}

const USAGE = `Usage:
  plannotator install-hooks (--origin <workbuddy|codebuddy|qoder|trae> | --all) [options]
  plannotator uninstall-hooks (--origin <workbuddy|codebuddy|qoder|trae> | --all) [options]

Options:
  --binary <path>       Plannotator executable absolute path (default: this executable)
  --target <id>         Specific flavor only (repeatable): workbuddy, workbuddy-ai, codebuddy,
                        qoder, qoder-cn, trae-ide, trae-cli
  --config-dir <dir>    Write to an explicit directory (repeatable; overrides home discovery)
  --help                Show this help

Notes:
  - Hooks run on PreToolUse (ExitPlanMode), where approve/deny reach the model reliably.
  - A plannotator-plan-review skill is also installed for active plan-file review.
  - Trae CLI requires reviewing and trusting the hook in /hooks before it will run.
  - Existing hooks from other tools and custom settings are preserved; one backup is kept at <file>.plannotator-bak.
`;

interface CliOptions {
  origins: HostPlanOrigin[];
  all: boolean;
  targets: string[];
  configDirs: string[];
  binary?: string;
}

function parseCli(argv: string[]): CliOptions | string {
  const out: CliOptions = { origins: [], all: false, targets: [], configDirs: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (a === "--all") { out.all = true; continue; }
    if (a === "--origin" || a === "--target" || a === "--config-dir" || a === "--binary") {
      const v = argv[i + 1];
      if (!v || v.startsWith("--")) return `Missing value for ${a}`;
      i += 1;
      if (a === "--origin") {
        if (!isHostPlanOrigin(v)) return `Unsupported --origin ${v} (expected ${HOST_PLAN_ORIGINS.join(", ")})`;
        out.origins.push(v);
      } else if (a === "--target") out.targets.push(v);
      else if (a === "--config-dir") out.configDirs.push(v);
      else out.binary = v;
      continue;
    }
    return `Unexpected argument: ${a}`;
  }
  if (!out.all && out.origins.length === 0 && out.targets.length === 0 && out.configDirs.length === 0) {
    return "Pass --origin <host>, --target <id>, --config-dir <dir>, or --all";
  }
  return out;
}

function resolveBinary(explicit?: string): string {
  if (explicit) return resolve(explicit);
  return process.execPath;
}

/** Returns process exit code. Pure fs effects confined to resolved target dirs. */
export function runHostHooksCommand(
  mode: "install" | "uninstall",
  argv: string[],
  deps: Partial<InstallDeps> = {},
): number {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  const parsed = parseCli(argv);
  if (typeof parsed === "string") {
    console.error(`install-hooks: ${parsed}`);
    return 1;
  }
  const d = defaultDeps(deps);
  const binary = resolveBinary(parsed.binary);

  let targets: HookTarget[] = [];
  for (const origin of (parsed.all ? [...HOST_PLAN_ORIGINS] : parsed.origins)) {
    targets.push(...defaultTargetsForOrigin(origin, d));
  }
  for (const id of parsed.targets) {
    const t = namedTarget(id, d.homeDir, d.env);
    if (!t) {
      console.error(`install-hooks: unknown --target ${id}`);
      return 1;
    }
    targets.push(t);
  }
  for (const dir of parsed.configDirs) {
    const origin: HostPlanOrigin = parsed.origins[0] ?? (parsed.targets[0]?.startsWith("qoder") ? "qoder" : parsed.targets[0]?.startsWith("trae") ? "trae" : parsed.targets[0]?.startsWith("codebuddy") ? "codebuddy" : "workbuddy");
    const format: HookFileFormat = origin === "trae" ? "hooks-ide" : "settings";
    targets.push({ origin, dir: resolve(dir), fileName: format === "settings" ? "settings.json" : "hooks.json", format, label: dir });
  }
  const dedup = new Map<string, HookTarget>();
  for (const t of targets) dedup.set(`${t.origin}::${t.dir}`, t);

  let failed = false;
  for (const target of dedup.values()) {
    try {
      if (mode === "install") {
        const result = installHooksInFile(target, binary, d);
        for (const note of result.notes) console.log(`  ${note}`);
        const skillHome = target.format === "hooks-cli" ? dirname(target.dir) : target.dir;
        const note = installSkill(skillHome, binary, target.origin, d.platform);
        if (note) console.log(`  ${note}`);
        console.log(`${result.changed ? "Configured" : "Already configured"} ${target.label} (${join(target.dir, target.fileName)}).`);
        if (target.format === "hooks-cli") {
          console.log(`  IMPORTANT: Trae CLI does not run new hooks until you review and trust them — run /hooks in Trae CLI and trust Plannotator's hook.`);
        }
      } else {
        const result = uninstallHooksFromFile(target, d);
        uninstallSkill(target.format === "hooks-cli" ? dirname(target.dir) : target.dir);
        console.log(`${result.changed ? "Removed Plannotator hooks from" : "No Plannotator hooks in"} ${target.label} (${join(target.dir, target.fileName)}).`);
      }
    } catch (error) {
      failed = true;
      console.error(`install-hooks: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return failed ? 1 : 0;
}
