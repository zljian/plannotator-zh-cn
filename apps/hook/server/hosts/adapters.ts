/**
 * Plan hook adapters for WorkBuddy, CodeBuddy, Qoder and Trae.
 *
 * All four speak the Claude-style hook payload (`hook_event_name`,
 * `tool_name`, `tool_input`, `session_id`, `transcript_path`, `cwd`) and accept
 * PreToolUse `hookSpecificOutput.permissionDecision` / PermissionRequest
 * `hookSpecificOutput.decision` JSON on stdout.
 *
 * PreToolUse is preferred for all four (and is what the installer writes):
 * - WorkBuddy's own toolPermissionService (`runPreToolUseDecision`) runs command
 *   PreToolUse hooks before the native approval prompt: `deny` rejects the tool
 *   call and hands `permissionDecisionReason` back to the model in plan mode;
 *   `allow` skips the native confirmation card. Its PermissionRequest hook
 *   on desktop sessions can also run through a callback-only path
 *   (`triggerPermissionRequestHook`) that never invokes command hooks.
 * - Qoder's docs note PermissionRequest is skipped when policy forces manual
 *   confirmation; PreToolUse still runs.
 * - Trae IDE has no PermissionRequest event at all.
 *
 * Plan text is NOT in WorkBuddy's `tool_input` (its ExitPlanMode schema only has
 * `allowedPrompts`); it lives in the plan file under `<home>/plans/*.md` named by
 * `session.meta.planFilePath` (or ACP meta `codebuddy.ai/planContent`). Never add
 * a `plan` field to `updatedInput`: ExitPlanMode's zod schema would reject it.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { composePlanDeniedMessage, getPlanToolName } from "@plannotator/shared/prompts";
import type { PromptRuntime } from "@plannotator/shared/config";

export const HOST_PLAN_ORIGINS = ["workbuddy", "codebuddy", "qoder", "trae"] as const;
export type HostPlanOrigin = (typeof HOST_PLAN_ORIGINS)[number];

const MAX_PLAN_FILE_BYTES = 10 * 1024 * 1024;
const RECENT_PLAN_WINDOW_MS = 15 * 60 * 1000;

export function isHostPlanOrigin(value: unknown): value is HostPlanOrigin {
  return typeof value === "string" && (HOST_PLAN_ORIGINS as readonly string[]).includes(value);
}

export interface ResolvedHostPlan {
  plan: string;
  planFilePath?: string;
  source: "tool_input" | "plan-file" | "meta-content" | "recent-plans-dir";
}

export interface ResolveHostPlanDeps {
  env: Record<string, string | undefined>;
  now: number;
  homeDir: string;
}

export interface HostPlanDecision {
  approved: boolean;
  feedback?: string;
  answersOnly?: boolean;
  toHostDialog?: boolean;
}

interface HostPlanSpec {
  origin: HostPlanOrigin;
  promptRuntime: PromptRuntime;
  /** Lower-case tool names this host uses to exit plan mode. */
  planToolNames: ReadonlySet<string>;
  /** Regex used as the hook matcher in settings/hooks JSON. */
  matcher: string;
}

export const HOST_PLAN_SPECS: Record<HostPlanOrigin, HostPlanSpec> = {
  workbuddy: {
    origin: "workbuddy",
    promptRuntime: "workbuddy",
    planToolNames: new Set(["exitplanmode", "exit_plan_mode"]),
    matcher: "ExitPlanMode",
  },
  codebuddy: {
    origin: "codebuddy",
    promptRuntime: "codebuddy",
    planToolNames: new Set(["exitplanmode", "exit_plan_mode"]),
    matcher: "ExitPlanMode",
  },
  qoder: {
    origin: "qoder",
    promptRuntime: "qoder",
    // Qoder's docs do not name its exit-plan tool; accept the known spellings.
    planToolNames: new Set(["exitplanmode", "exit_plan_mode", "plan_exit"]),
    matcher: "ExitPlanMode|exit_plan_mode|plan_exit",
  },
  trae: {
    origin: "trae",
    promptRuntime: "trae",
    planToolNames: new Set(["exitplanmode", "exit_plan_mode"]),
    matcher: "ExitPlanMode|exit_plan_mode",
  },
};

export function hostPlanMatcher(origin: HostPlanOrigin): string {
  return HOST_PLAN_SPECS[origin].matcher;
}

/** True when this payload is a plan-exit call for `origin` on PreToolUse or PermissionRequest. */
export function isHostPlanToolEvent(origin: HostPlanOrigin, event: Record<string, unknown> | null | undefined): boolean {
  if (!event || typeof event !== "object") return false;
  const name = event.hook_event_name;
  if (name !== "PreToolUse" && name !== "PermissionRequest") return false;
  if (typeof event.tool_name !== "string") return false;
  return HOST_PLAN_SPECS[origin].planToolNames.has(event.tool_name.toLowerCase());
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function readPlanFile(filePath: string, cwd?: string): { plan: string; path: string } | undefined {
  if (filePath.includes("\0")) return undefined;
  const resolved = isAbsolute(filePath) ? filePath : resolve(cwd || process.cwd(), filePath);
  if (!/\.(md|markdown)$/i.test(resolved)) return undefined;
  try {
    if (!existsSync(resolved)) return undefined;
    const stat = statSync(resolved);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_PLAN_FILE_BYTES) return undefined;
    const plan = readFileSync(resolved, "utf8");
    return plan.trim() ? { plan, path: resolved } : undefined;
  } catch {
    return undefined;
  }
}

/** Candidate `<config home>` directories whose `plans/` subfolder may hold this host's plan files. */
function candidatePlanDirs(origin: HostPlanOrigin, env: Record<string, string | undefined>, homeDir: string): string[] {
  const dirs: string[] = [];
  if (origin === "workbuddy") {
    const configured = nonEmpty(env.WORKBUDDY_CONFIG_DIR);
    if (configured) dirs.push(configured);
    dirs.push(join(homeDir, ".workbuddy-ai"), join(homeDir, ".workbuddy"));
  } else if (origin === "codebuddy") {
    const configured = nonEmpty(env.CODEBUDDY_CONFIG_DIR);
    if (configured) dirs.push(configured);
    dirs.push(join(homeDir, ".codebuddy"));
  } else if (origin === "qoder") {
    dirs.push(join(homeDir, ".qoder"), join(homeDir, ".qoder-cn"));
  } else {
    dirs.push(join(homeDir, ".trae-cn"), join(homeDir, ".trae"));
  }
  return dirs.map((dir) => join(dir, "plans"));
}

/**
 * Plan text for a WorkBuddy/CodeBuddy/Qoder/Trae plan-exit hook event, resolved
 * in priority order: inline tool_input.plan → planFilePath in tool_input or
 * session.meta (WorkBuddy `PlanStorageService`) → inline content in meta →
 * a plan file written in the last 15 minutes under the host's `plans/` folder.
 */
export function resolveHostPlan(
  origin: HostPlanOrigin,
  event: Record<string, unknown>,
  deps: Partial<ResolveHostPlanDeps> = {},
): ResolvedHostPlan | null {
  const fullDeps: ResolveHostPlanDeps = { env: deps.env ?? process.env, now: deps.now ?? Date.now(), homeDir: deps.homeDir ?? homedir() };
  const cwd = nonEmpty(event.cwd);
  const toolInput = asRecord(event.tool_input);
  const session = asRecord(event.session);
  const sessionMeta = asRecord(session?.meta);
  const meta = asRecord(event.meta);

  const inline = nonEmpty(toolInput?.plan);
  if (inline) return { plan: inline, source: "tool_input" };

  const filePath =
    nonEmpty(toolInput?.planFilePath) ||
    nonEmpty(toolInput?.plan_path) ||
    nonEmpty(sessionMeta?.planFilePath) ||
    nonEmpty(sessionMeta?.["codebuddy.ai/planFilePath"]) ||
    nonEmpty(meta?.planFilePath) ||
    nonEmpty(meta?.["codebuddy.ai/planFilePath"]);
  if (filePath) {
    const fromFile = readPlanFile(filePath, cwd);
    if (fromFile) return { plan: fromFile.plan, planFilePath: fromFile.path, source: "plan-file" };
  }

  const metaContent =
    nonEmpty(sessionMeta?.["codebuddy.ai/planContent"]) ||
    nonEmpty(sessionMeta?.["codebuddy.ai/plan"]) ||
    nonEmpty(meta?.["codebuddy.ai/planContent"]) ||
    nonEmpty(meta?.["codebuddy.ai/plan"]);
  if (metaContent) return { plan: metaContent, source: "meta-content" };

  // Last resort: a fresh .md in <config home>/plans. Never pick an old plan from
  // a previous day, so a stale file cannot pass review as the new one.
  let best: { path: string; mtimeMs: number } | undefined;
  for (const dir of candidatePlanDirs(origin, fullDeps.env, fullDeps.homeDir)) {
    try {
      if (!existsSync(dir)) continue;
      for (const name of readdirSync(dir)) {
        if (!/\.(md|markdown)$/i.test(name)) continue;
        const file = join(dir, name);
        try {
          const stat = statSync(file);
          if (!stat.isFile() || stat.size === 0 || stat.size > MAX_PLAN_FILE_BYTES) continue;
          const age = fullDeps.now - stat.mtimeMs;
          if (age < -60_000 || age > RECENT_PLAN_WINDOW_MS) continue;
          if (!best || stat.mtimeMs > best.mtimeMs) best = { path: file, mtimeMs: stat.mtimeMs };
        } catch {
          // Ignore a file disappearing mid-scan.
        }
      }
    } catch {
      // Ignore an unreadable directory.
    }
  }
  if (best) {
    const fromFile = readPlanFile(best.path);
    if (fromFile) return { plan: fromFile.plan, planFilePath: fromFile.path, source: "recent-plans-dir" };
  }
  return null;
}

/**
 * Hook stdout for a review decision. `PreToolUse` output never carries
 * `updatedInput` or `updatedPermissions` (Claude-only fields, and ExitPlanMode's
 * strict schema in WorkBuddy only accepts `allowedPrompts`). Approval notes are
 * not sent on allow because none of the four tools' PreToolUse/PermissionRequest
 * allow shapes delivers a reviewer note back to the model reliably.
 */
export function hostPlanHookOutput(origin: HostPlanOrigin, event: Record<string, unknown>, result: HostPlanDecision): string {
  const runtime = HOST_PLAN_SPECS[origin].promptRuntime;
  const eventName = event.hook_event_name === "PermissionRequest" ? "PermissionRequest" : "PreToolUse";
  if (result.approved) {
    if (eventName === "PermissionRequest") {
      return JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } });
    }
    return JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } });
  }

  const message = composePlanDeniedMessage(runtime, undefined, {
    toolName: typeof event.tool_name === "string" && event.tool_name ? event.tool_name : getPlanToolName(runtime),
    planFileRule: "",
    feedback: result.feedback || "Plan changes requested",
  }, { answersOnly: result.answersOnly });

  if (eventName === "PermissionRequest") {
    return JSON.stringify({
      hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message } },
    });
  }
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: message,
    },
  });
}
