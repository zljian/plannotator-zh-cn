import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HOOK_TIMEOUT_SECONDS,
  installHooksInFile,
  isOurManagedHook,
  namedTarget,
  runHostHooksCommand,
  uninstallHooksFromFile,
} from "./installer";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "pn-host-installer-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const deps = { homeDir: "", env: {}, platform: "linux" };

function wbTarget() {
  return namedTarget("workbuddy", home, {})!;
}

describe("host hooks installer", () => {
  test("merges PreToolUse without touching other hooks (Orca) and is idempotent on reinstall", () => {
    const target = wbTarget();
    mkdirSync(target.dir, { recursive: true });
    const file = join(target.dir, "settings.json");
    const existing = {
      env: { SOME: "1" },
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [{ type: "command", command: "orca-hook check", timeout: 10 }] },
        ],
        PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "keep-me", timeout: 5 }] }],
      },
    };
    writeFileSync(file, JSON.stringify(existing, null, 2));

    const first = installHooksInFile(target, "/opt/pn/plannotator", { ...deps, homeDir: home });
    expect(first.changed).toBe(true);
    const afterFirst = readFileSync(file, "utf8");
    expect(existsSync(`${file}.plannotator-bak`)).toBe(true);
    expect(readFileSync(`${file}.plannotator-bak`, "utf8")).toContain("orca-hook check");

    const second = installHooksInFile(target, "/opt/pn/plannotator", { ...deps, homeDir: home });
    expect(second.changed).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(afterFirst);

    const parsed = JSON.parse(afterFirst);
    expect(parsed.env).toEqual({ SOME: "1" });
    expect(parsed.hooks.PostToolUse).toHaveLength(1);
    const pre = parsed.hooks.PreToolUse;
    expect(JSON.stringify(pre)).toContain("orca-hook check");
    const ours = pre.flatMap((g: { hooks: unknown[] }) => g.hooks).filter((h) => isOurManagedHook(h, "workbuddy"));
    expect(ours).toHaveLength(1);
    expect(ours[0].timeout).toBe(HOOK_TIMEOUT_SECONDS);

    // Uninstall removes ONLY ours and leaves Orca's group intact.
    const removed = uninstallHooksFromFile(target, { ...deps, homeDir: home });
    expect(removed.changed).toBe(true);
    const un = JSON.parse(readFileSync(file, "utf8"));
    expect(un.hooks.PreToolUse).toHaveLength(1);
    expect(un.hooks.PreToolUse[0].hooks[0].command).toBe("orca-hook check");
    expect(un.hooks.PostToolUse[0].hooks[0].command).toBe("keep-me");
  });

  test("refuses to overwrite corrupt JSON or non-array PreToolUse, leaving bytes unchanged", () => {
    const target = wbTarget();
    mkdirSync(target.dir, { recursive: true });
    const file = join(target.dir, "settings.json");
    writeFileSync(file, "{ broken json");
    expect(() => installHooksInFile(target, "/bin/pn", deps)).toThrow();
    expect(readFileSync(file, "utf8")).toBe("{ broken json");
    expect(existsSync(`${file}.plannotator-bak`)).toBe(false);

    const nonArray = JSON.stringify({ hooks: { PreToolUse: { matcher: "x" } } });
    writeFileSync(file, nonArray);
    expect(() => installHooksInFile(target, "/bin/pn", deps)).toThrow();
    expect(readFileSync(file, "utf8")).toBe(nonArray);
  });

  test("never overwrites or duplicates a customized command carrying --origin workbuddy", () => {
    const target = wbTarget();
    mkdirSync(target.dir, { recursive: true });
    const file = join(target.dir, "settings.json");
    writeFileSync(file, JSON.stringify({
      hooks: { PreToolUse: [{ matcher: "ExitPlanMode", hooks: [{ type: "command", command: "'/usr/bin/node' '/opt/custom.js' --origin workbuddy --flag", timeout: 30 }] }] },
    }));
    const res = installHooksInFile(target, "/bin/pn", deps);
    expect(res.notes.join(" ")).toContain("customized");
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    expect(parsed.hooks.PreToolUse).toHaveLength(1);
    expect(parsed.hooks.PreToolUse[0].hooks[0].timeout).toBe(30);
  });

  test("recognises managed hooks with single- or double-quoted binary paths containing spaces", () => {
    expect(isOurManagedHook({ type: "command", command: "'/Users/a b/plannotator' --origin workbuddy" }, "workbuddy")).toBe(true);
    expect(isOurManagedHook({ type: "command", command: '"D:\\Tools\\Plannotator bin\\plannotator.exe" --origin workbuddy' }, "workbuddy")).toBe(true);
    expect(isOurManagedHook({ type: "command", command: "'/Users/a b/plannotator' --origin workbuddy review" }, "workbuddy")).toBe(false);
  });

  test("Trae IDE adds version 1, Trae CLI leaves version unset and prints /hooks trust guidance", () => {
    const ide = namedTarget("trae-ide", home, {})!;
    mkdirSync(ide.dir, { recursive: true });
    installHooksInFile(ide, "/bin/pn", deps);
    const ideCfg = JSON.parse(readFileSync(join(ide.dir, "hooks.json"), "utf8"));
    expect(ideCfg.version).toBe(1);

    const cli = namedTarget("trae-cli", home, {})!;
    mkdirSync(cli.dir, { recursive: true });
    installHooksInFile(cli, "/bin/pn", deps);
    const cliCfg = JSON.parse(readFileSync(join(cli.dir, "hooks.json"), "utf8"));
    expect("version" in cliCfg).toBe(false);

    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
    try {
      const code = runHostHooksCommand("install", ["--target", "trae-cli", "--binary", "/bin/pn"], { homeDir: home, env: {}, platform: "linux" });
      expect(code).toBe(0);
    } finally {
      console.log = origLog;
    }
    expect(logs.join("\n")).toContain("/hooks");
    expect(logs.join("\n")).toContain("trust");
  });

  test("runHostHooksCommand installs/removes the marked skill and never touches a user's own same-name skill", () => {
    const wbDir = join(home, ".workbuddy");
    const skillDir = join(wbDir, "skills", "plannotator-plan-review");
    mkdirSync(skillDir, { recursive: true });
    const skillFile = join(skillDir, "SKILL.md");
    writeFileSync(skillFile, "user's own skill without marker\n");

    const opts = { homeDir: home, env: {}, platform: "linux" };
    expect(runHostHooksCommand("install", ["--target", "workbuddy", "--binary", "/bin/pn"], opts)).toBe(0);
    expect(readFileSync(skillFile, "utf8")).toBe("user's own skill without marker\n");
    expect(runHostHooksCommand("uninstall", ["--target", "workbuddy"], opts)).toBe(0);
    expect(existsSync(skillFile)).toBe(true);

    rmSync(skillFile);
    expect(runHostHooksCommand("install", ["--target", "workbuddy", "--binary", "/bin/pn"], opts)).toBe(0);
    expect(readFileSync(skillFile, "utf8")).toContain("plannotator-managed");
    expect(readFileSync(skillFile, "utf8")).toContain("annotate");
    expect(runHostHooksCommand("uninstall", ["--target", "workbuddy"], opts)).toBe(0);
    expect(existsSync(skillFile)).toBe(false);
  });
});
