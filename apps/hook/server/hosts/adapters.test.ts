import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  hostPlanHookOutput,
  HOST_PLAN_SPECS,
  isHostPlanOrigin,
  isHostPlanToolEvent,
  resolveHostPlan,
} from "./adapters";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pn-host-adapters-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("host plan adapters", () => {
  test("recognises origins and plan tool events on PreToolUse and PermissionRequest only", () => {
    expect(isHostPlanOrigin("workbuddy")).toBe(true);
    expect(isHostPlanOrigin("claude-code")).toBe(false);
    expect(isHostPlanToolEvent("workbuddy", { hook_event_name: "PreToolUse", tool_name: "ExitPlanMode" })).toBe(true);
    expect(isHostPlanToolEvent("workbuddy", { hook_event_name: "PermissionRequest", tool_name: "exit_plan_mode" })).toBe(true);
    expect(isHostPlanToolEvent("workbuddy", { hook_event_name: "PostToolUse", tool_name: "ExitPlanMode" })).toBe(false);
    expect(isHostPlanToolEvent("workbuddy", { hook_event_name: "PreToolUse", tool_name: "Write" })).toBe(false);
    expect(isHostPlanToolEvent("qoder", { hook_event_name: "PreToolUse", tool_name: "plan_exit" })).toBe(true);
    for (const origin of ["workbuddy", "codebuddy", "qoder", "trae"] as const) {
      expect(new RegExp(HOST_PLAN_SPECS[origin].matcher).test("ExitPlanMode")).toBe(true);
    }
  });

  test("resolves plan in priority order: tool_input.plan > plan file > meta content > fresh plans dir", () => {
    const planFile = join(root, "plan.md");
    writeFileSync(planFile, "# From file\n");
    const event = {
      cwd: root,
      tool_input: { plan: "# Inline", planFilePath: planFile },
      session: { meta: { planFilePath: planFile, "codebuddy.ai/planContent": "# Meta content" } },
    };
    expect(resolveHostPlan("workbuddy", event)?.source).toBe("tool_input");
    expect(resolveHostPlan("workbuddy", event)?.plan).toBe("# Inline");

    const noInline = { ...event, tool_input: { planFilePath: planFile } };
    const fromFile = resolveHostPlan("workbuddy", noInline);
    expect(fromFile?.source).toBe("plan-file");
    expect(fromFile?.plan).toContain("From file");

    const noFile = { ...event, tool_input: {}, session: { meta: { planFilePath: join(root, "missing.md"), "codebuddy.ai/planContent": "# Meta content" } } };
    const fromMeta = resolveHostPlan("workbuddy", noFile);
    expect(fromMeta?.source).toBe("meta-content");
    expect(fromMeta?.plan).toBe("# Meta content");
  });

  test("finds WorkBuddy planFilePath in session.meta and falls back to a recent plans/*.md only", () => {
    const wbHome = join(root, ".workbuddy-ai");
    const planDir = join(wbHome, "plans");
    mkdirSync(planDir, { recursive: true });
    const planFile = join(planDir, "active-plan.md");
    writeFileSync(planFile, "# WorkBuddy plan file");
    const event = { cwd: root, tool_input: {}, session: { meta: { planFilePath: planFile } } };
    expect(resolveHostPlan("workbuddy", event, { homeDir: root, env: {} })?.plan).toBe("# WorkBuddy plan file");

    const fallback = resolveHostPlan("workbuddy", { cwd: root, tool_input: {} }, { homeDir: root, env: {} });
    expect(fallback?.source).toBe("recent-plans-dir");

    // Old plans (hours ago) must not be picked up for a new review.
    const old = new Date(Date.now() - 3 * 60 * 60 * 1000);
    utimesSync(planFile, old, old);
    expect(resolveHostPlan("workbuddy", { cwd: root, tool_input: {} }, { homeDir: root, env: {} })).toBeNull();
  });

  test("rejects non-markdown and non-existent file paths, preferring meta content fallback", () => {
    const txt = join(root, "plan.txt");
    writeFileSync(txt, "not markdown");
    const res = resolveHostPlan("qoder", { cwd: root, tool_input: { planFilePath: txt } });
    expect(res).toBeNull();
  });

  test("PreToolUse and PermissionRequest outputs never carry updatedInput or updatedPermissions", () => {
    for (const eventName of ["PreToolUse", "PermissionRequest"] as const) {
      const ev = { hook_event_name: eventName, tool_name: "ExitPlanMode" };
      const allow = JSON.parse(hostPlanHookOutput("workbuddy", ev, { approved: true, feedback: "lgtm" }));
      expect(allow.hookSpecificOutput.hookEventName).toBe(eventName);
      expect(JSON.stringify(allow)).not.toContain("updatedInput");
      expect(JSON.stringify(allow)).not.toContain("updatedPermissions");

      const deny = JSON.parse(hostPlanHookOutput("workbuddy", ev, { approved: false, feedback: "Add tests" }));
      const decision = eventName === "PreToolUse" ? deny.hookSpecificOutput.permissionDecision : deny.hookSpecificOutput.decision.behavior;
      expect(decision).toBe("deny");
      const reason = eventName === "PreToolUse" ? deny.hookSpecificOutput.permissionDecisionReason : deny.hookSpecificOutput.decision.message;
      expect(reason).toContain("Add tests");
      expect(JSON.stringify(deny)).not.toContain("updatedInput");
    }
  });
});
