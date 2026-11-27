import { expect, test } from "bun:test";
import {
  applyFilter,
  deriveTarget,
  matchesSelector,
  validateFilterSpec,
  validateGeneratedProfile,
  BUILTIN_FILTERS,
} from "../extensions/profiles.ts";

test("shell target keys include the command family", () => {
  expect(deriveTarget("bash", { command: "git status --short" })).toEqual({
    key: "bash:git status",
    selector: { toolName: "bash", commandPrefix: "git status" },
  });
  expect(deriveTarget("bash", { command: "ls -la" })).toEqual({
    key: "bash:ls",
    selector: { toolName: "bash", commandPrefix: "ls" },
  });
});

test("shell matching handles leading cd and environment assignments", () => {
  const command = "cd '/repo' && CI=1 cargo test --lib";
  expect(deriveTarget("bash", { command })).toEqual({
    key: "bash:cargo test",
    selector: { toolName: "bash", commandPrefix: "cargo test" },
  });
  expect(matchesSelector("bash", { command }, { toolName: "bash", commandPrefix: "cargo test" })).toBe(true);
});

test("non-shell targets scope profiles to stable path and search inputs", () => {
  const grep = deriveTarget("grep", { path: "src", pattern: "TODO", offset: 2, limit: 20 });
  expect(grep.key).toMatch(/^grep:[a-f0-9]{64}$/);
  expect(grep.key).not.toContain("src");
  expect(grep.key).not.toContain("TODO");
  expect(deriveTarget("grep", { pattern: "TODO", path: "src" }).key).toBe(grep.key);
  expect(grep.selector).toEqual({ toolName: "grep", input: { path: "src", pattern: "TODO" } });
  expect(deriveTarget("grep", { path: "tests", pattern: "TODO" }).key).not.toBe(grep.key);
  expect(matchesSelector("grep", { path: "src", pattern: "TODO", offset: 99 }, grep.selector!)).toBe(true);
  expect(matchesSelector("grep", { path: "tests", pattern: "TODO" }, grep.selector!)).toBe(false);

  const read = deriveTarget("read", { path: "/private/secret.txt", offset: 1 });
  expect(read.key).toMatch(/^read:[a-f0-9]{64}$/);
  expect(read.key).not.toContain("secret");
  expect(read.selector).toEqual({ toolName: "read", input: { path: "/private/secret.txt" } });
  expect(deriveTarget("grep", { path: ["src"], pattern: "TODO" })).toEqual({ key: "grep" });
  expect(deriveTarget("custom", { limit: 20 })).toEqual({ key: "custom" });
});

test("selectors match tool arguments and command-prefix boundaries", () => {
  expect(matchesSelector("bash", { command: "git status --short" }, {
    toolName: "bash",
    commandPrefix: "git status",
  })).toBe(true);
  expect(matchesSelector("bash", { command: "git statusx" }, {
    toolName: "bash",
    commandPrefix: "git status",
  })).toBe(false);
  expect(matchesSelector("read", { path: "README.md", offset: 1 }, {
    toolName: "read",
    input: { path: "README.md" },
  })).toBe(true);
  expect(matchesSelector("read", { path: "LICENSE" }, {
    toolName: "read",
    input: { path: "README.md" },
  })).toBe(false);
});

test("truncate keeps a head and tail with an omission marker", () => {
  const result = applyFilter("a\nb\nc\nd\ne", {
    type: "truncate",
    maxLines: 4,
    headLines: 2,
    tailLines: 1,
  });
  expect(result).toBe("a\nb\n… [2 lines omitted] …\ne");
  expect(validateFilterSpec({ type: "truncate", maxLines: 4, headLines: 2, tailLines: 1 })).toBeUndefined();
  expect(validateFilterSpec({ type: "truncate", maxLines: 2, headLines: 2, tailLines: 2 })).toContain("head");
  expect(validateFilterSpec({ type: "truncate", maxLines: 2, headLines: 0, tailLines: 0 })).toContain("retain");
  expect(validateFilterSpec({ type: "json-path", path: "" })).toContain("JSON path");
});

test("generated profile activates only after model and local validation", () => {
  const examples = [
    "ERROR: first failure\ncontext 1\ncontext 2",
    "ERROR: second failure\ncontext 3\ncontext 4",
    "ERROR: third failure\ncontext 5\ncontext 6",
  ];
  expect(validateGeneratedProfile({
    spec: { type: "contains", query: "ERROR" },
    validation: { passed: true, examples: 3 },
  }, examples).ok).toBe(true);
  expect(validateGeneratedProfile({
    spec: { type: "contains", query: "missing" },
    validation: { passed: true, examples: 3 },
  }, examples).ok).toBe(false);
  expect(validateGeneratedProfile({
    spec: { type: "contains", query: "ERROR" },
    validation: { passed: false, examples: 3 },
  }, examples).ok).toBe(false);
  expect(validateGeneratedProfile({
    spec: { type: "regex", pattern: "(a+)+$" },
    validation: { passed: true, examples: 3 },
  }, examples).ok).toBe(false);
  expect(validateGeneratedProfile({
    spec: { type: "json-path", path: "absent" },
    validation: { passed: true, examples: 3 },
  }, ['{"status":"error"}', '{"status":"warning"}', '{"status":"notice"}']).ok).toBe(false);
});


test("Bun test summary keeps recognized failures and falls back on unknown output", () => {
  const spec = BUILTIN_FILTERS.find(item => item.selector.commandPrefix === "bun test")!.spec;
  expect(validateFilterSpec(spec)).toBeUndefined();
  expect(applyFilter("ordinary line\nunknown status", spec)).toBe("ordinary line\nunknown status");
  const summary = applyFilter("noise\nFAIL src/a.test.ts\nAssertionError: boom\nnoise\nTest Summary: 1 passed, 1 failed", spec);
  expect(summary).toContain("Test Summary: 1 passed, 1 failed\nFAIL src/a.test.ts\nAssertionError: boom");
  expect(summary).toContain("2 lines omitted");
  const realBunLine = "(fail) COT_LIVE_MIDDLE_FAILURE_CASE [1.00ms]";
  expect(applyFilter(`(pass) earlier\n${realBunLine}\nExpected: COT_LIVE_EXPECTED_42bc\nReceived: COT_LIVE_ACTUAL_91af\n1 fail`, spec))
    .toContain(realBunLine);
});

test("built-in catalog covers 100+ command patterns with unique names", () => {
  expect(BUILTIN_FILTERS.length).toBeGreaterThanOrEqual(100);
  expect(new Set(BUILTIN_FILTERS.map(profile => profile.name)).size).toBe(BUILTIN_FILTERS.length);
  const examples = [
    ["adb logcat", "adb"], ["git diff --stat", "git diff"], ["cargo test --lib", "cargo test"],
    ["gh pr checks", "gh pr checks"], ["terraform plan", "terraform"], ["python3 -c 'print(1)'", "python3"],
  ];
  for (const [command, prefix] of examples) {
    const profile = BUILTIN_FILTERS.find(item => item.selector.commandPrefix === prefix)!;
    expect(matchesSelector("bash", { command }, profile.selector)).toBe(true);
    expect(validateFilterSpec(profile.spec)).toBeUndefined();
  }
  const adb = BUILTIN_FILTERS.find(profile => profile.selector.commandPrefix === "adb")!;
  const logs = BUILTIN_FILTERS.find(profile => profile.selector.commandPrefix === "docker logs")!;
  const output = Array.from({ length: 200 }, (_, index) => `line ${index}`).join("\n");
  expect(applyFilter(output, adb.spec)).toContain("lines omitted");
  const filteredLogs = applyFilter(output, logs.spec);
  expect(filteredLogs).toContain("line 0");
  expect(filteredLogs).toContain("line 199");
  expect(logs.spec.headLines).toBeLessThan(logs.spec.tailLines);
});
