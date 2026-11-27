import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyFilter, validateFilterSpec } from "../extensions/profiles.ts";

test("dedupe filter summarizes exact repeated lines with source locations", () => {
  const warning = "warning: repeated connection retry failed after thirty seconds";
  const input = [warning, "CRITICAL: preserve this unique failure", warning, warning, "unique tail"].join("\n");

  expect(validateFilterSpec({ type: "dedupe" })).toBeUndefined();
  expect(applyFilter(input, { type: "dedupe" })).toBe(
    `[3 occurrences; lines 1, 3-4] ${JSON.stringify(warning)}\nCRITICAL: preserve this unique failure\nunique tail`,
  );
  const repeated = "warning: repeated connection retry failed after thirty seconds";
  expect(applyFilter(`${repeated}\n${repeated}\n`, { type: "dedupe" })).toBe(
    `[2 occurrences; lines 1-2] ${JSON.stringify(repeated)}\n`,
  );
});

test("dedupe filter leaves output unchanged when no duplicates or no size savings", () => {
  expect(applyFilter("first\nsecond", { type: "dedupe" })).toBe("first\nsecond");
  expect(applyFilter("x\nx", { type: "dedupe" })).toBe("x\nx");
});

test("contains and regex filters retain source line numbers", () => {
  const input = "noise\nCritical: stop\nmore noise\nERROR: failure";

  expect(applyFilter(input, { type: "contains", query: "critical" })).toBe("2: Critical: stop");
  expect(applyFilter(input, { type: "regex", pattern: "^error" })).toBe("4: ERROR: failure");
});

test("lines filter treats end as inclusive", () => {
  expect(applyFilter("first\nsecond\nthird", { type: "lines", start: 2, end: 2 })).toBe("second");
});


const home = mkdtempSync(join(tmpdir(), "pi-cot-test-"));
Bun.env.HOME = home;
Bun.env.PI_SESSION_ID = "cot-test-session";
Bun.env.PI_COT_AUTO_PROFILE = "1";
Bun.env.PI_COT_CODEMODE_THRESHOLD = "2000";

const { default: registerCOT, resolveGenerationModel } = await import("../extensions/cot.ts?test");
const tools = new Map<string, any>();
const events = new Map<string, any>();
const commands = new Map<string, any>();
let generatedRequest: any;
registerCOT({
  on(name: string, handler: any) {
    events.set(name, handler);
  },
  registerTool(tool: any) {
    tools.set(tool.name, tool);
  },
  registerCommand(name: string, command: any) {
    commands.set(name, command);
  },
}, {
  async generateProfile(request: any) {
    generatedRequest = request;
    return {
      spec: { type: "contains", query: "ERROR" },
      validation: { passed: true, examples: request.examples.length },
    };
  },
});

async function setCOTLimit(prefix: string, value: number): Promise<number> {
  let current = 0;
  let first = true;
  await commands.get("cot").handler("", {
    hasUI: true,
    ui: {
      async select(_title: string, options: string[]) {
        if (!first) return "Close";
        first = false;
        const option = options.find(item => item.startsWith(prefix));
        if (!option) throw new Error(`Missing settings option: ${prefix}`);
        current = Number(option.match(/\d+/)?.[0]);
        return option;
      },
      async input() { return String(value); },
      notify() {},
    },
  });
  return current;
}

function simulatePiFinalizeExecutedToolCall(original: any, hookResult: any): any {
  const finalized = { ...original, ...hookResult, structuredContent: hookResult?.structuredContent };
  if (finalized.structuredContent === undefined) delete finalized.structuredContent;
  return finalized;
}

afterAll(() => {
  const dbPath = join(home, ".local/share/pi/COT/vault.sqlite");
  if (existsSync(dbPath)) {
    const db = new Database(dbPath);
    db.prepare("DELETE FROM outputs WHERE tool IN (?, ?)").run("cot-test", "bash");
    db.prepare("DELETE FROM filters WHERE name LIKE ? OR name LIKE ?").run("test-%", "auto:%");
    db.close();
  }
  rmSync(home, { recursive: true, force: true });
});

test("capture, retrieve, filter, save, session-scope, and export", async () => {
  const names = [...tools.keys()].sort();
  expect(names).toEqual(["cot_capture", "cot_delete_filter", "cot_filter", "cot_get", "cot_save_filter", "cot_vault"]);

  const marker = `COT-TEST-${Math.random().toString(16).slice(2)}`;
  const capture = await tools.get("cot_capture").execute("test", {
    content: `${marker}\nsecond-line`,
    source: "cot-test",
  });
  const handle = capture.content[0].text.match(/[0-9a-f]{8}-[0-9a-f-]{27}/i)?.[0];
  expect(handle).toBeTruthy();

  const retrieved = await tools.get("cot_get").execute("test", {
    handle,
    session_id: "cot-test-session",
  });
  expect(retrieved.content[0].text).toContain(marker);
  expect(retrieved.content[0].text).toContain("second-line");

  const wrongSession = await tools.get("cot_get").execute("test", {
    handle,
    session_id: "other-session",
  });
  expect(wrongSession.content[0].text).toContain("not found");

  const inlineFilter = await tools.get("cot_filter").execute("test", {
    handle,
    spec: { type: "contains", query: marker },
  });
  expect(inlineFilter.content[0].text).toContain(marker);

  const filterName = `test-${marker.slice("COT-TEST-".length)}`;
  const saved = await tools.get("cot_save_filter").execute("test", {
    name: filterName,
    description: "Temporary test filter",
    spec: { type: "contains", query: marker },
  });
  expect(saved.content[0].text).toContain(filterName);

  const savedFilter = await tools.get("cot_filter").execute("test", {
    handle,
    filter: filterName,
    session_id: "cot-test-session",
  });
  expect(savedFilter.content[0].text).toContain(marker);

  const pipeline = { steps: [
    { type: "contains", query: "second-line" },
    { type: "lines", start: 1, end: 1 },
  ] };
  const replaced = await tools.get("cot_save_filter").execute("test", {
    name: filterName,
    description: "Ordered test pipeline",
    spec: pipeline,
  });
  expect(replaced.content[0].text).toContain("Saved filter");
  const pipelineResult = await tools.get("cot_filter").execute("test", { handle, filter: filterName });
  expect(pipelineResult.content[0].text).toContain("second-line");
  const invalidPipeline = await tools.get("cot_filter").execute("test", {
    handle, spec: { steps: [{ type: "unknown" }] },
  });
  expect(invalidPipeline.content[0].text).toContain("Invalid pipeline step 1");
  const oversizedPipeline = await tools.get("cot_filter").execute("test", {
    handle, spec: { steps: Array.from({ length: 21 }, () => ({ type: "lines" })) },
  });
  expect(oversizedPipeline.content[0].text).toContain("exceeds 20 steps");

  const filters = await tools.get("cot_filter").execute("test", {});
  expect(filters.content[0].text).toContain(filterName);
  const deleted = await tools.get("cot_delete_filter").execute("test", { name: filterName });
  expect(deleted.content[0].text).toContain("Deleted filter");
  const afterDelete = await tools.get("cot_filter").execute("test", {});
  expect(afterDelete.content[0].text).toContain("No saved filters.");

  const rawAfterFilter = await tools.get("cot_get").execute("test", { handle });
  expect(rawAfterFilter.content[0].text).toContain("second-line");

  const listed = await tools.get("cot_vault").execute("test", {
    action: "list",
    session_id: "cot-test-session",
  });
  expect(listed.content[0].text).toContain(handle);

  const searched = await tools.get("cot_vault").execute("test", {
    action: "search",
    session_id: "cot-test-session",
    query: marker,
  });
  expect(searched.content[0].text).toContain(handle);

  const vaultStatus = await tools.get("cot_vault").execute("test", { action: "status" });
  const status = JSON.parse(vaultStatus.content[0].text);
  expect(status.databaseBytes).toBeGreaterThan(0);
  expect(status.expiredAtStartup).toBeGreaterThanOrEqual(0);

  const exported = await tools.get("cot_vault").execute("test", { action: "export" });
  const backupPath = exported.content[0].text.match(/SQLite backup created: (.+)/)?.[1];
  expect(backupPath).toBeTruthy();
  const backup = new Database(backupPath!, { readonly: true });
  expect(backup.prepare("SELECT count(*) AS n FROM outputs WHERE id = ?").get(handle).n).toBe(1);
  backup.close();
});


test("saved selectors automatically filter matching tool results and preserve raw output", async () => {
  const saved = await tools.get("cot_save_filter").execute("test", {
    name: "test-auto-filter",
    description: "Selector integration test",
    spec: { type: "contains", query: "FAIL" },
    selector: { toolName: "bash", commandPrefix: "git status" },
  });
  expect(saved.content[0].text).toContain("Saved filter");

  const raw = "header\nFAIL: important\nverbose noise";
  const event = {
    toolName: "bash",
    input: { command: "git status --short" },
    content: [{ type: "text", text: raw }],
    sessionId: "selector-test-session",
    isError: false,
  };
  const result = await events.get("tool_result")(event, {});
  expect(result.content[0].text).toContain("Applied saved filter");
  expect(result.content[0].text).toContain("FAIL: important");
  expect(result.content[0].text).not.toContain("verbose noise");
  const handle = result.content[0].text.match(/raw output handle ([0-9a-f-]{36})/)?.[1];
  expect(handle).toBeTruthy();
  expect(result.content[0].text).toContain(`raw output handle ${handle}.\n2: FAIL: important`);
  const recovered = await tools.get("cot_get").execute("test", { handle });
  expect(recovered.content[0].text).toContain("verbose noise");

  const mismatch = await events.get("tool_result")({
    ...event,
    input: { command: "git statusx" },
  }, {});
  expect(mismatch).toBeUndefined();

  const listed = await tools.get("cot_filter").execute("test", {});
  expect(listed.content[0].text).toContain('"commandPrefix":"git status"');
});

test("repeated large built-in output triggers quiet profile generation", async () => {
  generatedRequest = undefined;
  const base = {
    toolName: "bash",
    input: { command: "git log --oneline" },
    sessionId: "learning-test-session",
    isError: false,
  };
  for (let i = 0; i < 3; i++) {
    await events.get("tool_result")({
      ...base,
      content: [{ type: "text", text: "ERROR: password=supersecret\n" + ("trace context ".repeat(800) + i) }],
    }, {});
  }
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(generatedRequest.target).toBe("bash:git log");
  expect(generatedRequest.examples).toHaveLength(3);
  expect(generatedRequest.examples.join("\n")).toContain("password=supersecret");

  const next = await events.get("tool_result")({
    ...base,
    content: [{ type: "text", text: "ERROR: next failure\n" + "trace ".repeat(1400) }],
  }, {});
  expect(next.content[0].text).toContain("Applied saved filter");
});


test("bun test first response keeps middle failure and exact recovery", async () => {
  const noise = Array.from({ length: 420 }, (_, i) => `noise ${i}: ${"x".repeat(90)}`);
  const failed = [...noise.slice(0, 210), "FAIL src/core.test.ts > handles errors", "AssertionError: expected true to be false", "Expected: false", "Received: true", ...noise.slice(210), "Test Summary: 42 passed, 1 failed"].join("\n");
  const event = (body: string, isError: boolean) => ({
    toolName: "bash", input: { command: "bun test" }, content: [{ type: "text", text: body }],
    structuredContent: { output: body, exit_code: isError ? 1 : 0 },
    sessionId: "bun-test-fixture", isError,
  });
  const result = await events.get("tool_result")(event(failed, true), {});
  const visible = result.content[0].text;
  expect(visible.length).toBeLessThanOrEqual(2048);
  for (const line of ["FAIL src/core.test.ts > handles errors", "AssertionError: expected true to be false", "Expected: false", "Received: true", "Test Summary: 42 passed, 1 failed"]) expect(visible).toContain(line);
  expect(visible).toMatch(/\d+ lines omitted/);
  const handle = visible.match(/cot_get\(\{handle:"([a-f0-9-]{36})"/)?.[1];
  expect(handle).toBeTruthy();
  expect(result.structuredContent.output).toBe(visible);
  expect(result.structuredContent.exit_code).toBe(1);
  expect(result.isError).toBe(true);
  expect((await tools.get("cot_get").execute("test", { handle, offset: 208, limit: 12 })).content[0].text).toContain("AssertionError: expected true to be false");

  const passed = [...noise, "Test Summary: 43 passed, 0 failed"].join("\n");
  const success = await events.get("tool_result")(event(passed, false), {});
  expect(success.content[0].text).toContain("Test Summary: 43 passed, 0 failed");
  expect(success.content[0].text).toMatch(/\d+ lines omitted/);
  expect(success.content[0].text).toContain("cot_get({handle:");
  expect(success.structuredContent.exit_code).toBe(0);
});

test("Bun failure without recognized evidence falls back instead of claiming success", async () => {
  const body = "1 pass\n" + "detail ".repeat(600) + "\nUnexpected runtime failure: unique sentinel";
  const result = await events.get("tool_result")({
    toolName: "bash", input: { command: "bun test" }, content: [{ type: "text", text: body }],
    structuredContent: { output: body, exit_code: 1 }, isError: true,
    sessionId: "bun-unknown-failure",
  }, {});
  expect(result.content[0].text).toContain("Unexpected runtime failure: unique sentinel");
  expect(result.structuredContent.exit_code).toBe(1);
});

test("failed Bun output with incidental assertion text retains the actual error", async () => {
  const body = "1 pass\nExpected: sample output from passing test\n" + "noise\n".repeat(500) + "Unexpected runtime failure: unique sentinel";
  const result = await events.get("tool_result")({
    toolName: "bash", input: { command: "bun test" }, content: [{ type: "text", text: body }],
    structuredContent: { output: body, exit_code: 1 }, isError: true, sessionId: "bun-incidental-assertion",
  }, {});
  expect(result.content[0].text).toContain("Unexpected runtime failure: unique sentinel");
});

test("generated Bun profiles cannot hide failures", async () => {
  const saved = await tools.get("cot_save_filter").execute("test", {
    name: "auto:bun-test:review", description: "Generated passing-only filter",
    spec: { type: "contains", query: "1 pass" }, selector: { toolName: "bash", commandPrefix: "bun test" },
  });
  expect(saved.content[0].text).toContain("Saved filter");
  const body = "1 pass\n" + "noise\n".repeat(500) + "FAIL unique sentinel\n1 fail";
  const result = await events.get("tool_result")({
    toolName: "bash", input: { command: "bun test" }, content: [{ type: "text", text: body }],
    structuredContent: { output: body, exit_code: 1 }, isError: true, sessionId: "bun-auto-override",
  }, {});
  expect(result.content[0].text).toContain("FAIL unique sentinel");
});

test("replaced results preserve usage metadata", async () => {
  const body = "noise ".repeat(600);
  const usage = { input: 11, output: 7 };
  const result = await events.get("tool_result")({
    toolName: "bash", input: { command: "unknown-command" }, content: [{ type: "text", text: body }],
    structuredContent: { output: body }, usage, isError: false, sessionId: "usage-preservation",
  }, {});
  expect(result.usage).toEqual(usage);
});

test("automatic profile learning never targets all source reads", async () => {
  generatedRequest = undefined;
  const body = "ERROR: keep this source line\n" + "source context ".repeat(800);
  for (let i = 0; i < 3; i++) {
    await events.get("tool_result")({
      toolName: "read",
      input: { path: "/workspace/project/AGENTS.md" },
      content: [{ type: "text", text: body }],
      structuredContent: body,
      sessionId: "read-auto-learning-test",
      isError: false,
    }, {});
  }
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(generatedRequest).toBeUndefined();
});

test("generated native-tool profiles are scoped and model targets omit input values", async () => {
  generatedRequest = undefined;
  const base = {
    toolName: "grep",
    input: { path: "src", pattern: "TODO" },
    sessionId: "grep-scope-learning-test",
    isError: false,
  };
  for (let i = 0; i < 3; i++) {
    await events.get("tool_result")({
      ...base,
      content: [{ type: "text", text: "ERROR: keep this result\n" + "trace context ".repeat(800) }],
    }, {});
  }
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(generatedRequest.target).toBe("grep");

  const sameTarget = await events.get("tool_result")({
    ...base,
    content: [{ type: "text", text: "ERROR: keep this result\nnoise" }],
  }, {});
  expect(sameTarget.content[0].text).toContain("Applied saved filter");

  const differentPath = await events.get("tool_result")({
    ...base,
    input: { path: "tests", pattern: "TODO" },
    content: [{ type: "text", text: "ERROR: keep this result\nnoise" }],
  }, {});
  expect(differentPath).toBeUndefined();
});

test("legacy unscoped generated native profiles stay dormant", async () => {
  const saved = await tools.get("cot_save_filter").execute("test", {
    name: "auto:read:legacy-session",
    description: "Automatically learned for read",
    spec: { type: "contains", query: "ERROR" },
    selector: { toolName: "read" },
  });
  expect(saved.content[0].text).toContain("Saved filter");
  const result = await events.get("tool_result")({
    toolName: "read",
    input: { path: "/workspace/project/README.md" },
    content: [{ type: "text", text: "ERROR: this file is ordinary source text\nother line" }],
    structuredContent: "ERROR: this file is ordinary source text\nother line",
    sessionId: "legacy-auto-read-profile-test",
    isError: false,
  }, {});
  expect(result).toBeUndefined();
});

test("manual learning ignores legacy unscoped native targets", async () => {
  const vault = new Database(join(home, ".local/share/pi/COT/vault.sqlite"));
  const addOutput = vault.prepare("INSERT INTO outputs (id, created_at, tool, is_error, body, session_id, target_key, selector) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  for (let i = 0; i < 3; i++) {
    addOutput.run(`legacy-unscoped-${i}`, new Date().toISOString(), "read", 0, "x".repeat(9000), "legacy-unscoped-session", "read", JSON.stringify({ toolName: "read" }));
  }
  vault.close();

  let notification = "";
  await commands.get("cot").handler("learn", {
    sessionManager: { getSessionId: () => "legacy-unscoped-session" },
    ui: { notify(message: string) { notification = message; } },
  });
  expect(notification).toContain("No eligible captured outputs");
});

test("legacy schemas migrate additively and learning stays off without opt-in", async () => {
  const legacyHome = mkdtempSync(join(tmpdir(), "pi-cot-legacy-test-"));
  const legacyDbDir = join(legacyHome, ".local/share/pi/COT");
  mkdirSync(legacyDbDir, { recursive: true });
  const legacyPath = join(legacyDbDir, "vault.sqlite");
  const legacyDb = new Database(legacyPath);
  legacyDb.exec(`
    CREATE TABLE outputs (
      id TEXT PRIMARY KEY, created_at TEXT NOT NULL, tool TEXT NOT NULL,
      is_error INTEGER NOT NULL, body TEXT NOT NULL, session_id TEXT NOT NULL DEFAULT 'unknown'
    );
    CREATE TABLE filters (
      name TEXT PRIMARY KEY, description TEXT NOT NULL, spec TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  legacyDb.prepare("INSERT INTO filters VALUES (?, ?, ?, ?)").run(
    "legacy-filter", "kept across migration", JSON.stringify({ type: "contains", query: "ERROR" }), new Date().toISOString(),
  );
  legacyDb.close();

  const previousHome = Bun.env.HOME;
  const previousAutoProfile = Bun.env.PI_COT_AUTO_PROFILE;
  Bun.env.HOME = legacyHome;
  delete Bun.env.PI_COT_AUTO_PROFILE;
  const { default: registerLegacy } = await import("../extensions/cot.ts?migration");
  let resultHandler: any;
  let generationCalls = 0;
  registerLegacy({
    on(name: string, handler: any) {
      if (name === "tool_result") resultHandler = handler;
    },
    registerTool() {},
    registerCommand() {},
  }, {
    async generateProfile() {
      generationCalls++;
      return { spec: { type: "contains", query: "ERROR" }, validation: { passed: true, examples: 3 } };
    },
  });
  Bun.env.HOME = previousHome;
  if (previousAutoProfile === undefined) delete Bun.env.PI_COT_AUTO_PROFILE;
  else Bun.env.PI_COT_AUTO_PROFILE = previousAutoProfile;

  for (let i = 0; i < 3; i++) {
    await resultHandler({
      toolName: "bash",
      input: { command: "git diff" },
      content: [{ type: "text", text: "ERROR: old output\n" + "x".repeat(9000) }],
      sessionId: "legacy-session",
      isError: false,
    }, {});
  }
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(generationCalls).toBe(0);

  const migrated = new Database(legacyPath, { readonly: true });
  const outputColumns = migrated.prepare("PRAGMA table_info(outputs)").all().map((row: any) => row.name);
  const filterColumns = migrated.prepare("PRAGMA table_info(filters)").all().map((row: any) => row.name);
  expect(outputColumns).toContain("target_key");
  expect(outputColumns).toContain("selector");
  expect(filterColumns).toContain("selector");
  expect(migrated.prepare("SELECT description FROM filters WHERE name='legacy-filter'").get().description).toBe("kept across migration");
  migrated.close();
  rmSync(legacyHome, { recursive: true, force: true });
});


test("/cot settings toggles learning and selects a generation model", async () => {
  const selections = [
    "Adaptive profile learning: On",
    "Profile-generation model: Session model",
    "Test model (test/test-model)",
    "Close",
  ];
  const model = { provider: "test", id: "test-model", name: "Test model" };
  const ctx = {
    hasUI: true,
    modelRegistry: { getAvailable: () => [model] },
    ui: {
      async select() { return selections.shift(); },
      notify() {},
    },
  };
  await commands.get("cot").handler("", ctx);
  const db = new Database(join(home, ".local/share/pi/COT/vault.sqlite"));
  expect(db.query("SELECT value FROM settings WHERE key='auto_profile_enabled'").get()).toEqual({ value: "0" });
  expect(JSON.parse(db.query("SELECT value FROM settings WHERE key='generation_model'").get()!.value)).toEqual({ provider: "test", id: "test-model" });
  db.close();

  const sessionModel = { provider: "session", id: "active" };
  expect(resolveGenerationModel({ model: sessionModel, modelRegistry: { getAvailable: () => [model] } })).toBe(model);
  expect(resolveGenerationModel({ model: sessionModel, modelRegistry: { getAvailable: () => [] } })).toBe(sessionModel);
});


test("built-in adb filter returns useful output in the original tool response", async () => {
  const body = Array.from({ length: 200 }, (_, i) => `log line ${i}`).join("\n");
  const result = await events.get("tool_result")({
    toolName: "bash",
    input: { command: "adb logcat" },
    content: [{ type: "text", text: body }],
    sessionId: "builtin-filter-session",
    isError: false,
  }, {});
  expect(result.content[0].text).toContain("Applied built-in filter");
  expect(result.content[0].text).toContain("lines omitted");
  expect(result.content[0].text).toContain("raw output handle");
});

test("unmatched large outputs include a compact preview and recovery handle", async () => {
  const body = "start-" + "x".repeat(5000) + "-end";
  const result = await events.get("tool_result")({
    toolName: "python3",
    input: { command: "python3 -c 'print(1)'" },
    content: [{ type: "text", text: body }],
    sessionId: "preview-session",
    isError: false,
  }, {});
  const preview = result.content[0].text;
  expect(preview).toContain("COT built-in preview");
  expect(preview).toContain("full output handle");
  expect(preview).toContain("start-");
  expect(preview).toContain("-end");
  expect(preview.length).toBeLessThanOrEqual(2200);
});

test("nested cot_get pages survive small inline and larger handle recovery", async () => {
  const source = Array.from({ length: 60 }, (_, i) => `PAGE_SENTINEL_${String(i).padStart(2, "0")}`).join("\n");
  const captured = await tools.get("cot_capture").execute("test", {
    content: source,
    source: "page-fixture",
    session_id: "nested-cot-get-pages",
  });
  const sourceHandle = captured.content[0].text.match(/output handle ([a-z0-9-]+)/i)?.[1];
  expect(sourceHandle).toBeTruthy();

  const smallPage = await tools.get("cot_get").execute("test", { handle: sourceHandle, offset: 11, limit: 15 });
  const smallText = smallPage.content[0].text;
  const smallOuter = await events.get("tool_result")({
    toolName: "codemode",
    input: { code: "text(await tools.cot_get(...))" },
    content: [{ type: "text", text: smallText }],
    sessionId: "nested-cot-get-pages",
    isError: false,
  }, {});
  const smallVisible = smallOuter?.content?.[0]?.text ?? smallText;
  expect(smallVisible).toContain("lines 12-26 of 60");
  expect(smallVisible).toContain("PAGE_SENTINEL_11");
  expect(smallVisible).toContain("PAGE_SENTINEL_25");
  expect(smallVisible).not.toContain("Stored tool result");

  const largePage = await tools.get("cot_get").execute("test", { handle: sourceHandle, offset: 10, limit: 200 });
  const largeNestedText = largePage.content[0].text;
  expect(largeNestedText.length).toBeLessThanOrEqual(Number(Bun.env.PI_COT_CODEMODE_THRESHOLD ?? 2000));
  const oversizedText = largeNestedText + "\n" + "nested fixture padding ".repeat(150);
  const largeOuter = await events.get("tool_result")({
    toolName: "codemode",
    input: { code: "text(await tools.cot_get(...))" },
    content: [{ type: "text", text: oversizedText }],
    sessionId: "nested-cot-get-pages",
    isError: false,
  }, {});
  expect(largeOuter.content[0].text).toContain("COT preview");
  const outerHandle = largeOuter.content[0].text.match(/output handle ([a-z0-9-]+)/i)?.[1];
  expect(outerHandle).toBeTruthy();
  const recoveredPage = await tools.get("cot_get").execute("test", { handle: outerHandle });
  expect(recoveredPage.content[0].text).toContain("PAGE_SENTINEL_10");
  expect(recoveredPage.content[0].text).toContain("PAGE_SENTINEL_44");
});

test("text-only nested calls receive COT content and outer Codemode filters again", async () => {
  const body = "head line\n" + "x".repeat(3000) + "\nMIDDLE_SENTINEL\n" + "x".repeat(3000) + "\nlate failure";
  const original = { content: [{ type: "text", text: body }] };
  const nestedHook = await events.get("tool_result")({
    toolName: "read",
    input: { path: "report.txt" },
    ...original,
    sessionId: "nested-text-only",
    isError: false,
  }, {});

  // Pi _afterToolCall merge + Codemode text-only toScriptValue semantics, simulated from installed source.
  const piNestedResult = { ...original, ...(nestedHook ?? {}) };
  const awaitedValue = piNestedResult.content.filter((item: any) => item.type === "text")
    .map((item: any) => item.text).join("\n");
  expect(awaitedValue).toContain("lines omitted");
  expect(awaitedValue).not.toContain("MIDDLE_SENTINEL");

  const innerHandle = awaitedValue.match(/output handle ([a-z0-9-]+)/i)?.[1];
  expect(innerHandle).toBeTruthy();
  const innerRaw = await tools.get("cot_get").execute("test", { handle: innerHandle });
  expect(innerRaw.content[0].text).toContain("MIDDLE_SENTINEL");

  const outerHook = await events.get("tool_result")({
    toolName: "codemode",
    input: { code: "const result = await tools.read(...); text(result)" },
    content: [{ type: "text", text: awaitedValue + "\n" + "outer detail ".repeat(250) }],
    sessionId: "nested-text-only",
    isError: false,
  }, {});
  expect(outerHook.content[0].text).toContain("COT preview");
  const outerHandle = outerHook.content[0].text.match(/output handle ([a-z0-9-]+)/i)?.[1];
  expect(outerHandle).toBeTruthy();
  const outerRaw = await tools.get("cot_get").execute("test", { handle: outerHandle });
  expect(outerRaw.content[0].text).toContain("lines omitted");
  expect(outerRaw.content[0].text).not.toContain("MIDDLE_SENTINEL");
});

test("COT preserves the structured Bash result contract when replacing visible text", async () => {
  const body = Array.from({ length: 200 }, (_, i) => i === 100 ? "UNIQUE_MIDDLE_SENTINEL" : `warning ${i}`).join("\n");
  const structuredContent = { output: body, truncated: false, exit_code: 7, wall_time_seconds: 0.1 };
  const result = await events.get("tool_result")({
    toolName: "bash",
    input: { command: "adb logcat" },
    content: [{ type: "text", text: body }],
    structuredContent,
    sessionId: "structured-bash-contract",
    isError: true,
  }, {});

  expect(result.content[0].text).toContain("Applied built-in filter");
  expect(result.content[0].text).not.toContain("UNIQUE_MIDDLE_SENTINEL");
  expect(result.structuredContent.output).toBe(result.content[0].text);
  expect(result.structuredContent).toMatchObject({ truncated: false, exit_code: 7, wall_time_seconds: 0.1 });
  expect(result.isError).toBe(true);

  // Pi 1.3.0 _afterToolCall uses hook content and hookResult.structuredContent;
  // Codemode uses structuredContent for outputSchema tools, else text content.
  const piResult = { content: result.content, structuredContent: result.structuredContent };
  const awaitedValue = piResult.structuredContent ?? piResult.content
    .filter((item: any) => item.type === "text").map((item: any) => item.text).join("\n");
  expect(awaitedValue.output).toBe(result.content[0].text);
  expect(awaitedValue.output).toContain("output handle");
  expect(awaitedValue.output).not.toContain("UNIQUE_MIDDLE_SENTINEL");
  const rawHandle = awaitedValue.output.match(/output handle ([a-z0-9-]+)/i)?.[1];
  expect(rawHandle).toBeTruthy();
  const raw = await tools.get("cot_get").execute("test", { handle: rawHandle, offset: 100, limit: 1 });
  expect(raw.content[0].text).toContain("UNIQUE_MIDDLE_SENTINEL");

  const otherStructured = { contract: { items: ["keep"] } };
  const otherEvent = {
    toolName: "other-output-schema-tool",
    input: {},
    content: [{ type: "text", text: "x".repeat(5000) }],
    structuredContent: otherStructured,
    sessionId: "other-structured-contract",
    isError: false,
  };
  const untouched = await events.get("tool_result")(otherEvent, {});
  expect(untouched.content[0].text).toContain("COT built-in preview");
  expect(untouched.content[0].text.length).toBeLessThanOrEqual(2200);
  expect(untouched.structuredContent).toBe(otherStructured);
  expect(simulatePiFinalizeExecutedToolCall(otherEvent, untouched).structuredContent).toBe(otherStructured);
});

test("COT source previews keep complete anchor lines and explicit raw recovery", async () => {
  const lines = Array.from({ length: 80 }, (_, i) => {
    const anchor = String(i).padStart(4, "0");
    const ansi = i === 5 ? "\x1b[33m" : "";
    const suffix = i === 5 ? "\x1b[0m" : "";
    const payload = i === 40 ? "MIDDLE_SENTINEL " + "long ".repeat(400) : `source line ${i}`;
    const status = i === 79 ? "FAIL: late verification failure" : `warning ${i} ${"w".repeat(i % 7)}`;
    return `${ansi}${anchor}│${payload} ${status}${suffix}`;
  });
  const body = lines.join("\r\n");
  const result = await events.get("tool_result")({
    toolName: "read",
    input: { path: "AGENTS.md", offset: 1 },
    content: [{ type: "text", text: body }],
    structuredContent: body,
    sessionId: "faithful-source-preview",
    isError: false,
  }, {});
  const response = result.content[0].text;
  expect(response).toContain("Raw output handle");
  expect(response).toContain("cot_get({handle:");
  expect(response).toContain("lines omitted");
  expect(response).not.toContain("MIDDLE_SENTINEL");
  expect(result.structuredContent).toBe(response);
  const handle = response.match(/output handle ([a-z0-9-]+)/i)?.[1];
  expect(handle).toBeTruthy();
  const recovered = await tools.get("cot_get").execute("test", { handle });
  expect(recovered.content[0].text).toContain("MIDDLE_SENTINEL");
  expect(recovered.content[0].text).toContain("FAIL: late verification failure");
  const upstreamIncomplete = [...lines.slice(0, 45), "… [upstream capture truncated; jump to latest]"].join("\r\n");
  const incompleteResult = await events.get("tool_result")({
    toolName: "read",
    input: { path: "AGENTS.md", offset: 1 },
    content: [{ type: "text", text: upstreamIncomplete }],
    structuredContent: upstreamIncomplete,
    sessionId: "incomplete-source-capture",
    isError: false,
  }, {});
  const incompleteHandle = incompleteResult.content[0].text.match(/output handle ([a-z0-9-]+)/i)?.[1];
  expect(incompleteHandle).toBeTruthy();
  const incompleteRecovery = await tools.get("cot_get").execute("test", { handle: incompleteHandle });
  expect(incompleteRecovery.content[0].text).toContain("upstream capture truncated");
  expect(incompleteRecovery.content[0].text).not.toContain("FAIL: late verification failure");
  const preview = response.slice(response.indexOf("\n") + 1);
  expect(preview.length).toBeLessThanOrEqual(Number(Bun.env.PI_COT_THRESHOLD ?? 2048));
  expect(preview).toContain("\r\n");
  expect(preview).toContain(lines[5]);
  const completeLines = new Set(lines);
  const visibleLines = preview.split("\n").map(line => line.endsWith("\r") ? line.slice(0, -1) : line)
    .filter(line => line && !line.includes("lines omitted"));
  expect(visibleLines.every(line => completeLines.has(line))).toBe(true);
});



test("native grep preview preserves useful whole lines and exposes exact raw recovery", async () => {
  const rows = Array.from({ length: 80 }, (_, i) =>
    `src/generated/file-${i}.ts:${100 + i}: ${i === 40 ? "ACTIONABLE_MIDDLE_SENTINEL " : ""}match-${i} ${i === 79 ? "FAIL: late verification failure" : "context"}`,
  );
  const body = rows.join("\n");
  const result = await events.get("tool_result")({
    toolName: "grep",
    input: { pattern: "match|ACTIONABLE", path: "src/generated" },
    content: [{ type: "text", text: body }],
    sessionId: "native-grep-first-response",
    isError: false,
  }, {});
  const response = result.content[0].text;
  const handle = response.match(/output handle ([a-z0-9-]+)/i)?.[1];
  expect(handle).toBeTruthy();

  const raw = await tools.get("cot_get").execute("test", { handle, offset: 0, limit: 100 });
  expect(raw.content[0].text).toContain(body);

  const preview = response.slice(response.indexOf("\n") + 1);
  const visibleRows = preview.split("\n").filter(line => line && !line.includes("omitted"));
  expect({
    completeLines: visibleRows.every(line => rows.includes(line)),
    explicitLineOmissions: /\b\d+ lines omitted\b/i.test(response),
    middleActionableLineRecoverable: raw.content[0].text.includes(rows[40]),
    lateFailureVisible: response.includes(rows[79]),
    cotGetRecoveryInstructions: response.includes("cot_get"),
  }).toEqual({
    completeLines: true,
    explicitLineOmissions: true,
    middleActionableLineRecoverable: true,
    lateFailureVisible: true,
    cotGetRecoveryInstructions: true,
  });
});

test("oversized Codemode keeps its concise status and failure in the first response", async () => {
  const status = "Status: FAILED";
  const failure = "Failure: test case alpha failed at src/app.test.ts:17";
  const body = [
    status,
    failure,
    "Next: inspect the failing assertion before retrying.",
    ...Array.from({ length: 70 }, (_, i) => `trace row ${i}: ${"detail ".repeat(8)}`),
  ].join("\n");
  const result = await events.get("tool_result")({
    toolName: "codemode",
    input: { code: "text(await tools.bash(...))" },
    content: [{ type: "text", text: body }],
    sessionId: "codemode-first-response",
    isError: false,
  }, {});
  const response = result.content[0].text;
  const handle = response.match(/output handle ([a-z0-9-]+)/i)?.[1];
  expect(handle).toBeTruthy();

  const raw = await tools.get("cot_get").execute("test", { handle, offset: 0, limit: 100 });
  expect(raw.content[0].text).toContain(body);

  expect({
    statusVisible: response.includes(status),
    failureVisible: response.includes(failure),
    explicitOmissions: /\b\d+ (?:lines|chars) omitted\b/i.test(response),
    cotGetRecoveryInstructions: response.includes("cot_get"),
    responseWithinExistingDefault: response.length <= 2000,
    lineCompletePreview: response.split("\n").filter(line => /^(?:Status:|Failure:|Next:|trace row )/.test(line)).every(line => body.split("\n").includes(line)) && response.includes(status) && response.includes(failure),
  }).toEqual({
    statusVisible: true,
    failureVisible: true,
    explicitOmissions: true,
    cotGetRecoveryInstructions: true,
    responseWithinExistingDefault: true,
    lineCompletePreview: true,
  });
});

test("matched oversized Codemode results keep a bounded line-complete preview", async () => {
  const status = "Status: FAILED";
  const failure = "Failure: test case alpha failed at src/app.test.ts:17";
  const body = [status, failure, ...Array.from({ length: 70 }, (_, i) => `trace row ${i}: ${"detail ".repeat(8)}`)].join("\n");
  const saved = await tools.get("cot_save_filter").execute("test", {
    name: "test-codemode-preview",
    description: "Codemode preview test",
    spec: { type: "truncate", maxLines: 100, headLines: 10, tailLines: 10 },
    selector: { toolName: "codemode" },
  });
  expect(saved.content[0].text).toContain("Saved filter");

  const result = await events.get("tool_result")({
    toolName: "codemode",
    input: { code: "text(await tools.bash(...))" },
    content: [{ type: "text", text: body }],
    sessionId: "codemode-matched-first-response",
    isError: false,
  }, {});
  const response = result.content[0].text;
  const handle = response.match(/output handle ([a-z0-9-]+)/i)?.[1];
  expect(handle).toBeTruthy();
  const raw = await tools.get("cot_get").execute("test", { handle, offset: 0, limit: 100 });
  expect(raw.content[0].text).toContain(body);

  const visibleRows = response.split("\n").filter(line => /^(?:Status:|Failure:|trace row )/.test(line));
  expect({
    statusVisible: response.includes(status),
    failureVisible: response.includes(failure),
    explicitOmissions: /\b\d+ lines omitted\b/i.test(response),
    exactRecovery: response.includes(`cot_get({handle:"${handle}",offset:0,limit:100})`),
    withinDefault: response.length <= 2000,
    completeLines: visibleRows.length >= 2 && visibleRows.every(line => body.split("\n").includes(line)),
  }).toEqual({
    statusVisible: true,
    failureVisible: true,
    explicitOmissions: true,
    exactRecovery: true,
    withinDefault: true,
    completeLines: true,
  });
});

test("small positive Codemode limit bounds the entire response and keeps recovery", async () => {
  const previous = await setCOTLimit("Codemode inline limit:", 120);
  try {
    const body = ["Status: FAILED", "Failure: exact failure row", ...Array.from({ length: 50 }, (_, i) => "trace-" + i + ": " + "detail ".repeat(8))].join("\n");
    const result = await events.get("tool_result")({
      toolName: "codemode",
      input: { code: "text(await tools.bash(...))" },
      content: [{ type: "text", text: body }],
      sessionId: "codemode-small-limit",
      isError: false,
    }, {});
    const response = result.content[0].text;
    const handle = response.match(/cot_get\(\{handle:"([a-f0-9-]{36})"/)?.[1];
    expect(response.length).toBeLessThanOrEqual(120);
    expect(handle).toBeTruthy();
    expect(response).toContain('cot_get({handle:"' + handle + '",offset:0,limit:100})');
    const raw = await tools.get("cot_get").execute("test", { handle, offset: 0, limit: 100 });
    expect(raw.content[0].text).toContain(body);
  } finally {
    await setCOTLimit("Codemode inline limit:", previous);
  }
});

test("oversized unsupported structured results bound visible text but pass the structure through", async () => {
  const body = "visible-head\n" + "unsupported visible payload ".repeat(300) + "\nvisible-tail";
  const structuredContent = Object.freeze({ opaque: Object.freeze({ sentinel: "unchanged" }) });
  const image = { type: "image", data: "fixture", mimeType: "image/png" };
  const event = {
    toolName: "unsupported-structured-tool",
    input: {},
    content: [{ type: "text", text: body }, image],
    structuredContent,
    sessionId: "unsupported-structured-pass-through",
    isError: true,
    details: { source: "test" },
  };
  const hookResult = await events.get("tool_result")(event, {});
  expect(hookResult).toBeDefined();
  const visible = hookResult.content[0].text;
  const handle = visible.match(/full output handle ([a-f0-9-]{36})/)?.[1];
  const merged = simulatePiFinalizeExecutedToolCall(event, hookResult);
  expect(visible.length).toBeLessThanOrEqual(2200);
  expect(visible).toContain("visible-head");
  expect(visible).toContain("visible-tail");
  expect(visible).not.toContain(body);
  expect(merged.structuredContent).toBe(structuredContent);
  expect(hookResult.structuredContent).toBe(structuredContent);
  expect(hookResult.isError).toBe(true);
  expect(hookResult.details).toBe(event.details);
  expect(merged.isError).toBe(true);
  expect(merged.details).toBe(event.details);
  expect(merged.content.some((item: any) => item === image)).toBe(true);
  expect(handle).toBeTruthy();
  const raw = await tools.get("cot_get").execute("test", { handle, offset: 0, limit: 100 });
  expect(raw.content[0].text).toContain(body);
});

test("matched and unmatched read/grep previews fit their complete-response limit", async () => {
  const previous = await setCOTLimit("Regular output preview limit:", 240);
  const lines = Array.from({ length: 80 }, (_, i) => "line-" + String(i).padStart(3, "0") + ": " + "context ".repeat(6));
  const body = lines.join("\n");
  const check = async (toolName: "read" | "grep", matched: boolean) => {
    const event = {
      toolName,
      input: toolName === "read" ? { path: "budget-fixture.txt" } : { pattern: "line", path: "src" },
      content: [{ type: "text", text: body }],
      ...(toolName === "read" ? { structuredContent: body } : {}),
      sessionId: "line-budget-" + toolName + "-" + matched,
      isError: false,
    };
    const result = await events.get("tool_result")(event, {});
    const response = result.content[0].text;
    const handle = response.match(/cot_get\(\{handle:"([a-f0-9-]{36})"/)?.[1];
    const visibleRows = response.split("\n").filter((line: string) => /^line-\d{3}:/.test(line));
    expect(response.length).toBeLessThanOrEqual(240);
    expect(response).toMatch(/(?:\d+ lines omitted|omitted \d+ of \d+ preview lines)/i);
    expect(handle).toBeTruthy();
    expect(response).toContain('cot_get({handle:"' + handle + '",offset:0,limit:100})');
    expect(visibleRows.every((line: string) => lines.includes(line))).toBe(true);
    if (toolName === "read") expect(result.structuredContent).toBe(response);
    const raw = await tools.get("cot_get").execute("test", { handle, offset: 0, limit: 100 });
    expect(raw.content[0].text).toContain(body);
  };

  try {
    await check("read", false);
    await check("grep", false);
    for (const toolName of ["read", "grep"] as const) {
      const saved = await tools.get("cot_save_filter").execute("test", {
        name: "test-" + toolName + "-budget",
        description: "line preview budget test",
        spec: { type: "truncate", maxLines: 100, headLines: 10, tailLines: 10 },
        selector: { toolName },
      });
      expect(saved.content[0].text).toContain("Saved filter");
    }
    await check("read", true);
    await check("grep", true);
  } finally {
    await setCOTLimit("Regular output preview limit:", previous);
  }
});

test("characterizes the nested Bash JSON consumer contract after COT replacement", async () => {
  const json = JSON.stringify({
    status: "ok",
    items: Array.from({ length: 160 }, (_, i) => ({ id: i, value: "payload-" + String(i).padStart(3, "0") + "-".repeat(24) })),
  });
  expect(json.length).toBeGreaterThan(2048);

  const result = await events.get("tool_result")({
    toolName: "bash",
    input: { command: "custom-json-producer --fixture" },
    content: [{ type: "text", text: json }],
    structuredContent: { output: json, truncated: false, exit_code: 0, wall_time_seconds: 0.1 },
    sessionId: "nested-bash-json-consumer",
    isError: false,
  }, {});

  // Pi Codemode resolves outputSchema tools to structuredContent. This records current behavior only;
  // whether nested JSON consumers should instead receive parseable raw output is unresolved.
  const nestedValue = result.structuredContent;
  expect(nestedValue.output).toBe(result.content[0].text);
  expect(nestedValue.output).not.toBe(json);
  expect(() => JSON.parse(nestedValue.output)).toThrow();

  const handle = nestedValue.output.match(/output handle ([a-z0-9-]+)/i)?.[1];
  expect(handle).toBeTruthy();
  const raw = await tools.get("cot_get").execute("test", { handle, offset: 0, limit: 100 });
  expect(raw.content[0].text).toContain(json);
  expect(nestedValue).toMatchObject({ truncated: false, exit_code: 0, wall_time_seconds: 0.1 });
});

test("COT prompt recommends native file tools and Bash for shell work", () => {
  const { systemPrompt } = events.get("before_agent_start")({ systemPrompt: "base" }, {});
  expect(systemPrompt).toContain("Use suitable native Pi read, grep, edit, and write tools normally.");
  expect(systemPrompt).toContain("Use Bash for command execution, pipelines, or when native tools do not fit.");
  expect(systemPrompt).toContain("COT already bounds results, so do not wrap file operations in Bash solely to reduce output.");
});

test("bare /cot opens settings and /cot learn reports when samples are missing", async () => {
  let notified = "";
  let menuOptions: string[] = [];
  const ctx = {
    hasUI: true,
    modelRegistry: { getAvailable: () => [] },
    ui: {
      async select(_title: string, options: string[]) {
        if (_title === "COT settings") menuOptions = options;
        return "Close";
      },
      notify(message: string) { notified = message; },
      async input() { return undefined; },
      async confirm() { return false; },
    },
  };
  await commands.get("cot").handler("", ctx);
  for (const setting of ["Adaptive profile learning", "Profile-generation model", "Built-in filters", "Regular output preview limit", "Codemode inline limit", "Output retention", "Storage warning threshold"]) {
    expect(menuOptions.some(option => option.includes(setting))).toBe(true);
  }
  await commands.get("cot").handler("learn", ctx);
  expect(notified).toContain("No eligible captured outputs");
  await commands.get("cot").handler("settings", ctx);
  expect(notified).toContain("Usage: /cot");
});
