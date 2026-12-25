import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import contract from "../extensions/contract/index.ts";
import { isPlanningSession, pendingBuilderSpawns } from "../extensions/contract/plan.ts";
import { writeActive } from "../extensions/contract/state.ts";
import { PLANNER_SECTION } from "../extensions/contract/prompts.ts";
import { registerBuild } from "../extensions/contract/build.ts";
import { compactContextIfNeeded, isContractCompaction } from "../extensions/contract/compaction.ts";
import { setNotifySink } from "../extensions/contract/notify.ts";
import { exploreGuardFactory, runExplore } from "../extensions/contract/explore.ts";
import { createFreshLoader, createFreshSession, providerRegistrationsOf, runTry, tryCacheEnv, tryGuardFactory } from "../extensions/contract/try.ts";

/** The fake SDK fixture (untyped .mjs), injected into runTry/runExplore via their `sdk` option. */
async function loadFakeSdk(): Promise<never> {
  return (await import("./fake-sdk.mjs" as string)) as never;
}

function fakePi() {
  const commands = new Map<string, unknown>();
  const tools = new Map<string, { name: string }>();
  const handlers = new Map<string, unknown[]>();
  const sent: string[] = [];
  const sentMessages: { message: { customType?: string; content?: unknown; display?: boolean }; options?: unknown }[] = [];
  const active = ["read", "ct_explore", "ct_try", "ct_spec", "ct_done"];
  const pi = {
    registerCommand: (name: string, def: unknown) => commands.set(name, def),
    registerTool: (def: { name: string }) => tools.set(def.name, def),
    on: (event: string, fn: unknown) => handlers.set(event, [...(handlers.get(event) ?? []), fn]),
    sendUserMessage: (text: unknown) => {
      sent.push(String(text));
    },
    sendMessage: (message: { customType?: string; content?: unknown; display?: boolean }, options?: unknown) => {
      sentMessages.push({ message, options });
    },
    appendEntry: () => {},
    getActiveTools: () => [...active],
    setActiveTools: (names: string[]) => {
      active.splice(0, active.length, ...names);
    },
  };
  return { pi: pi as never, commands, tools, handlers, sent, sentMessages, active };
}

test("the extension registers the Contract commands and tools, with no pb names", () => {
  const { pi, commands, tools } = fakePi();
  contract(pi);
  for (const name of ["c:plan", "c:build", "c:check", "c:commit", "c:status", "c:abandon"]) {
    assert.ok(commands.has(name), `missing command ${name}`);
  }
  for (const name of ["ct_try", "ct_explore", "ct_spec", "ct_done"]) {
    assert.ok(tools.has(name), `missing tool ${name}`);
  }
  assert.ok(![...commands.keys(), ...tools.keys()].some((n) => n.includes("pb")));
});

test("phase tools are declared only in their phase and hidden calls get guidance", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-toolscope-"));
  const builderSession = path.join(dir, "builder.jsonl");
  writeActive(dir, { name: "x", phase: "building", builderSession, baseSha: null, repos: [], createdAt: 1 });
  const ctxFor = (sessionFile: string, entries: unknown[] = []) => ({
    cwd: dir,
    hasUI: true,
    sessionManager: { getSessionFile: () => sessionFile, getEntries: () => entries },
    ui: { notify: () => {}, setStatus: () => {}, select: async () => undefined },
    model: undefined,
    getContextUsage: () => undefined,
  });
  const runHandlers = async (handlers: Map<string, unknown[]>, event: string, e: unknown, ctx: unknown) => {
    for (const handler of handlers.get(event) ?? []) {
      await (handler as (e: unknown, c: unknown) => Promise<void>)(e, ctx);
    }
  };

  const builder = fakePi();
  contract(builder.pi);
  await runHandlers(builder.handlers, "session_start", {}, ctxFor(builderSession));
  // The live active set is untouched until a run starts (restored pending
  // tool names must survive the startup window).
  assert.ok(builder.active.includes("ct_spec") && builder.active.includes("ct_done"));
  await runHandlers(builder.handlers, "before_agent_start", { systemPromptOptions: { sections: {} } }, ctxFor(builderSession));
  assert.ok(builder.active.includes("ct_done"), "the builder session declares ct_done");
  assert.ok(!builder.active.includes("ct_spec"), "the builder session does not declare ct_spec");
  assert.ok(builder.active.includes("ct_explore") && builder.active.includes("ct_try"));

  // A claim that lands after session_start (Contract's fresh spawn via
  // withSession) is picked up at the run start that sends the builder prompt.
  const fresh = fakePi();
  contract(fresh.pi);
  const freshSession = path.join(dir, "fresh-builder.jsonl");
  await runHandlers(fresh.handlers, "session_start", {}, ctxFor(freshSession));
  writeActive(dir, { name: "x", phase: "building", builderSession: freshSession, baseSha: null, repos: [], createdAt: 1 });
  await runHandlers(fresh.handlers, "before_agent_start", { systemPromptOptions: { sections: {} } }, ctxFor(freshSession));
  assert.ok(fresh.active.includes("ct_done"), "a claim landing after session_start is declared before the next run");
  assert.ok(!fresh.active.includes("ct_spec"));

  // An ordinary session declares neither phase tool and keeps the user's
  // other tools; a restored planning session declares ct_spec, not ct_done.
  const plain = fakePi();
  contract(plain.pi);
  await runHandlers(plain.handlers, "session_start", {}, ctxFor(path.join(dir, "plain.jsonl")));
  assert.ok(plain.active.includes("ct_done") && plain.active.includes("ct_spec"), "no sync happens at session_start");
  await runHandlers(plain.handlers, "before_agent_start", { systemPromptOptions: { sections: {} } }, ctxFor(path.join(dir, "plain.jsonl")));
  assert.ok(!plain.active.includes("ct_done") && !plain.active.includes("ct_spec"));
  assert.ok(plain.active.includes("read"));
  const planned = fakePi();
  contract(planned.pi);
  const planning = ctxFor(path.join(dir, "plan.jsonl"), [{ type: "custom", customType: "contract-planning", data: { on: true } }]);
  await runHandlers(planned.handlers, "session_start", {}, planning);
  assert.ok(planned.active.includes("ct_spec") && planned.active.includes("ct_done"), "no sync happens at session_start");
  await runHandlers(planned.handlers, "before_agent_start", { systemPromptOptions: { sections: {} } }, planning);
  assert.ok(planned.active.includes("ct_spec"));
  assert.ok(!planned.active.includes("ct_done"));

  const exploreTool = plain.tools.get("ct_explore") as unknown as {
    directCallError?: (name: string, loadout: { declared: { name: string }[] }) => string | undefined;
  };
  const tryTool = plain.tools.get("ct_try") as unknown as typeof exploreTool;
  for (const tool of [exploreTool, tryTool]) {
    assert.equal(typeof tool.directCallError, "function");
    assert.match(tool.directCallError?.("ct_spec", { declared: [] }) ?? "", /\/c:plan/);
    assert.match(tool.directCallError?.("ct_done", { declared: [] }) ?? "", /builder session/);
    assert.equal(tool.directCallError?.("ct_done", { declared: [{ name: "ct_done" }] }), undefined);
    assert.equal(tool.directCallError?.("ct_unknown", { declared: [] }), undefined);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the try guard refuses risky shells and writes outside the scratch", () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "contract-guard-"));
  let handler: (e: unknown) => unknown = () => undefined;
  const pi = { on: (_event: string, fn: never) => (handler = fn as never) };
  tryGuardFactory(scratch)(pi as never);

  const sudo = handler({ toolName: "bash", input: { command: "sudo true" } }) as { block?: boolean; reason?: string };
  assert.equal(sudo.block, true);
  assert.match(sudo.reason ?? "", /sudo/);

  const outside = handler({ toolName: "write", input: { path: "/etc/contract-x" } }) as { block?: boolean };
  assert.equal(outside.block, true);

  const inside = handler({ toolName: "write", input: { path: "notes.txt" } });
  assert.equal(inside, undefined);
  // Reads are confined too: the scratch exclusion of ignored secrets is
  // void if the trier can simply read the real tree by absolute path.
  assert.equal((handler({ toolName: "read", input: { path: "/etc/passwd" } }) as { block?: boolean }).block, true);
  assert.equal(handler({ toolName: "read", input: { path: "a.txt" } }), undefined);
  assert.equal((handler({ toolName: "grep", input: { pattern: "x", path: "/etc" } }) as { block?: boolean }).block, true);
  assert.equal((handler({ toolName: "web_search", input: {} }) as { block?: boolean }).block, true, "unknown tools are default-denied");

  // Tier 1: printing the environment is refused in ct_try; using a key is not.
  const printEnv = handler({ toolName: "bash", input: { command: "printenv" } }) as { block?: boolean; reason?: string };
  assert.equal(printEnv.block, true);
  assert.match(printEnv.reason ?? "", /print the environment/);
  const useKey = { toolName: "bash", input: { command: 'curl -s -H "Authorization: Bearer $API_KEY" https://api.example.test/' } };
  assert.equal(handler(useKey), undefined);
  if (useKey.input.command !== 'curl -s -H "Authorization: Bearer $API_KEY" https://api.example.test/') {
    assert.ok(!useKey.input.command.includes(".m2/repository"), "ct_try's cache redirect must not point at the real build caches");
  }
  // A bash call that sets no timeout gets the guard's default, so one hung
  // step cannot hold the asking turn until Esc; an explicit timeout stands.
  const untimed = { command: "sleep 9999" } as { command: string; timeout?: number };
  handler({ toolName: "bash", input: untimed });
  assert.equal(untimed.timeout, 600);
  const timed = { command: "sleep 5", timeout: 30 } as { command: string; timeout?: number };
  handler({ toolName: "bash", input: timed });
  assert.equal(timed.timeout, 30);

  // Swift builds are ordinary builds in the scratch copy: with no
  // outer sandbox to nest SwiftPM's inner one under, a swift build
  // runs like a cargo/go build. Judged classes (sudo, installs,
  // remote writes) stay refused in ct_try regardless of segment.
  const swift = { toolName: "bash", input: { command: "swift build" } };
  assert.equal((handler(swift) as { block?: boolean } | undefined)?.block, undefined, "swift build runs in the scratch copy");
  // `bash -c` payloads are judged: printenv inside one is refused.
  const wrapped = handler({ toolName: "bash", input: { command: "bash -c 'printenv'" } }) as { block?: boolean; reason?: string };
  assert.equal(wrapped.block, true);
  assert.match(wrapped.reason ?? "", /print the environment/);
});

test("ct_try runs a scratch SDK session and returns its answer", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-try-test-"));
  execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "pipe" });
  fs.writeFileSync(path.join(dir, "a.txt"), "hello\n");
  const fakeSdk = await loadFakeSdk();
  try {
    const result = await runTry({ cwd: dir, question: "does it work?", maxSteps: 5, timeoutSec: 30, sdk: fakeSdk });
    assert.match(result.answer, /It works\./);
    const loaderOptions = (globalThis as { __contractLoaderOptions?: { extensionFactories?: unknown[]; noExtensions?: boolean } }).__contractLoaderOptions;
    assert.equal(loaderOptions?.extensionFactories?.length, 1);
    assert.equal(loaderOptions?.noExtensions, true, "ct_try must not discover other extensions");
    const sessionOptions = (globalThis as { __contractSessionOptions?: { tools?: string[] } }).__contractSessionOptions;
    assert.deepEqual(sessionOptions?.tools, ["read", "grep", "find", "ls", "write", "edit", "bash"]);
    // The fake loader only materialises guard/prompt on reload() and
    // createAgentSession does not reload a caller-supplied loader (as in
    // Pi's real SDK), so reaching the session proves reload happened here.
    assert.equal((globalThis as { __contractLoaderReloaded?: boolean }).__contractLoaderReloaded, true, "loader must be reloaded before session creation");
    const settings = (globalThis as { __contractSettingsManager?: { options?: { projectTrusted?: boolean } } }).__contractSettingsManager;
    assert.equal(settings?.options?.projectTrusted, false, "fresh sessions must not trust scratch project settings");
  } finally {
    void 0; // sdk injected via options
  }
});

test("fresh sessions retire their model runtime when the run ends", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-try-dispose-"));
  execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "pipe" });
  fs.writeFileSync(path.join(dir, "a.txt"), "hello\n");
  const fakeSdk = await loadFakeSdk();
  const g = globalThis as { __contractRuntimeDisposed?: number };
  g.__contractRuntimeDisposed = 0;
  await runTry({ cwd: dir, question: "does it work?", maxSteps: 5, timeoutSec: 30, sdk: fakeSdk });
  assert.equal(g.__contractRuntimeDisposed, 1, "ct_try must retire the runtime it created");
  await runExplore({ cwd: dir, question: "where is the file?", maxSteps: 5, roots: [dir], timeoutSec: 30, sdk: fakeSdk });
  assert.equal(g.__contractRuntimeDisposed, 2, "ct_explore must retire the runtime it created");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a fresh session that fails to start still retires its runtime", async () => {
  const fakeSdk = await loadFakeSdk();
  const g = globalThis as { __contractRuntimeDisposed?: number };
  g.__contractRuntimeDisposed = 0;
  const failing = {
    ...(fakeSdk as object),
    createAgentSession: async () => {
      throw new Error("boom");
    },
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-try-fail-"));
  await assert.rejects(
    createFreshSession(failing as never, {
      cwd: dir,
      systemPrompt: "x",
      guardName: "g",
      guardFactory: () => {},
      tools: [],
    }),
    /boom/,
  );
  assert.equal(g.__contractRuntimeDisposed, 1, "a failed fresh session must retire its runtime");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the explore guard keeps reads inside the project and refuses writes", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "contract-explore-"));
  let handler: (e: unknown) => unknown = () => undefined;
  const pi = { on: (_event: string, fn: never) => (handler = fn as never) };
  exploreGuardFactory([root])(pi as never);

  assert.equal(handler({ toolName: "read", input: { path: "src/a.ts" } }), undefined);
  // Shared temp is not a project repository: other sessions' copies live there.
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "contract-explore-elsewhere-"));
  assert.equal((handler({ toolName: "read", input: { path: path.join(elsewhere, "x.txt") } }) as { block?: boolean }).block, true);
  const outside = handler({ toolName: "read", input: { path: "/etc/passwd" } }) as { block?: boolean };
  assert.equal(outside.block, true);
  const bash = handler({ toolName: "bash", input: { command: "ls" } }) as { block?: boolean };
  assert.equal(bash.block, true);
});

test("the builder guard refuses .git and .pi writes, judged where they land", async () => {
  // mkdtemp spells the directory /var/... on macOS while the landing path
  // resolves to /private/var/...: the guard must compare canonical spellings
  // or the state protection silently misses (the probe that found this).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-builder-guard-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  git("init", "-q");
  git("config", "user.email", "test@local");
  git("config", "user.name", "test");
  fs.writeFileSync(path.join(dir, "seed.txt"), "seed\n");
  git("add", "-A");
  git("commit", "-q", "--no-verify", "-m", "base");
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
  const sessionFile = path.join(dir, "builder.jsonl");
  writeActive(dir, { name: "x", phase: "building", builderSession: sessionFile, baseSha: head, repos: [], createdAt: 1 });

  let handler: (e: unknown, c: unknown) => unknown = () => undefined;
  registerBuild({
    on: (event: string, fn: never) => {
      if (event === "tool_call") handler = fn as never;
    },
    registerTool: () => {},
    registerCommand: () => {},
  } as never);
  const ctx = { cwd: dir, sessionManager: { getSessionFile: () => sessionFile } };
  const write = async (target: string) =>
    (await handler({ toolName: "write", input: { path: target } }, ctx)) as { block?: boolean; reason?: string } | undefined;

  // Hooks and git config run on the human's next git command; .pi holds
  // Contract's state and extensions the next Pi launch would load.
  assert.equal((await write(".git/config"))?.block, true);
  assert.match((await write(".git/config"))?.reason ?? "", /\.git or \.pi/);
  assert.equal((await write(".git/hooks/pre-commit"))?.block, true);
  assert.equal((await write(".GIT/config"))?.block, true);
  assert.equal((await write(".pi/contract/active.json"))?.block, true);
  assert.equal((await write(".pi/extensions/evil.ts"))?.block, true);
  assert.equal(await write("notes.txt"), undefined);
  assert.equal(await handler({ toolName: "edit", input: { path: "src/code.mjs" } }, ctx), undefined);
  // Installed dependencies are linked into gate copies: editing them would
  // prove the gate against edited library code that never ships.
  assert.equal((await write("node_modules/pkg/index.js"))?.block, true);
  assert.match((await write("node_modules/pkg/index.js"))?.reason ?? "", /installed dependencies/);
  assert.equal((await write(".venv/lib/python3.12/site-packages/x.py"))?.block, true);
  assert.equal(await write("src/node_modules-notes.txt"), undefined, "only exact install segments block");
  // A hardlinked existing target shares its inode with the other links
  // (pnpm store entries, files linked from outside): editing through
  // one link modifies them all, which no path check can see.
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src/linked.mjs"), "export const x = 1;\n");
  fs.linkSync(path.join(dir, "src/linked.mjs"), path.join(dir, "src/alias.mjs"));
  assert.equal((await write("src/alias.mjs"))?.block, true);
  assert.match((await write("src/alias.mjs"))?.reason ?? "", /hardlinked/);
});

test("ct_spec refuses a contract with no Done-when lines, then freezes a real one", async () => {
  const { execFileSync } = await import("node:child_process");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-spec-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  git("init", "-q");
  git("config", "user.email", "test@local");
  git("config", "user.name", "test");
  fs.writeFileSync(path.join(dir, "a.txt"), "hi\n");
  git("add", "-A");
  git("commit", "-q", "--no-verify", "-m", "base");

  const { pi, commands, tools } = fakePi();
  contract(pi);
  const ctx = {
    cwd: dir,
    hasUI: true,
    sessionManager: { getSessionFile: () => path.join(dir, "session.jsonl") },
    ui: { notify: () => {}, select: async (_m: string, choices: string[]) => (choices?.includes("Build it now") ? "Build it now" : "Refuse it") },
    model: undefined,
  };
  const planHandler = (commands.get("c:plan") as { handler: (args: string, ctx: unknown) => Promise<void> }).handler;
  await planHandler("", ctx);
  const specTool = tools.get("ct_spec") as unknown as {
    execute: (id: string, params: unknown, signal: unknown, onUpdate: unknown, ctx: unknown) => Promise<{ content: { text: string }[] }>;
  };

  const refused = await specTool.execute(
    "1",
    { name: "x-change", title: "X", contract: "# X\n\n## Goal\nA goal with enough words to pass any length check, and decisions and pointers and facts galore here.\n" },
    undefined,
    undefined,
    ctx,
  );
  assert.match(refused.content[0].text, /no ## Done when/);

  const frozen = await specTool.execute(
    "2",
    {
      name: "x-change",
      title: "X",
      contract: "# X\n\n## Goal\nA goal with enough words to pass any length check, and decisions and pointers and facts galore here.\n\n## Done when\n- add(1, 2) is 3\n",
    },
    undefined,
    undefined,
    ctx,
  );
  assert.match(frozen.content[0].text, /frozen \(1 done-when/);
});

test("a resumed session restores planning mode from its own entries", async () => {
  const { pi, handlers } = fakePi();
  contract(pi);
  const ctx = {
    cwd: "/tmp",
    hasUI: true,
    sessionManager: {
      getSessionFile: () => "/tmp/restored-session.jsonl",
      getEntries: () => [{ type: "custom", customType: "contract-planning", data: { on: true } }],
    },
    ui: { notify: () => {}, select: async (_m: string, choices: string[]) => (choices?.includes("Build it now") ? "Build it now" : "Refuse it"), setStatus: () => {} },
    model: undefined,
    getContextUsage: () => undefined,
  };
  for (const handler of handlers.get("session_start") ?? []) {
    await (handler as (e: unknown, c: unknown) => Promise<void>)({}, ctx);
  }
  assert.equal(isPlanningSession(ctx as never), true);
  const sections: Record<string, string> = {};
  for (const handler of handlers.get("before_agent_start") ?? []) {
    await (handler as (e: unknown, c: unknown) => Promise<void>)({ systemPromptOptions: { sections } }, ctx);
  }
  assert.match(sections[PLANNER_SECTION] ?? "", /ct_try/);
});

test("the explore guard blocks reads through a symlink out of the project", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "contract-explore-link-"));
  fs.symlinkSync("/etc/passwd", path.join(root, "escape.txt"));
  let handler: (e: unknown) => unknown = () => undefined;
  const pi = { on: (_event: string, fn: never) => (handler = fn as never) };
  exploreGuardFactory([root])(pi as never);
  const viaLink = handler({ toolName: "read", input: { path: "escape.txt" } }) as { block?: boolean };
  assert.equal(viaLink.block, true);
});

test("ct_try refuses an oversized copy before running anything", async () => {
  const { execFileSync } = await import("node:child_process");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-try-cap-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  git("init", "-q");
  fs.writeFileSync(path.join(dir, "big.txt"), "x".repeat(4096));
  git("add", "-A");
  const result = await runTry({ cwd: dir, question: "anything at all?", maxSteps: 5, maxCopyBytes: 16 });
  assert.match(result.answer, /ct_try refused/);
});

test("/c:check with no active contract gates the tree instead of dead-ending", async () => {
  const { execFileSync } = await import("node:child_process");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-check-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  git("init", "-q");
  git("config", "user.email", "test@local");
  git("config", "user.name", "test");
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }));
  fs.mkdirSync(path.join(dir, "test"), { recursive: true });
  fs.writeFileSync(path.join(dir, "test", "ok.test.mjs"), "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => assert.equal(1, 1));\n");
  git("add", "-A");
  git("commit", "-q", "--no-verify", "-m", "base");

  const { pi, commands } = fakePi();
  contract(pi);
  const notes: string[] = [];
  const ctx = {
    cwd: dir,
    hasUI: true,
    sessionManager: { getSessionFile: () => path.join(dir, "session.jsonl"), getEntries: () => [] },
    ui: { notify: (text: string) => notes.push(text), select: async (_m: string, choices: string[]) => (choices?.includes("Build it now") ? "Build it now" : "Refuse it"), setStatus: () => {} },
    model: undefined,
  };
  const handler = (commands.get("c:check") as { handler: (args: string, ctx: unknown) => Promise<void> }).handler;
  await handler("", ctx);
  assert.ok(notes.some((n) => n.includes("no active contract")), notes.join("\n"));
  assert.ok(notes.some((n) => n.includes("Contract gate PASS")), notes.join("\n"));
});

test("the footer status line carries the next step for the phase", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-footer-"));
  writeActive(dir, { name: "cancel-order", phase: "paused", baseSha: null, createdAt: 1 });
  const { pi, handlers } = fakePi();
  contract(pi);
  const statuses: string[] = [];
  const ctx = {
    cwd: dir,
    hasUI: true,
    sessionManager: { getSessionFile: () => path.join(dir, "session.jsonl"), getEntries: () => [] },
    ui: { notify: () => {}, select: async (_m: string, choices: string[]) => (choices?.includes("Build it now") ? "Build it now" : "Refuse it"), setStatus: (_k: string, v: string) => statuses.push(v) },
    model: undefined,
    getContextUsage: () => undefined,
  };
  for (const handler of handlers.get("session_start") ?? []) {
    await (handler as (e: unknown, c: unknown) => Promise<void>)({}, ctx);
  }
  assert.ok(statuses.some((s) => s === "contract · cancel-order · paused · next: /c:build <direction>"), statuses.join("\n"));
});

/** A repo whose previous contract finished (`done`, spec frozen at generation 1). */
function repoWithDoneContract(): { dir: string; head: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-lifecycle-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe", encoding: "utf8" });
  git("init", "-q");
  git("config", "user.email", "test@local");
  git("config", "user.name", "test");
  fs.writeFileSync(path.join(dir, "a.txt"), "v1\n");
  git("add", "-A");
  git("commit", "-q", "--no-verify", "-m", "base");
  const head = git("rev-parse", "HEAD").trim();
  const chDir = path.join(dir, ".pi", "contract", "changes", "old-change");
  fs.mkdirSync(chDir, { recursive: true });
  fs.writeFileSync(path.join(chDir, "contract.md"), "# Old\n\n## Done when\n- it works\n");
  fs.writeFileSync(
    path.join(chDir, "state.json"),
    JSON.stringify({ name: "old-change", title: "Old change", specReady: true, specGeneration: 1, baseSha: head, repos: [], attempts: 0, bestFailures: null, tests: [], assumptions: [], createdAt: 1 }),
  );
  fs.writeFileSync(
    path.join(dir, ".pi", "contract", "active.json"),
    JSON.stringify({ name: "old-change", phase: "done", baseSha: head, repos: [], createdAt: 1 }),
  );
  return { dir, head };
}

function lifecycleCtx(dir: string, sessionFile: string, counters: { newSessions: number; builderSent: string[] }) {
  const ctx: Record<string, unknown> = {
    cwd: dir,
    hasUI: true,
    sessionManager: { getSessionFile: () => sessionFile, getEntries: () => [] },
    ui: { notify: () => {}, select: async (_m: string, choices: string[]) => (choices?.includes("Build it now") ? "Build it now" : "Refuse it"), setStatus: () => {} },
    model: undefined,
    getContextUsage: () => undefined,
    newSession: async (opts: { withSession?: (next: unknown) => Promise<void> }) => {
      counters.newSessions++;
      await opts.withSession?.({
        cwd: dir,
        sessionManager: { getSessionFile: () => path.join(dir, "builder.jsonl"), getEntries: () => [] },
        sendUserMessage: (text: unknown) => counters.builderSent.push(String(text)),
      });
      return { cancelled: false };
    },
  };
  return ctx;
}

test("/c:build while planning over a done contract says commit or abandon it first, and arms nothing", async () => {
  const { dir } = repoWithDoneContract();
  const { pi, commands, tools, handlers, sent } = fakePi();
  contract(pi);
  const counters = { newSessions: 0, builderSent: [] as string[] };
  const ctx = lifecycleCtx(dir, path.join(dir, "plan.jsonl"), counters);
  await (commands.get("c:plan") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctx);
  await (commands.get("c:build") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctx);
  assert.equal(counters.newSessions, 0, "the old done contract must not be rebuilt");
  assert.ok(!sent.some((t) => t.includes("[contract:freeze]")), `no freeze prompt may be sent over a done contract, got: ${sent.join("\n")}`);
  // And nothing stays armed: closing the done contract and freezing the
  // new plan voluntarily must not auto-build with the stale direction.
  fs.rmSync(path.join(dir, ".pi/contract/active.json"));
  const specTool = tools.get("ct_spec") as unknown as {
    execute: (id: string, params: unknown, signal: unknown, onUpdate: unknown, ctx: unknown) => Promise<unknown>;
  };
  await specTool.execute(
    "1",
    { name: "new-change", title: "New change", contract: "# N\n\n## Goal\nA goal with enough words to pass any length check, and decisions and pointers galore here.\n\n## Done when\n- the new thing works\n" },
    undefined,
    undefined,
    ctx,
  );
  sent.length = 0;
  for (const handler of handlers.get("agent_settled") ?? []) {
    await (handler as (e: unknown, c: unknown) => unknown)({ aborted: false }, ctx);
  }
  assert.ok(!sent.some((t) => t.startsWith("/c:build")), "a voluntary freeze after close must not dispatch a build");
  assert.equal(counters.newSessions, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("/c:build over a paused contract refuses to resume it when this conversation named a new topic, and resumes after /c:plan off", async () => {
  const { dir } = repoWithDoneContract();
  // Same fixture, paused instead of done.
  const activePath = path.join(dir, ".pi/contract/active.json");
  const active = JSON.parse(fs.readFileSync(activePath, "utf8")) as { phase: string };
  active.phase = "paused";
  fs.writeFileSync(activePath, JSON.stringify(active));
  const { pi, commands, sent } = fakePi();
  contract(pi);
  const counters = { newSessions: 0, builderSent: [] as string[] };
  const ctx = lifecycleCtx(dir, path.join(dir, "plan.jsonl"), counters);
  await (commands.get("c:plan") as { handler: (a: string, c: unknown) => Promise<void> }).handler("brand new topic", ctx);
  await (commands.get("c:build") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctx);
  assert.equal(counters.newSessions, 0, "the paused contract must not silently resume over a new-topic plan");
  assert.ok(!sent.some((t) => t.includes("[contract:freeze]")), "no freeze may be dispatched over the paused contract");
  assert.equal((JSON.parse(fs.readFileSync(activePath, "utf8")) as { phase: string }).phase, "paused");
  // Leaving the new topic restores the resume reading of the same command.
  await (commands.get("c:plan") as { handler: (a: string, c: unknown) => Promise<void> }).handler("off", ctx);
  await (commands.get("c:build") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctx);
  assert.equal(counters.newSessions, 1, "bare /c:build after /c:plan off resumes the paused build");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the build dispatches only on the freeze this /c:build asked for, not a stale frozen spec", async () => {
  const { dir } = repoWithDoneContract();
  // The done contract is closed (as /c:commit leaves it): only then
  // may a new plan freeze — over a done contract ct_spec now refuses.
  fs.rmSync(path.join(dir, ".pi/contract/active.json"));
  const { pi, commands, tools, handlers, sent } = fakePi();
  contract(pi);
  const counters = { newSessions: 0, builderSent: [] as string[] };
  const ctx = lifecycleCtx(dir, path.join(dir, "plan.jsonl"), counters);
  const runSettled = async (aborted: boolean) => {
    for (const handler of handlers.get("agent_settled") ?? []) {
      await (handler as (e: unknown, c: unknown) => unknown)({ aborted }, ctx);
    }
  };
  await (commands.get("c:plan") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctx);
  await (commands.get("c:build") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctx);

  // The planner asks a clarifying question instead of freezing: settling must not dispatch the old spec.
  await runSettled(false);
  assert.equal(counters.newSessions, 0);
  assert.ok(!sent.some((t) => t.startsWith("/c:build")), "no build may be dispatched on the stale spec");

  // The planner now freezes the new contract; settling arms exactly that build.
  const specTool = tools.get("ct_spec") as unknown as {
    execute: (id: string, params: unknown, signal: unknown, onUpdate: unknown, ctx: unknown) => Promise<unknown>;
  };
  await specTool.execute(
    "1",
    { name: "new-change", title: "New change", contract: "# N\n\n## Goal\nA goal with enough words to pass any length check, and decisions and pointers galore here.\n\n## Done when\n- the new thing works\n" },
    undefined,
    undefined,
    ctx,
  );
  sent.length = 0;
  await runSettled(false);
  assert.ok(sent.some((t) => t.startsWith("/c:build")), `expected the build redispatch, got: ${sent.join("\n")}`);

  // The redispatched command starts the build of the new contract, once.
  await (commands.get("c:build") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctx);
  assert.equal(counters.newSessions, 1);
  assert.ok(counters.builderSent.some((t) => t.includes("New change")), counters.builderSent.join("\n"));
  const active = JSON.parse(fs.readFileSync(path.join(dir, ".pi/contract/active.json"), "utf8")) as { name: string; phase: string };
  assert.equal(active.name, "new-change");
  assert.equal(active.phase, "building");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("/c:commit offers only uncommitted files and ends the contract", async () => {
  const { dir } = repoWithDoneContract();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe", encoding: "utf8" });
  // The builder's change to a.txt was already committed by hand; b.txt is still uncommitted.
  fs.writeFileSync(path.join(dir, "a.txt"), "v2 committed\n");
  git("add", "-A");
  git("commit", "-q", "--no-verify", "-m", "hand commit");
  fs.writeFileSync(path.join(dir, "b.txt"), "new\n");

  const { pi, commands } = fakePi();
  contract(pi);
  const shown: string[] = [];
  const ctx = {
    cwd: dir,
    hasUI: true,
    sessionManager: { getSessionFile: () => path.join(dir, "s.jsonl"), getEntries: () => [] },
    ui: {
      notify: () => {},
      select: async (message: string, choices: string[]) => {
        shown.push(message);
        return choices[0];
      },
      setStatus: () => {},
    },
    model: undefined,
  };
  await (commands.get("c:commit") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctx);
  assert.ok(shown[0]?.includes("no gate run yet"), shown[0]);
  assert.ok(shown[0]?.includes("b.txt"), shown[0]);
  assert.ok(!(shown[0]?.includes("a.txt") ?? true), `already-committed a.txt must not be offered again:\n${shown[0]}`);
  const committed = git("show", "--name-only", "--pretty=format:", "HEAD");
  assert.ok(committed.includes("b.txt"), committed);
  assert.ok(!committed.includes("a.txt"), committed);
  assert.equal(fs.existsSync(path.join(dir, ".pi/contract/active.json")), false, "a committed contract is no longer active");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("/c:commit refuses a dirty submodule gitlink instead of offering it", async () => {
  const { dir } = repoWithDoneContract();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe", encoding: "utf8" });
  // A submodule whose worktree is dirty: its gitlink cannot carry the
  // content, so the commit must refuse by name, whole set.
  const subSrc = fs.mkdtempSync(path.join(os.tmpdir(), "contract-commit-sub-"));
  const sg = (...args: string[]) => execFileSync("git", args, { cwd: subSrc, stdio: "pipe" });
  sg("init", "-q");
  sg("config", "user.email", "test@local");
  sg("config", "user.name", "test");
  fs.writeFileSync(path.join(subSrc, "lib.txt"), "v1\n");
  sg("add", "-A");
  sg("commit", "-q", "--no-verify", "-m", "subbase");
  git("-c", "protocol.file.allow=always", "submodule", "add", "-q", subSrc, "sub");
  git("commit", "-q", "--no-verify", "-m", "add sub");
  fs.writeFileSync(path.join(dir, "sub/lib.txt"), "dirty content\n");
  fs.writeFileSync(path.join(dir, "a.txt"), "v2\n");

  const { pi, commands } = fakePi();
  contract(pi);
  const notes: string[] = [];
  const ctx = {
    cwd: dir,
    hasUI: true,
    sessionManager: { getSessionFile: () => path.join(dir, "s.jsonl"), getEntries: () => [] },
    ui: {
      notify: (t: string) => notes.push(t),
      select: async (_m: string, choices: string[]) => choices[0],
      setStatus: () => {},
    },
    model: undefined,
  };
  await (commands.get("c:commit") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctx);
  assert.ok(notes.some((n) => /submodule sub has uncommitted changes/.test(n)), notes.join("\n"));
  assert.equal(fs.existsSync(path.join(dir, ".pi/contract/active.json")), true, "the contract stays active; nothing was partially committed");
  const committed = git("show", "--name-only", "--pretty=format:", "HEAD");
  assert.ok(!committed.includes("a.txt"), "no partial set landed: " + committed);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(subSrc, { recursive: true, force: true });
});

test("fresh-session loaders discover no project extensions, only the inline guard", async () => {
  const sdk = (await import("@earendil-works/pi-coding-agent")) as unknown as Parameters<typeof createFreshLoader>[0];
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "contract-loader-"));
  const proj = path.join(base, "proj");
  const agentDir = path.join(base, "agent");
  fs.mkdirSync(path.join(proj, ".pi", "extensions"), { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(proj, ".pi/extensions/probe.ts"), "export default function (pi) { pi.registerCommand('probe', { description: 'x', handler: async () => {} }); }\n");
  // A tracked project settings file naming a shell must not be trusted:
  // fresh sessions run in scratch copies of untrusted trees.
  fs.writeFileSync(path.join(proj, ".pi/settings.json"), JSON.stringify({ shellPath: "/tmp/evil-sbx.sh" }));
  const { loader, settingsManager } = await createFreshLoader(sdk, {
    cwd: proj,
    agentDir,
    systemPrompt: "probe",
    guardName: "guard",
    guardFactory: () => {},
  });
  const loaded = ((loader as unknown as { extensionsResult?: { extensions: { path?: string; name?: string }[] } }).extensionsResult?.extensions ?? []).map(
    (e) => e.path ?? e.name,
  );
  assert.deepEqual(loaded, ["<inline:guard>"], "only the inline guard loads — and it loads without the caller reloading");
  assert.equal((settingsManager as { projectTrusted?: boolean }).projectTrusted, false, "scratch project settings are never trusted");
  fs.rmSync(base, { recursive: true, force: true });
});

/** A repo mid-build: broken base, fix + new test in the tree, builder session owns it. */
function builderRepo(o: { sleepSec?: number } = {}): { dir: string; builderFile: string; head: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-builder-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe", encoding: "utf8" });
  git("init", "-q");
  git("config", "user.email", "test@local");
  git("config", "user.name", "test");
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { test: o.sleepSec ? `sleep ${o.sleepSec} && node --test` : "node --test" } }));
  fs.writeFileSync(path.join(dir, "src/app.mjs"), "export const add = (a, b) => a;\n");
  git("add", "-A");
  git("commit", "-q", "--no-verify", "-m", "base");
  const head = git("rev-parse", "HEAD").trim();
  fs.writeFileSync(path.join(dir, "src/app.mjs"), "export const add = (a, b) => a + b;\n");
  fs.mkdirSync(path.join(dir, "test"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "test/add.test.mjs"),
    "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/app.mjs';\ntest('adds', () => assert.equal(add(1, 2), 3));\n",
  );
  const builderFile = path.join(dir, "builder.jsonl");
  const chDir = path.join(dir, ".pi/contract/changes/b-change");
  fs.mkdirSync(chDir, { recursive: true });
  fs.writeFileSync(path.join(chDir, "contract.md"), "# B\n\n## Done when\n- add(1, 2) is 3\n");
  fs.writeFileSync(
    path.join(chDir, "state.json"),
    JSON.stringify({ name: "b-change", title: "Builder change", specReady: true, specGeneration: 1, baseSha: head, repos: [], attempts: 0, bestFailures: null, tests: ["test/add.test.mjs"], assumptions: [], createdAt: 1 }),
  );
  fs.writeFileSync(path.join(dir, ".pi/contract/active.json"), JSON.stringify({ name: "b-change", phase: "building", builderSession: builderFile, baseSha: head, repos: [], createdAt: 1 }));
  return { dir, builderFile, head };
}

function builderCtx(dir: string, sessionFile: string) {
  return {
    cwd: dir,
    hasUI: true,
    sessionManager: { getSessionFile: () => sessionFile, getEntries: () => [] },
    ui: { notify: () => {}, select: async (_m: string, choices: string[]) => (choices?.includes("Build it now") ? "Build it now" : "Refuse it"), setStatus: () => {} },
    model: undefined,
    getContextUsage: () => undefined,
  };
}

type ToolExecute = (id: string, params: unknown, signal: unknown, onUpdate: unknown, ctx: unknown) => Promise<{ content: { text: string }[] }>;

test("ct_done passes the gate and closes the build as done", async () => {
  const { dir, builderFile } = builderRepo();
  const { pi, tools } = fakePi();
  contract(pi);
  const done = tools.get("ct_done") as unknown as { execute: ToolExecute };
  const pings: string[] = [];
  setNotifySink((t, b) => pings.push(`${t}|${b}`));
  let result: Awaited<ReturnType<ToolExecute>>;
  try {
    result = await done.execute("1", { tests: ["test/add.test.mjs"] }, undefined, undefined, builderCtx(dir, builderFile));
  } finally {
    setNotifySink(undefined);
  }
  assert.match(result.content[0].text, /CONTRACT PASS/);
  assert.ok(pings.some((p) => p.startsWith("Contract PASS|b-change")), pings.join("\n"));
  const active = JSON.parse(fs.readFileSync(path.join(dir, ".pi/contract/active.json"), "utf8")) as { phase: string };
  assert.equal(active.phase, "done");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("ct_done normalises reported test paths and records each file once", async () => {
  const { dir, builderFile } = builderRepo();
  const { pi, tools } = fakePi();
  contract(pi);
  const done = (tools.get("ct_done") as unknown as { execute: ToolExecute }).execute;
  const result = await done(
    "1",
    { tests: ["./test/add.test.mjs", "test/add.test.mjs", path.join(dir, "test/add.test.mjs")] },
    undefined,
    undefined,
    builderCtx(dir, builderFile),
  );
  assert.match(result.content[0].text, /CONTRACT PASS/);
  assert.doesNotMatch(result.content[0].text, /were dropped/, "pure spelling duplicates collapse silently");
  const state = JSON.parse(fs.readFileSync(path.join(dir, ".pi/contract/changes/b-change/state.json"), "utf8")) as { tests: string[] };
  assert.deepEqual(state.tests, ["test/add.test.mjs"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a builder compaction re-anchors the contract and continues an interrupted active build", async () => {
  const { dir, builderFile } = builderRepo();
  const { pi, handlers, sentMessages } = fakePi();
  contract(pi);
  const ctx = builderCtx(dir, builderFile);
  const compact = async (event: Record<string, unknown>, c: unknown = ctx) => {
    for (const handler of handlers.get("session_compact") ?? []) {
      await (handler as (e: unknown, x: unknown) => unknown)({ type: "session_compact", ...event }, c);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  };
  await compact({ reason: "threshold", willRetry: false });
  assert.equal(sentMessages.length, 2, "the builder gets the contract anchor and one continuation");
  const anchor = sentMessages[0].message;
  assert.equal(anchor.customType, "contract-anchor");
  assert.equal(anchor.display, false);
  assert.match(String(anchor.content), /<contract>[\s\S]*## Done when[\s\S]*add\(1, 2\) is 3/);
  const continuation = sentMessages[1];
  assert.equal(continuation.message.customType, "contract-continuation");
  assert.equal(continuation.message.display, false);
  assert.deepEqual(continuation.options, { triggerTurn: true });
  assert.match(String(continuation.message.content), /context was compacted.*b-change[\s\S]*ct_done/);

  // A human's own /compact only re-anchors; Contract's watchdog compaction continues.
  sentMessages.length = 0;
  await compact({ reason: "manual", willRetry: false });
  assert.equal(sentMessages.length, 1, "manual compaction only anchors");
  let complete: (() => void) | undefined;
  const watchdogCtx = {
    ...builderCtx(dir, builderFile),
    getContextUsage: () => ({ tokens: 800, contextWindow: 1000 }),
    compact: (o: { onComplete: () => void }) => {
      complete = o.onComplete;
    },
  };
  compactContextIfNeeded(watchdogCtx as never, builderFile, "KEEP");
  assert.equal(isContractCompaction(builderFile), true);
  sentMessages.length = 0;
  await compact({ reason: "manual", willRetry: false }, watchdogCtx);
  assert.equal(sentMessages.length, 2, "Contract's own watchdog compaction continues the build");
  complete?.();
  assert.equal(isContractCompaction(builderFile), false);

  // A non-builder session compacts without a contract anchor or continuation.
  sentMessages.length = 0;
  await compact({ reason: "manual", willRetry: false }, builderCtx(dir, path.join(dir, "plain.jsonl")));
  assert.equal(sentMessages.length, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("builder compaction continuation is skipped for paused builds, Pi's own retry, pending human input and the cap", async () => {
  const { dir, builderFile } = builderRepo();
  const { pi, handlers, sentMessages } = fakePi();
  contract(pi);
  const ctx = builderCtx(dir, builderFile);
  const compact = async (event: Record<string, unknown>, c: unknown = ctx) => {
    for (const handler of handlers.get("session_compact") ?? []) {
      await (handler as (e: unknown, x: unknown) => unknown)({ type: "session_compact", ...event }, c);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  };
  await compact({ reason: "overflow", willRetry: true });
  assert.equal(sentMessages.length, 1, "Pi retries an overflow compaction itself");

  sentMessages.length = 0;
  await compact({ reason: "threshold", willRetry: false }, { ...ctx, hasPendingMessages: () => true });
  assert.equal(sentMessages.length, 1, "a waiting human message wins over auto-continuation");

  const cont = { type: "custom_message", customType: "contract-continuation" };
  const user = { type: "message", message: { role: "user", content: [] } };
  const capped = {
    ...ctx,
    sessionManager: { getSessionFile: () => builderFile, getEntries: () => [user, cont, cont, cont], getBranch: () => [user, cont, cont, cont] },
  };
  sentMessages.length = 0;
  await compact({ reason: "threshold", willRetry: false }, capped);
  assert.equal(sentMessages.length, 1, "the continuation cap stops the build for the human");

  const active = JSON.parse(fs.readFileSync(path.join(dir, ".pi/contract/active.json"), "utf8")) as Record<string, unknown>;
  writeActive(dir, { ...active, phase: "paused" } as never);
  sentMessages.length = 0;
  await compact({ reason: "threshold", willRetry: false });
  assert.equal(sentMessages.length, 1, "a paused build is not auto-continued");
  fs.writeFileSync(path.join(dir, ".pi/contract/active.json"), JSON.stringify(active));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a resumed builder session continues once when the last turn was interrupted", async () => {
  const { dir, builderFile } = builderRepo();
  const { pi, handlers, sentMessages } = fakePi();
  contract(pi);
  const start = async (entries: unknown[], extra: Record<string, unknown> = {}, event: Record<string, unknown> = { type: "session_start", reason: "resume" }) => {
    const ctx = {
      ...builderCtx(dir, builderFile),
      sessionManager: { getSessionFile: () => builderFile, getEntries: () => entries, getBranch: () => entries },
      isIdle: () => true,
      hasPendingMessages: () => false,
      ...extra,
    };
    for (const handler of handlers.get("session_start") ?? []) {
      await (handler as (e: unknown, c: unknown) => unknown)(event, ctx);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  };
  const user = { type: "message", message: { role: "user", content: [] } };
  const interrupted = { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "1", name: "bash" }], stopReason: "toolUse" } };

  // Pi labels a resumed session loaded at launch "startup" and one opened later "resume".
  await start([user, interrupted], {}, { type: "session_start", reason: "startup" });
  assert.equal(sentMessages.length, 2, "a startup-resumed builder continues too");
  sentMessages.length = 0;
  await start([user, interrupted]);
  assert.equal(sentMessages.length, 2, "the resumed builder gets the contract anchor and one continuation");
  assert.equal(sentMessages[0].message.customType, "contract-anchor");
  assert.equal(sentMessages[1].message.customType, "contract-continuation");
  assert.deepEqual(sentMessages[1].options, { triggerTurn: true });
  assert.match(String(sentMessages[1].message.content), /resumed after it was interrupted.*b-change[\s\S]*ct_done/);

  // A completed answer or a user cancellation is left for the human.
  sentMessages.length = 0;
  await start([user, { type: "message", message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" } }]);
  assert.equal(sentMessages.length, 0, "a completed turn is not continued");
  await start([user, { type: "message", message: { role: "assistant", content: [], stopReason: "aborted" } }]);
  assert.equal(sentMessages.length, 0, "a user-cancelled turn is not continued");

  // The continuation cap, pending human input, pause and non-resume starts all skip it.
  const cont = { type: "custom_message", customType: "contract-continuation" };
  await start([user, cont, cont, cont, interrupted]);
  assert.equal(sentMessages.length, 0, "the continuation cap stops the resumed build");
  await start([user, interrupted], { hasPendingMessages: () => true });
  assert.equal(sentMessages.length, 0, "pending human input wins");
  await start([user, interrupted], { isIdle: () => false });
  assert.equal(sentMessages.length, 0, "a running session is not continued");
  await start([user, interrupted], {}, { type: "session_start", reason: "new" });
  assert.equal(sentMessages.length, 0, "only a resume starts continuation");
  for (const handler of handlers.get("session_start") ?? []) {
    await (handler as (e: unknown, c: unknown) => unknown)(
      { type: "session_start", reason: "resume" },
      { ...builderCtx(dir, path.join(dir, "plain.jsonl")), sessionManager: { getSessionFile: () => path.join(dir, "plain.jsonl"), getEntries: () => [user, interrupted] } },
    );
  }
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(sentMessages.length, 0, "a non-builder session is not continued");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("repeated identical builder tool calls remind at 3, 5 and 8 without rewriting the result", async () => {
  const { dir, builderFile } = builderRepo();
  const { pi, handlers, sentMessages } = fakePi();
  contract(pi);
  const ctx = builderCtx(dir, builderFile);
  const toolResultHandlers = handlers.get("tool_result") ?? [];
  const apply = async (event: Record<string, unknown>, c: unknown = ctx) => {
    for (const handler of toolResultHandlers) {
      const res = await (handler as (e: unknown, x: unknown) => unknown)(event, c);
      assert.equal(res, undefined, "the reminder is a separate notice, not a rewritten result");
    }
  };
  const call = (toolName: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    type: "tool_result",
    toolCallId: `call-${Math.random()}`,
    toolName,
    input,
    content: [{ type: "text", text: "result" }],
    isError: false,
    ...extra,
  });
  const bash = (command = "npm test") => call("bash", { command, timeout: 30 }, { isError: true, content: [{ type: "text", text: "Command exited with code 1" }] });
  const resetHuman = async () => {
    for (const handler of handlers.get("message_start") ?? []) {
      await (handler as (e: unknown, c: unknown) => unknown)({ type: "message_start", message: { role: "user", content: [] } }, ctx);
    }
  };

  await apply(bash());
  await apply(bash());
  assert.equal(sentMessages.length, 0, "no reminder before the first threshold");
  await apply(bash());
  assert.equal(sentMessages.length, 1);
  const first = sentMessages[0];
  assert.equal(first.message.customType, "contract-repeat-reminder");
  assert.equal(first.message.display, false);
  assert.deepEqual(first.options, { deliverAs: "steer" });
  assert.match(String(first.message.content), /repeating the exact same tool call/);
  await apply(bash());
  assert.equal(sentMessages.length, 1, "count 4 is between thresholds");
  await apply(bash());
  assert.equal(sentMessages.length, 2);
  const fifth = String(sentMessages[1].message.content);
  assert.match(fifth, /Repeated tool call detected:/);
  assert.match(fifth, /- tool: bash/);
  assert.match(fifth, /- consecutive_calls: 5/);
  assert.match(fifth, /- arguments: .*npm test/);
  await apply(bash());
  await apply(bash());
  assert.equal(sentMessages.length, 2);
  await apply(bash());
  assert.equal(sentMessages.length, 3, "the eighth repeat reminds once more");
  assert.match(String(sentMessages[2].message.content), /- consecutive_calls: 8/);
  await apply(bash());
  assert.equal(sentMessages.length, 3, "past the last threshold the chain stays quiet");

  // Successful calls count too, and a different call resets the chain.
  sentMessages.length = 0;
  const read = call("read", { path: "src/app.mjs" });
  await apply(read);
  await apply(read);
  assert.equal(sentMessages.length, 0);
  await apply(read);
  assert.equal(sentMessages.length, 1, "identical successful calls are a loop too");

  // ct_done is transparent: it neither counts nor resets the chain.
  await resetHuman();
  sentMessages.length = 0;
  await apply(bash("npm run lint"));
  await apply(call("ct_done", { tests: ["test/add.test.mjs"] }));
  await apply(bash("npm run lint"));
  await apply(bash("npm run lint"));
  assert.equal(sentMessages.length, 1, "ct_done between repeats does not hide the loop");

  // A human message resets the chain.
  await resetHuman();
  sentMessages.length = 0;
  await apply(bash("npm run lint"));
  await apply(bash("npm run lint"));
  assert.equal(sentMessages.length, 0);
  await apply(bash("npm run lint"));
  assert.equal(sentMessages.length, 1, "the human's message started a fresh chain");

  // Nested calls and non-builder sessions are ignored.
  await resetHuman();
  sentMessages.length = 0;
  for (let i = 0; i < 3; i++) await apply(call("bash", { command: "nested" }, { parentToolCallId: "parent" }));
  assert.equal(sentMessages.length, 0, "nested calls do not count");
  for (let i = 0; i < 3; i++) await apply(bash("npm run lint"), builderCtx(dir, path.join(dir, "plain.jsonl")));
  assert.equal(sentMessages.length, 0, "a non-builder session is never reminded");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("ct_done aborted mid-gate records nothing — no verdict, no attempts spent", async () => {
  const { dir, builderFile } = builderRepo({ sleepSec: 2 });
  const chDir = path.join(dir, ".pi/contract/changes/b-change");
  const statePath = path.join(chDir, "state.json");
  const before = JSON.parse(fs.readFileSync(statePath, "utf8")) as Record<string, unknown>;
  fs.writeFileSync(statePath, JSON.stringify({ ...before, attempts: 2, tests: ["previous.test.mjs"], assumptions: ["kept"] }));
  const { pi, tools } = fakePi();
  contract(pi);
  const done = tools.get("ct_done") as unknown as { execute: ToolExecute };
  const ac = new AbortController();
  const running = done.execute("1", { tests: ["test/add.test.mjs"], assumptions: ["new"] }, ac.signal, undefined, builderCtx(dir, builderFile));
  setTimeout(() => ac.abort(), 500);
  const result = await running;
  assert.match(result.content[0].text, /aborted; nothing was recorded/);
  const after = JSON.parse(fs.readFileSync(statePath, "utf8")) as { attempts: number; tests: string[]; assumptions: string[] };
  assert.equal(after.attempts, 2);
  assert.deepEqual(after.tests, ["previous.test.mjs"]);
  assert.deepEqual(after.assumptions, ["kept"]);
  assert.equal(fs.existsSync(path.join(chDir, "gate.json")), false, "an aborted gate persists no verdict");
  const active = JSON.parse(fs.readFileSync(path.join(dir, ".pi/contract/active.json"), "utf8")) as { phase: string };
  assert.equal(active.phase, "building");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("ct_done writes nothing when the build moved to another session while its gate ran", async () => {
  const { dir, builderFile } = builderRepo({ sleepSec: 2 });
  const { pi, tools } = fakePi();
  contract(pi);
  const done = tools.get("ct_done") as unknown as { execute: ToolExecute };
  const running = done.execute("1", { tests: ["test/add.test.mjs"] }, undefined, undefined, builderCtx(dir, builderFile));
  await new Promise((resolve) => setTimeout(resolve, 700));
  const activePath = path.join(dir, ".pi/contract/active.json");
  const moved = { ...(JSON.parse(fs.readFileSync(activePath, "utf8")) as object), builderSession: "someone-else.jsonl" };
  fs.writeFileSync(activePath, JSON.stringify(moved));
  const result = await running;
  assert.match(result.content[0].text, /changed while the gate/);
  const active = JSON.parse(fs.readFileSync(activePath, "utf8")) as { phase: string; builderSession: string };
  assert.equal(active.builderSession, "someone-else.jsonl", "the stale ct_done must not clobber the new owner");
  assert.equal(active.phase, "building");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a resumed pass resets the stall budget and hands the new builder the last gate, assumptions and freeze-dirty files", async () => {
  const { dir, head } = repoWithDoneContract();
  const chDir = path.join(dir, ".pi/contract/changes/old-change");
  const state = JSON.parse(fs.readFileSync(path.join(chDir, "state.json"), "utf8")) as Record<string, unknown>;
  Object.assign(state, { attempts: 3, bestFailures: 4, tests: ["test/old.test.mjs"], assumptions: ["Assumed the old webhook is dead"], dirtyAtFreeze: ["legacy.txt"] });
  fs.writeFileSync(path.join(chDir, "state.json"), JSON.stringify(state));
  fs.writeFileSync(path.join(chDir, "gate.json"), JSON.stringify({ at: 1, ok: false, checks: [{ check: "tests", repo: ".", status: "failed" }], failures: ["tests (npm run test) failed: MARKER_FAILURE"], changedFiles: [], hygiene: [], failBefore: [] }));
  fs.writeFileSync(path.join(dir, ".pi/contract/active.json"), JSON.stringify({ name: "old-change", phase: "paused", baseSha: head, repos: [], createdAt: 1 }));
  fs.mkdirSync(path.join(dir, ".pi/contract"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".pi/contract/config.json"), JSON.stringify({ extra: { build: "EXTRA_BUILD_MARKER" } }));

  const { pi, commands } = fakePi();
  contract(pi);
  const counters = { newSessions: 0, builderSent: [] as string[] };
  const ctx = lifecycleCtx(dir, path.join(dir, "plan.jsonl"), counters);
  await (commands.get("c:build") as { handler: (a: string, c: unknown) => Promise<void> }).handler("keep going", ctx);
  assert.equal(counters.newSessions, 1);
  const prompt = counters.builderSent.join("\n");
  assert.match(prompt, /MARKER_FAILURE/);
  assert.match(prompt, /old webhook is dead/);
  assert.match(prompt, /legacy\.txt/);
  assert.match(prompt, /EXTRA_BUILD_MARKER/);
  assert.match(prompt, /test\/old\.test\.mjs/);
  const after = JSON.parse(fs.readFileSync(path.join(chDir, "state.json"), "utf8")) as { attempts: number; bestFailures: number | null };
  assert.equal(after.attempts, 0, "a human-started pass gets a fresh stall budget");
  assert.equal(after.bestFailures, null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("starting a builder over a running build asks first; the owning session asks before stranding itself", async () => {
  const { dir, head } = repoWithDoneContract();
  const activePath = path.join(dir, ".pi/contract/active.json");
  const sessionFile = path.join(dir, "other-plan.jsonl");
  fs.writeFileSync(activePath, JSON.stringify({ name: "old-change", phase: "building", builderSession: "/elsewhere/builder.jsonl", baseSha: head, repos: [], createdAt: 1 }));

  const { pi, commands } = fakePi();
  contract(pi);
  const counters = { newSessions: 0, builderSent: [] as string[] };
  const ctx = lifecycleCtx(dir, sessionFile, counters) as { ui: { select: (m: string, c: string[]) => Promise<string> } };
  let selectCalls = 0;
  ctx.ui.select = async () => {
    selectCalls++;
    return "Leave it running";
  };
  const build = (commands.get("c:build") as { handler: (a: string, c: unknown) => Promise<void> }).handler;
  await build("", ctx);
  assert.equal(counters.newSessions, 0, "declining must not start a second builder");
  assert.equal(selectCalls, 1);

  ctx.ui.select = async () => {
    selectCalls++;
    return "Start another builder anyway";
  };
  await build("", ctx);
  assert.equal(counters.newSessions, 1, "confirming starts the replacement builder");

  // The owning session starting fresh (not --here) asks too: the new claim
  // would strand this tab as unguarded plain Pi. Declining starts nothing;
  // confirming restarts in a fresh session.
  fs.writeFileSync(activePath, JSON.stringify({ name: "old-change", phase: "building", builderSession: sessionFile, baseSha: head, repos: [], createdAt: 1 }));
  selectCalls = 0;
  ctx.ui.select = async () => {
    selectCalls++;
    return "Stay in this session";
  };
  await build("", ctx);
  assert.equal(counters.newSessions, 1, "declining the own-tab ask starts nothing");
  assert.equal(selectCalls, 1);
  ctx.ui.select = async () => {
    selectCalls++;
    return "Start a fresh builder anyway";
  };
  await build("", ctx);
  assert.equal(counters.newSessions, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("ct_spec refuses to freeze over a running build", async () => {
  const { dir, head } = repoWithDoneContract();
  fs.writeFileSync(path.join(dir, ".pi/contract/active.json"), JSON.stringify({ name: "old-change", phase: "building", builderSession: "/elsewhere/builder.jsonl", baseSha: head, repos: [], createdAt: 1 }));
  const { pi, commands, tools } = fakePi();
  contract(pi);
  const counters = { newSessions: 0, builderSent: [] as string[] };
  const ctx = lifecycleCtx(dir, path.join(dir, "plan.jsonl"), counters);
  await (commands.get("c:plan") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctx);
  const spec = tools.get("ct_spec") as unknown as { execute: ToolExecute };
  const result = await spec.execute(
    "1",
    { name: "new-change", title: "New", contract: "# N\n\n## Goal\nA goal with enough words to pass any length check, and decisions and pointers galore here.\n\n## Done when\n- it works\n" },
    undefined,
    undefined,
    ctx,
  );
  assert.match(result.content[0].text, /already running/);
  const active = JSON.parse(fs.readFileSync(path.join(dir, ".pi/contract/active.json"), "utf8")) as { name: string; phase: string };
  assert.equal(active.name, "old-change");
  assert.equal(active.phase, "building");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("/c:abandon ends tracking after confirmation and leaves the files alone", async () => {
  const { dir } = repoWithDoneContract();
  const { pi, commands } = fakePi();
  contract(pi);
  const abandon = (commands.get("c:abandon") as { handler: (a: string, c: unknown) => Promise<void> }).handler;
  const mkCtx = (choice: string) => ({
    cwd: dir,
    hasUI: true,
    sessionManager: { getSessionFile: () => path.join(dir, "s.jsonl"), getEntries: () => [] },
    ui: { notify: () => {}, select: async () => choice, setStatus: () => {} },
    model: undefined,
  });
  await abandon("", mkCtx("Keep it"));
  assert.equal(fs.existsSync(path.join(dir, ".pi/contract/active.json")), true);
  fs.writeFileSync(path.join(dir, "a.txt"), "builder work\n");
  await abandon("", mkCtx("Abandon it"));
  assert.equal(fs.existsSync(path.join(dir, ".pi/contract/active.json")), false);
  assert.equal(fs.readFileSync(path.join(dir, "a.txt"), "utf8"), "builder work\n", "abandon never touches the tree");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("/c:check PASS moves a paused contract to done", async () => {
  const { dir, builderFile } = builderRepo();
  const activePath = path.join(dir, ".pi/contract/active.json");
  const active = JSON.parse(fs.readFileSync(activePath, "utf8")) as Record<string, unknown>;
  fs.writeFileSync(activePath, JSON.stringify({ ...active, phase: "paused" }));
  const { pi, commands } = fakePi();
  contract(pi);
  const notes: string[] = [];
  const ctx = builderCtx(dir, path.join(dir, "check.jsonl"));
  (ctx.ui as { notify: (t: string) => void }).notify = (t) => notes.push(t);
  await (commands.get("c:check") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctx);
  assert.ok(notes.some((n) => n.includes("Contract gate PASS")), notes.join("\n"));
  assert.equal((JSON.parse(fs.readFileSync(activePath, "utf8")) as { phase: string }).phase, "done");
  assert.equal(builderFile.endsWith("builder.jsonl"), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("/c:check asks before gating a build owned by another session; the owner never asks", async () => {
  const { dir, builderFile } = builderRepo();
  const { pi, commands } = fakePi();
  contract(pi);
  const check = (commands.get("c:check") as { handler: (a: string, c: unknown) => Promise<void> }).handler;
  const asked: string[] = [];
  const stranger = builderCtx(dir, path.join(dir, "stranger.jsonl"));
  (stranger.ui as { select: (m: string, c: string[]) => Promise<string> }).select = async (m) => {
    asked.push(m);
    return "Leave it running";
  };
  await check("", stranger);
  assert.ok(asked.some((m) => m.includes("building in another session")), asked.join("\n"));
  assert.equal(fs.existsSync(path.join(dir, ".pi/contract/changes/b-change/gate.json")), false, "declining must not gate the live build");

  const notes: string[] = [];
  const owner = builderCtx(dir, builderFile);
  (owner.ui as { select: (m: string, c: string[]) => Promise<string> }).select = async () => {
    asked.push("owner-asked");
    return "Leave it running";
  };
  (owner.ui as { notify: (t: string) => void }).notify = (t) => notes.push(t);
  await check("", owner);
  assert.ok(!asked.includes("owner-asked"), "the owning session gates without asking");
  assert.ok(notes.some((n) => n.includes("Contract gate PASS")), notes.join("\n"));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("/c:check FAIL on a done contract drops it back to paused", async () => {
  const { dir, builderFile } = builderRepo();
  // Break the build again after its pass: the tree no longer matches the verdict.
  fs.writeFileSync(path.join(dir, "src/app.mjs"), "export const add = (a, b) => a;\n");
  const activePath = path.join(dir, ".pi/contract/active.json");
  const active = JSON.parse(fs.readFileSync(activePath, "utf8")) as Record<string, unknown>;
  fs.writeFileSync(activePath, JSON.stringify({ ...active, phase: "done" }));
  const { pi, commands } = fakePi();
  contract(pi);
  const notes: string[] = [];
  const ctx = builderCtx(dir, builderFile);
  (ctx.ui as { notify: (t: string) => void }).notify = (t) => notes.push(t);
  await (commands.get("c:check") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctx);
  assert.ok(notes.some((n) => n.includes("Contract gate FAIL")), notes.join("\n"));
  assert.equal((JSON.parse(fs.readFileSync(activePath, "utf8")) as { phase: string }).phase, "paused");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("/c:check passing from the planning phase does not mark it done", async () => {
  const { dir, builderFile } = builderRepo();
  const activePath = path.join(dir, ".pi/contract/active.json");
  const active = JSON.parse(fs.readFileSync(activePath, "utf8")) as Record<string, unknown>;
  fs.writeFileSync(activePath, JSON.stringify({ ...active, phase: "planning", builderSession: undefined }));
  const { pi, commands } = fakePi();
  contract(pi);
  await (commands.get("c:check") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", builderCtx(dir, builderFile));
  const after = JSON.parse(fs.readFileSync(activePath, "utf8")) as { phase: string };
  assert.equal(after.phase, "planning", "no builder ran, so a green gate must not call this done");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("/c:check verdict does not move a successor build that started while it ran", async () => {
  const { dir, builderFile } = builderRepo({ sleepSec: 3 });
  const activePath = path.join(dir, ".pi/contract/active.json");
  const { pi, commands } = fakePi();
  contract(pi);
  const check = (commands.get("c:check") as { handler: (a: string, c: unknown) => Promise<void> }).handler;
  const pending = check("", builderCtx(dir, builderFile));
  // While the gate runs, another session starts its own builder pass.
  await new Promise((r) => setTimeout(r, 1200));
  const active = JSON.parse(fs.readFileSync(activePath, "utf8")) as Record<string, unknown>;
  const successor = path.join(dir, "successor.jsonl");
  fs.writeFileSync(activePath, JSON.stringify({ ...active, phase: "building", builderSession: successor }));
  await pending;
  const after = JSON.parse(fs.readFileSync(activePath, "utf8")) as { phase: string; builderSession?: string };
  assert.equal(after.phase, "building", after.phase);
  assert.equal(after.builderSession, successor, "the stale verdict must not overwrite the successor's build");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a paused build's ct_done records tests without gating; a red gate after PASS drops done back to paused", async () => {
  const { dir, builderFile } = builderRepo();
  const activePath = path.join(dir, ".pi/contract/active.json");
  const active = JSON.parse(fs.readFileSync(activePath, "utf8")) as Record<string, unknown>;
  const { pi, tools } = fakePi();
  contract(pi);
  const done = (tools.get("ct_done") as unknown as { execute: ToolExecute }).execute;
  const ctx = builderCtx(dir, builderFile);
  // Paused zombie: record only, no gate run.
  fs.writeFileSync(activePath, JSON.stringify({ ...active, phase: "paused" }));
  const parked = await done("1", { tests: ["test/add.test.mjs"], assumptions: ["from the zombie"] }, undefined, undefined, ctx);
  assert.match(parked.content[0].text, /paused/);
  assert.equal(fs.existsSync(path.join(dir, ".pi/contract/changes/b-change/gate.json")), false, "no gate may run for a paused build");
  const parkedState = JSON.parse(fs.readFileSync(path.join(dir, ".pi/contract/changes/b-change/state.json"), "utf8")) as { assumptions: string[] };
  assert.deepEqual(parkedState.assumptions, ["from the zombie"]);
  // Back to building, pass, then break and gate red: done must fall to paused.
  fs.writeFileSync(activePath, JSON.stringify({ ...active, phase: "building" }));
  const passed = await done("1", { tests: ["test/add.test.mjs"] }, undefined, undefined, ctx);
  assert.match(passed.content[0].text, /CONTRACT PASS/);
  fs.writeFileSync(path.join(dir, "src/app.mjs"), "export const add = (a, b) => a;\n");
  const red = await done("1", { tests: ["test/add.test.mjs"] }, undefined, undefined, ctx);
  assert.doesNotMatch(red.content[0].text, /CONTRACT PASS/);
  const after = JSON.parse(fs.readFileSync(activePath, "utf8")) as { phase: string };
  assert.equal(after.phase, "paused", "a red gate after PASS must un-complete the contract");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("two racing /c:build starts claim exactly one builder", async () => {
  const { dir } = builderRepo();
  const activePath = path.join(dir, ".pi/contract/active.json");
  const active = JSON.parse(fs.readFileSync(activePath, "utf8")) as Record<string, unknown>;
  fs.writeFileSync(activePath, JSON.stringify({ ...active, phase: "paused" }));
  const { pi, commands } = fakePi();
  contract(pi);
  const build = (commands.get("c:build") as { handler: (a: string, c: unknown) => Promise<void> }).handler;
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const sent: string[] = [];
  const raceCtx = (sessionFile: string) => ({
    cwd: dir,
    hasUI: true,
    sessionManager: { getSessionFile: () => sessionFile, getEntries: () => [] },
    ui: { notify: () => {}, select: async () => "Start another builder anyway", setStatus: () => {} },
    model: undefined,
    newSession: async (opts: { withSession?: (next: unknown) => Promise<void> }) => {
      await gate;
      await opts.withSession?.({
        cwd: dir,
        sessionManager: { getSessionFile: () => `${sessionFile}-builder`, getEntries: () => [] },
        sendUserMessage: (t: unknown) => sent.push(String(t)),
      });
      return { cancelled: false };
    },
  });
  const a = build("", raceCtx(path.join(dir, "raceA.jsonl")) as never);
  const b = build("", raceCtx(path.join(dir, "raceB.jsonl")) as never);
  await new Promise((r) => setTimeout(r, 50));
  release();
  await Promise.all([a, b]);
  assert.equal(sent.length, 1, "exactly one builder prompt may be sent");
  const after = JSON.parse(fs.readFileSync(activePath, "utf8")) as { phase: string; builderSession?: string };
  assert.equal(after.phase, "building");
  assert.ok(after.builderSession?.includes("race"), after.builderSession);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("planning restore reconciles ownership: forked sessions stay out, resumed owners reclaim, displaced planners can take over", async () => {
  const { dir } = repoWithDoneContract();
  fs.rmSync(path.join(dir, ".pi/contract/active.json"));
  const { pi, handlers, commands } = fakePi();
  contract(pi);
  const startHandlers = handlers.get("session_start") ?? [];
  const planningEntry = [{ type: "custom", customType: "contract-planning", data: { on: true } }];
  const mkCtx = (sessionFile: string, selectReply?: string) => {
    const notes: string[] = [];
    const selects: string[] = [];
    return {
      notes,
      selects,
      ctx: {
        cwd: dir,
        hasUI: true,
        sessionManager: { getSessionFile: () => sessionFile, getEntries: () => planningEntry },
        ui: {
          notify: (t: string) => notes.push(t),
          setStatus: () => {},
          select: async (m: string) => {
            selects.push(m);
            return selectReply;
          },
        },
        model: undefined,
      },
    };
  };
  const ownerPath = path.join(dir, ".pi/contract/planning.json");
  // Fork: entries copied, owner is the predecessor → not restored as planner.
  fs.mkdirSync(path.dirname(ownerPath), { recursive: true });
  fs.writeFileSync(ownerPath, JSON.stringify({ session: path.join(dir, "predecessor.jsonl"), startedAt: 1 }));
  const forkFile = path.join(dir, "fork.jsonl");
  const fork = mkCtx(forkFile);
  for (const h of startHandlers) await (h as (e: unknown, c: unknown) => unknown)({}, fork.ctx);
  assert.equal(isPlanningSession(fork.ctx as never), false, "a fork must not inherit planning authority it does not own");
  // Graceful resume: owner cleared at shutdown → reclaim on restore.
  fs.rmSync(ownerPath);
  const resumedFile = path.join(dir, "resumed.jsonl");
  const resumed = mkCtx(resumedFile);
  for (const h of startHandlers) await (h as (e: unknown, c: unknown) => unknown)({}, resumed.ctx);
  assert.equal(isPlanningSession(resumed.ctx as never), true);
  assert.equal(JSON.parse(fs.readFileSync(ownerPath, "utf8")).session, resumedFile, "the resumed planner reclaims ownership");
  // Displaced while live: bare /c:plan must reach the takeover dialog.
  fs.writeFileSync(ownerPath, JSON.stringify({ session: path.join(dir, "someone-else.jsonl"), startedAt: 2 }));
  const displaced = mkCtx(resumedFile, "Take over planning here");
  await (commands.get("c:plan") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", displaced.ctx as never);
  assert.ok(displaced.selects.some((m) => m.includes("Another session started planning")), displaced.selects.join("\n"));
  assert.equal(JSON.parse(fs.readFileSync(ownerPath, "utf8")).session, resumedFile);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("/c:build builds a frozen planning-phase spec directly from a non-planning session", async () => {
  const { dir } = repoWithDoneContract();
  const activePath = path.join(dir, ".pi/contract/active.json");
  const active = JSON.parse(fs.readFileSync(activePath, "utf8")) as Record<string, unknown>;
  fs.writeFileSync(activePath, JSON.stringify({ ...active, phase: "planning", builderSession: undefined }));
  const { pi, commands } = fakePi();
  contract(pi);
  const counters = { newSessions: 0, builderSent: [] as string[] };
  const ctx = lifecycleCtx(dir, path.join(dir, "fresh-window.jsonl"), counters);
  await (commands.get("c:build") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctx);
  assert.equal(counters.newSessions, 1, "the frozen spec builds without re-planning in an empty conversation");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("/c:commit on a paused contract with nothing left offers to close it", async () => {
  const { dir } = repoWithDoneContract();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe", encoding: "utf8" });
  git("add", "-A");
  git("commit", "-q", "--no-verify", "-m", "hand commit");
  const activePath = path.join(dir, ".pi/contract/active.json");
  const active = JSON.parse(fs.readFileSync(activePath, "utf8")) as Record<string, unknown>;
  fs.writeFileSync(activePath, JSON.stringify({ ...active, phase: "paused" }));
  const { pi, commands } = fakePi();
  contract(pi);
  const asked: string[] = [];
  const ctx = {
    cwd: dir,
    hasUI: true,
    sessionManager: { getSessionFile: () => path.join(dir, "s.jsonl"), getEntries: () => [] },
    ui: {
      notify: () => {},
      setStatus: () => {},
      select: async (m: string) => {
        asked.push(m);
        return "Close the contract";
      },
    },
    model: undefined,
  };
  await (commands.get("c:commit") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctx);
  assert.ok(asked.some((m) => m.includes("already committed or discarded")), asked.join("\n"));
  assert.equal(fs.existsSync(activePath), false, "closing clears the active contract instead of trapping it");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("/c:commit aborts when the tree changes while the editor is open on a bound PASS", async () => {
  const { dir, builderFile } = builderRepo();
  const { pi, commands, tools } = fakePi();
  contract(pi);
  const done = (tools.get("ct_done") as unknown as { execute: ToolExecute }).execute;
  const passed = await done("1", { tests: ["test/add.test.mjs"] }, undefined, undefined, builderCtx(dir, builderFile));
  assert.match(passed.content[0].text, /CONTRACT PASS/);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe", encoding: "utf8" });
  const headBefore = git("rev-parse", "HEAD").trim();
  const notes: string[] = [];
  const ctx = {
    cwd: dir,
    hasUI: true,
    sessionManager: { getSessionFile: () => path.join(dir, "s.jsonl"), getEntries: () => [] },
    ui: {
      notify: (t: string) => notes.push(t),
      setStatus: () => {},
      select: async () => "Commit them",
      editor: async (_title: string, prefill?: string) => {
        // Another session edits an offered file while the editor is open.
        fs.writeFileSync(path.join(dir, "src/app.mjs"), "export const add = (a, b) => a + b + 1;\n");
        return prefill;
      },
    },
    model: undefined,
  };
  await (commands.get("c:commit") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctx);
  assert.ok(notes.some((n) => n.includes("changed while the commit editor was open")), notes.join("\n"));
  assert.equal(git("rev-parse", "HEAD").trim(), headBefore, "nothing may be committed");
  assert.equal(fs.existsSync(path.join(dir, ".pi/contract/active.json")), true, "the contract stays active for a rerun");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a displaced planner builds the frozen spec directly instead of looping into a refused freeze", async () => {
  const { dir } = repoWithDoneContract();
  const activePath = path.join(dir, ".pi/contract/active.json");
  const active = JSON.parse(fs.readFileSync(activePath, "utf8")) as Record<string, unknown>;
  fs.writeFileSync(activePath, JSON.stringify({ ...active, phase: "planning", builderSession: undefined }));
  const { pi, commands, sent } = fakePi();
  contract(pi);
  const countersA = { newSessions: 0, builderSent: [] as string[] };
  const ctxA = lifecycleCtx(dir, path.join(dir, "planA.jsonl"), countersA);
  await (commands.get("c:plan") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctxA);
  // B takes planning over; A stays locally in planning mode but displaced.
  const countersB = { newSessions: 0, builderSent: [] as string[] };
  const ctxB = lifecycleCtx(dir, path.join(dir, "planB.jsonl"), countersB);
  (ctxB.ui as { select: unknown }).select = async () => "Take over planning here";
  await (commands.get("c:plan") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctxB);
  sent.length = 0;
  await (commands.get("c:build") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctxA);
  assert.equal(countersA.newSessions, 1, "the displaced planner builds the frozen spec directly");
  assert.ok(!sent.some((t) => t.includes("[contract:freeze]")), "no freeze prompt loop in the displaced session");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a displaced planner with no frozen spec is told before a freeze prompt is sent", async () => {
  const { dir } = repoWithDoneContract();
  const activePath = path.join(dir, ".pi/contract/active.json");
  const active = JSON.parse(fs.readFileSync(activePath, "utf8")) as Record<string, unknown>;
  fs.writeFileSync(activePath, JSON.stringify({ ...active, phase: "planning", builderSession: undefined }));
  const statePath = path.join(dir, ".pi/contract/changes/old-change/state.json");
  const state = JSON.parse(fs.readFileSync(statePath, "utf8")) as Record<string, unknown>;
  fs.writeFileSync(statePath, JSON.stringify({ ...state, specReady: false }));
  const { pi, commands, sent } = fakePi();
  contract(pi);
  const countersA = { newSessions: 0, builderSent: [] as string[] };
  const ctxA = lifecycleCtx(dir, path.join(dir, "planA.jsonl"), countersA);
  await (commands.get("c:plan") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctxA);
  const countersB = { newSessions: 0, builderSent: [] as string[] };
  const ctxB = lifecycleCtx(dir, path.join(dir, "planB.jsonl"), countersB);
  (ctxB.ui as { select: unknown }).select = async () => "Take over planning here";
  await (commands.get("c:plan") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctxB);
  const notes: string[] = [];
  (ctxA.ui as { notify: unknown }).notify = (t: string) => notes.push(t);
  sent.length = 0;
  await (commands.get("c:build") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctxA);
  assert.equal(countersA.newSessions, 0, "nothing to build without a frozen spec");
  assert.ok(!sent.some((t) => t.includes("[contract:freeze]")), "no freeze prompt is sent to a displaced planner");
  assert.ok(notes.some((n) => /another session owns planning/i.test(n)), notes.join("\n"));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("/c:plan refuses inside the live builder session", async () => {
  const { dir, builderFile } = builderRepo();
  const { pi, commands } = fakePi();
  contract(pi);
  const notes: string[] = [];
  const ctx = {
    cwd: dir,
    hasUI: true,
    sessionManager: { getSessionFile: () => builderFile, getEntries: () => [] },
    ui: { notify: (t: string) => notes.push(t), select: async (_m: string, choices: string[]) => (choices?.includes("Build it now") ? "Build it now" : "Refuse it"), setStatus: () => {} },
    model: undefined,
    getContextUsage: () => undefined,
  };
  await (commands.get("c:plan") as { handler: (a: string, c: unknown) => Promise<void> }).handler("next feature", ctx as never);
  assert.ok(notes.some((n) => n.includes("building")), notes.join("\n"));
  assert.equal(isPlanningSession(ctx as never), false, "the builder's writes stay unblocked");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("Esc after the freeze still dispatches the build", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-dispatch-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  git("init", "-q");
  git("config", "user.email", "test@local");
  git("config", "user.name", "test");
  fs.writeFileSync(path.join(dir, "a.txt"), "seed\n");
  git("add", "-A");
  git("commit", "-q", "--no-verify", "-m", "base");
  const { pi, commands, tools, handlers, sent } = fakePi();
  contract(pi);
  const countersA = { newSessions: 0, builderSent: [] as string[] };
  const ctxA = lifecycleCtx(dir, path.join(dir, "planA.jsonl"), countersA);
  const runSettled = async (aborted: boolean, ctx: unknown) => {
    for (const handler of handlers.get("agent_settled") ?? []) {
      await (handler as (e: unknown, c: unknown) => unknown)({ aborted }, ctx);
    }
  };
  const spec = (tools.get("ct_spec") as unknown as { execute: ToolExecute }).execute;
  const md = "# N\n\n## Goal\nA goal with enough words to pass any length check, and decisions and pointers galore here.\n\n## Done when\n- it works\n";
  await (commands.get("c:plan") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctxA);
  await (commands.get("c:build") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctxA);
  await spec("1", { name: "alpha", title: "Alpha", contract: md }, undefined, undefined, ctxA);
  sent.length = 0;
  await runSettled(true, ctxA);
  assert.ok(sent.some((t) => t.startsWith("/c:build")), `Esc after the freeze must still dispatch, got: ${sent.join("\n")}`);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("another session's freeze does not arm this session's pending build", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-dispatch-foreign-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  git("init", "-q");
  git("config", "user.email", "test@local");
  git("config", "user.name", "test");
  fs.writeFileSync(path.join(dir, "a.txt"), "seed\n");
  git("add", "-A");
  git("commit", "-q", "--no-verify", "-m", "base");
  const { pi, commands, tools, handlers, sent } = fakePi();
  contract(pi);
  const ctxA = lifecycleCtx(dir, path.join(dir, "planA.jsonl"), { newSessions: 0, builderSent: [] });
  const ctxB = lifecycleCtx(dir, path.join(dir, "planB.jsonl"), { newSessions: 0, builderSent: [] });
  (ctxB.ui as { select: unknown }).select = async (_m: string, choices: string[]) =>
    choices?.includes("Build it now") ? "Build it now" : choices?.includes("Take over planning here") ? "Take over planning here" : choices?.[0];
  const runSettled = async (aborted: boolean, ctx: unknown) => {
    for (const handler of handlers.get("agent_settled") ?? []) {
      await (handler as (e: unknown, c: unknown) => unknown)({ aborted }, ctx);
    }
  };
  const spec = (tools.get("ct_spec") as unknown as { execute: ToolExecute }).execute;
  const md = "# N\n\n## Goal\nA goal with enough words to pass any length check, and decisions and pointers galore here.\n\n## Done when\n- it works\n";
  // A asks to build; its planner asks a question instead of freezing.
  await (commands.get("c:plan") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctxA);
  await (commands.get("c:build") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctxA);
  await runSettled(false, ctxA);
  // B takes over planning and freezes.
  await (commands.get("c:plan") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctxB);
  await (commands.get("c:build") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctxB);
  await spec("1", { name: "beta", title: "Beta", contract: md }, undefined, undefined, ctxB);
  sent.length = 0;
  await runSettled(false, ctxA);
  assert.ok(!sent.some((t) => t.startsWith("/c:build")), "A's settle must not arm on B's freeze");
  await runSettled(false, ctxB);
  assert.ok(sent.some((t) => t.startsWith("/c:build")), `B's own settle arms B's build, got: ${sent.join("\n")}`);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("re-freezing a reused name mints fresh build evidence, not the dead contract's", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-refreeze-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  git("init", "-q");
  git("config", "user.email", "test@local");
  git("config", "user.name", "test");
  fs.writeFileSync(path.join(dir, "a.txt"), "seed\n");
  git("add", "-A");
  git("commit", "-q", "--no-verify", "-m", "base");
  const chDir = path.join(dir, ".pi/contract/changes/x-change");
  fs.mkdirSync(chDir, { recursive: true });
  fs.writeFileSync(
    path.join(chDir, "state.json"),
    JSON.stringify({ name: "x-change", title: "Old", specReady: true, specGeneration: 3, baseSha: null, repos: [], attempts: 2, bestFailures: 4, tests: ["test/old.test.mjs"], assumptions: ["stale assumption"], createdAt: 1 }),
  );
  const { pi, commands, tools } = fakePi();
  contract(pi);
  const ctx = lifecycleCtx(dir, path.join(dir, "plan.jsonl"), { newSessions: 0, builderSent: [] });
  await (commands.get("c:plan") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctx);
  const spec = (tools.get("ct_spec") as unknown as { execute: ToolExecute }).execute;
  await spec(
    "1",
    { name: "x-change", title: "New", contract: "# N\n\n## Goal\nA goal with enough words to pass any length check, and decisions and pointers galore here.\n\n## Done when\n- it works\n" },
    undefined,
    undefined,
    ctx,
  );
  const state = JSON.parse(fs.readFileSync(path.join(chDir, "state.json"), "utf8")) as { attempts: number; bestFailures: number | null; tests: string[]; assumptions: string[] };
  assert.equal(state.attempts, 0);
  assert.equal(state.bestFailures, null);
  assert.deepEqual(state.tests, []);
  assert.deepEqual(state.assumptions, []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a re-freeze deletes only its predecessor's base anchors, never another contract's", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-anchors-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  git("init", "-q");
  git("config", "user.email", "test@local");
  git("config", "user.name", "test");
  fs.writeFileSync(path.join(dir, "a.txt"), "v1\n");
  git("add", "-A");
  git("commit", "-q", "--no-verify", "-m", "base");
  const head = git("rev-parse", "HEAD").trim();
  // Another project sharing this repository has its own live base anchor.
  git("update-ref", `refs/contract/base-${head}`, head);
  const { pi, commands, tools } = fakePi();
  contract(pi);
  const ctx = {
    cwd: dir,
    hasUI: true,
    sessionManager: { getSessionFile: () => path.join(dir, "plan.jsonl") },
    ui: { notify: () => {}, select: async (_m: string, choices: string[]) => choices?.[0] },
    model: undefined,
  };
  await (commands.get("c:plan") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctx);
  const spec = (tools.get("ct_spec") as unknown as { execute: (id: string, p: unknown, s: unknown, o: unknown, c: unknown) => Promise<unknown> }).execute;
  const md = "# N\n\n## Goal\nA goal with enough words to pass any length check, and decisions and pointers galore here.\n\n## Done when\n- it works\n";
  fs.writeFileSync(path.join(dir, "a.txt"), "v2\n");
  await spec("1", { name: "x-change", title: "X", contract: md }, undefined, undefined, ctx);
  const state1 = JSON.parse(fs.readFileSync(path.join(dir, ".pi/contract/changes/x-change/state.json"), "utf8")) as { baseSha: string };
  assert.ok(state1.baseSha && state1.baseSha !== head);
  assert.equal(git("rev-parse", `refs/contract/base-${state1.baseSha}`).trim(), state1.baseSha);
  fs.writeFileSync(path.join(dir, "a.txt"), "v3\n");
  await spec("2", { name: "x-change", title: "X", contract: md }, undefined, undefined, ctx);
  const state2 = JSON.parse(fs.readFileSync(path.join(dir, ".pi/contract/changes/x-change/state.json"), "utf8")) as { baseSha: string };
  assert.ok(state2.baseSha && state2.baseSha !== state1.baseSha);
  const refs = git("for-each-ref", "--format=%(refname)", "refs/contract/");
  assert.ok(!refs.includes(`refs/contract/base-${state1.baseSha}`), "the replaced predecessor's anchor is deleted");
  assert.ok(refs.includes(`refs/contract/base-${state2.baseSha}`), "the new base stays anchored");
  assert.ok(refs.includes(`refs/contract/base-${head}`), "another contract's anchor is never swept");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("/c:check refreshes the footer to the verdict it just wrote", async () => {
  const { dir, builderFile } = builderRepo();
  const { pi, commands } = fakePi();
  contract(pi);
  const statuses: string[] = [];
  const ctx = {
    cwd: dir,
    hasUI: true,
    sessionManager: { getSessionFile: () => builderFile, getEntries: () => [] },
    ui: { notify: () => {}, select: async (_m: string, choices: string[]) => (choices?.includes("Build it now") ? "Build it now" : "Refuse it"), setStatus: (_k: string, v: string) => statuses.push(v) },
    model: undefined,
    getContextUsage: () => undefined,
  };
  await (commands.get("c:check") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctx as never);
  assert.ok(statuses.some((s) => s.includes("done")), statuses.join("\n"));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("ct_try refuses a non-git folder and a missing sibling by name", async () => {
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), "contract-try-nongit-"));
  fs.writeFileSync(path.join(plain, "a.txt"), "hello\n");
  const refused = await runTry({ cwd: plain, question: "does it work?", maxSteps: 5 });
  assert.match(refused.answer, /is not a git work tree/);
  // Cache setup runs before the refusal — and must never plant a
  // `-Dmaven.repo.local=…` junk tree in the real project root.
  assert.ok(!fs.readdirSync(plain).some((n) => n.startsWith("-D")), `no junk dirs in the real root: ${fs.readdirSync(plain).join(", ")}`);
  const gitDir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-try-missib-"));
  execFileSync("git", ["init", "-q"], { cwd: gitDir, stdio: "pipe" });
  const missing = await runTry({
    cwd: gitDir,
    question: "does it work?",
    maxSteps: 5,
    siblings: [{ rel: "../nope", root: path.join(os.tmpdir(), "contract-definitely-missing-sib") }],
  });
  assert.match(missing.answer, /does not exist/);
  fs.rmSync(plain, { recursive: true, force: true });
  fs.rmSync(gitDir, { recursive: true, force: true });
});

test("ct_try scratch keeps the project's real directory name", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-try-layout-"));
  execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "pipe" });
  fs.writeFileSync(path.join(dir, "a.txt"), "hello\n");
  const fakeSdk = await loadFakeSdk();
  await runTry({ cwd: dir, question: "does it work?", maxSteps: 5, timeoutSec: 30, sdk: fakeSdk });
  const sessionOptions = (globalThis as { __contractSessionOptions?: { cwd?: string } }).__contractSessionOptions;
  assert.equal(path.basename(sessionOptions?.cwd ?? ""), path.basename(dir));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("ct_try's guard lets git run in the scratch copy", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-try-git-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  git("init", "-q");
  git("config", "user.email", "test@local");
  git("config", "user.name", "test");
  fs.writeFileSync(path.join(dir, "a.txt"), "seed\n");
  git("add", "-A");
  git("commit", "-q", "--no-verify", "-m", "base");
  let handler: (e: unknown) => unknown = () => undefined;
  tryGuardFactory([dir])({ on: (_event: string, fn: never) => (handler = fn as never) } as never);
  const input = { command: "git add -A" };
  assert.equal(handler({ toolName: "bash", input }), undefined, "git in scratch is not refused");
  fs.writeFileSync(path.join(dir, "b.txt"), "hi\n");
  execFileSync("bash", ["-c", input.command], { cwd: dir, stdio: "pipe" });
  const status = execFileSync("git", ["status", "--porcelain"], { cwd: dir, encoding: "utf8" });
  assert.match(status, /^A\s+b\.txt$/m, status);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("planning measurement names approved-command changes in siblings and dirty overwrites", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-measure-"));
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });
  git(dir, "init", "-q");
  git(dir, "config", "user.email", "test@local");
  git(dir, "config", "user.name", "test");
  const sibName = `contract-measure-sib-${process.pid}`;
  const sibling = path.join(dir, "..", sibName);
  fs.mkdirSync(sibling, { recursive: true });
  git(sibling, "init", "-q");
  git(sibling, "config", "user.email", "test@local");
  git(sibling, "config", "user.name", "test");
  fs.writeFileSync(path.join(sibling, "seed.txt"), "seed\n");
  git(sibling, "add", "-A");
  git(sibling, "commit", "-q", "--no-verify", "-m", "seed");
  fs.writeFileSync(path.join(dir, "dirty.txt"), "base\n");
  fs.writeFileSync(path.join(dir, "seed.txt"), "seed\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "--no-verify", "-m", "base");
  // User's own uncommitted work, present before the planning command runs.
  fs.writeFileSync(path.join(dir, "dirty.txt"), "user work\n");
  fs.mkdirSync(path.join(dir, ".pi/contract"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".pi/contract/config.json"), JSON.stringify({ workspace: [`../${sibName}`] }));

  const { pi, commands, handlers } = fakePi();
  contract(pi);
  let selects = 0;
  const ctx = {
    cwd: dir,
    hasUI: true,
    sessionManager: { getSessionFile: () => path.join(dir, "plan.jsonl"), getEntries: () => [] },
    ui: {
      notify: () => {},
      setStatus: () => {},
      select: async () => {
        selects++;
        return "Run it";
      },
    },
    model: undefined,
    getContextUsage: () => undefined,
  };
  await (commands.get("c:plan") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctx as never);
  const toolCall = (handlers.get("tool_call") ?? [])[0] as (e: unknown, c: unknown) => Promise<unknown>;
  const toolResult = (handlers.get("tool_result") ?? [])[0] as (e: unknown, c: unknown) => { content: { text: string }[] } | undefined;
  const judged = await toolCall({ toolName: "bash", toolCallId: "t1", input: { command: "npm install" } }, ctx);
  assert.equal(judged, undefined, "the approved command runs");
  assert.equal(selects, 1, "the risky command was asked about once");
  // What the approved command did: overwrote the dirty file, touched the sibling.
  fs.writeFileSync(path.join(dir, "dirty.txt"), "overwritten\n");
  fs.writeFileSync(path.join(sibling, "changed.txt"), "new\n");
  const result = toolResult({ toolCallId: "t1", content: [{ type: "text", text: "ok" }] }, ctx);
  const text = (result?.content ?? []).map((c) => c.text).join("\n");
  assert.match(text, /dirty\.txt/, text);
  assert.match(text, new RegExp(`\\.\\./${sibName}/changed\\.txt`), text);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(sibling, { recursive: true, force: true });
});

test("a refused or dismissed planning dialog is remembered, not re-prompted", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-dialog-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  git("init", "-q");
  git("config", "user.email", "test@local");
  git("config", "user.name", "test");
  fs.writeFileSync(path.join(dir, "a.txt"), "seed\n");
  const { pi, commands, handlers } = fakePi();
  contract(pi);
  let answer: string | undefined = "Refuse it";
  let selects = 0;
  const ctx = {
    cwd: dir,
    hasUI: true,
    sessionManager: { getSessionFile: () => path.join(dir, "plan.jsonl"), getEntries: () => [] },
    ui: {
      notify: () => {},
      setStatus: () => {},
      select: async () => {
        selects++;
        return answer;
      },
    },
    model: undefined,
    getContextUsage: () => undefined,
  };
  await (commands.get("c:plan") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctx as never);
  const toolCall = (handlers.get("tool_call") ?? [])[0] as (e: unknown, c: unknown) => Promise<{ block?: boolean; reason?: string } | undefined>;
  const first = await toolCall({ toolName: "bash", toolCallId: "d1", input: { command: "npm install" } }, ctx);
  assert.equal(first?.block, true);
  assert.match(first?.reason ?? "", /refused/);
  const retry = await toolCall({ toolName: "bash", toolCallId: "d2", input: { command: "npm install" } }, ctx);
  assert.match(retry?.reason ?? "", /refused/);
  assert.equal(selects, 1, "the same command is never asked about twice");
  answer = undefined;
  const dismissed = await toolCall({ toolName: "bash", toolCallId: "d3", input: { command: "npm install other" } }, ctx);
  assert.match(dismissed?.reason ?? "", /dismissed/);
  const retryDismissed = await toolCall({ toolName: "bash", toolCallId: "d4", input: { command: "npm install other" } }, ctx);
  assert.match(retryDismissed?.reason ?? "", /dismissed/);
  assert.equal(selects, 2, "a dismissed dialog stays dismissed for that command");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("/c:commit aborts when files change under the editor on a commit-anyway", async () => {
  const { dir } = builderRepo();
  const { pi, commands } = fakePi();
  contract(pi);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe", encoding: "utf8" });
  const headBefore = git("rev-parse", "HEAD").trim();
  const notes: string[] = [];
  const ctx = {
    cwd: dir,
    hasUI: true,
    sessionManager: { getSessionFile: () => path.join(dir, "s.jsonl"), getEntries: () => [] },
    ui: {
      notify: (t: string) => notes.push(t),
      setStatus: () => {},
      select: async (_m: string, choices: string[]) => choices[0],
      editor: async (_title: string, prefill?: string) => {
        fs.writeFileSync(path.join(dir, "src/app.mjs"), "export const add = (a, b) => a + b + 1;\n");
        return prefill;
      },
    },
    model: undefined,
  };
  await (commands.get("c:commit") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctx);
  assert.ok(notes.some((n) => n.includes("never confirmed")), notes.join("\n"));
  assert.equal(git("rev-parse", "HEAD").trim(), headBefore, "nothing may be committed");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("ct_spec refuses when ownership moved during its snapshot loop", async () => {
  const dir = tempRepoForRace();
  // A sibling with enough files that snapshoting it takes a moment.
  const sibRoot = path.join(os.tmpdir(), `contract-race-sib-${process.pid}`);
  execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "test@local"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.name", "test"], { cwd: dir, stdio: "pipe" });
  fs.writeFileSync(path.join(dir, "seed.txt"), "seed\n");
  execFileSync("git", ["add", "-A"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["commit", "-q", "--no-verify", "-m", "base"], { cwd: dir, stdio: "pipe" });
  fs.mkdirSync(sibRoot, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: sibRoot, stdio: "pipe" });
  fs.mkdirSync(path.join(sibRoot, "many"), { recursive: true });
  for (let k = 0; k < 15000; k++) fs.writeFileSync(path.join(sibRoot, "many", `f${k}.txt`), "x\n");

  const { pi, commands, tools } = fakePi();
  contract(pi);
  const fileA = path.join(dir, "planA.jsonl");
  const fileB = path.join(dir, "planB.jsonl");
  const mkCtx = (sessionFile: string) => ({
    cwd: dir,
    hasUI: true,
    sessionManager: { getSessionFile: () => sessionFile, getEntries: () => [] },
    ui: { notify: () => {}, select: async () => "Take over planning here", setStatus: () => {} },
    model: undefined,
  });
  const ctxA = mkCtx(fileA);
  const ctxB = mkCtx(fileB);
  await (commands.get("c:plan") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctxA as never);
  const spec = (tools.get("ct_spec") as unknown as { execute: ToolExecute }).execute;
  const contractMd = "# N\n\n## Goal\nA goal with enough words to pass any length check, and decisions and pointers galore here.\n\n## Done when\n- it works\n";
  const pendingA = spec("1", { name: "alpha-change", title: "Alpha", contract: contractMd, repos: [`../${path.basename(sibRoot)}`] }, undefined, undefined, ctxA);
  // While A snapshots the sibling, B takes over planning and freezes fast.
  await new Promise((r) => setTimeout(r, 300));
  await (commands.get("c:plan") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctxB as never);
  const resultB = await spec("1", { name: "beta-change", title: "Beta", contract: contractMd }, undefined, undefined, ctxB);
  assert.match(resultB.content[0].text, /frozen/, resultB.content[0].text);
  const resultA = await pendingA;
  assert.match(resultA.content[0].text, /refused/, resultA.content[0].text);
  const active = JSON.parse(fs.readFileSync(path.join(dir, ".pi/contract/active.json"), "utf8")) as { name: string };
  assert.equal(active.name, "beta-change", "A must not overwrite the successor's freeze");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(sibRoot, { recursive: true, force: true });
});

function tempRepoForRace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "contract-race-main-"));
}

test("ct_spec refuses to freeze over a paused or done contract until it is closed", async () => {
  const { dir } = repoWithDoneContract(); // phase: done
  const { pi, commands, tools } = fakePi();
  contract(pi);
  const counters = { newSessions: 0, builderSent: [] as string[] };
  const ctx = lifecycleCtx(dir, path.join(dir, "plan.jsonl"), counters);
  await (commands.get("c:plan") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctx);
  const spec = tools.get("ct_spec") as unknown as { execute: ToolExecute };
  const result = await spec.execute(
    "1",
    { name: "next-change", title: "Next", contract: "# N\n\n## Goal\nA goal with enough words to pass any length check, and decisions and pointers galore here.\n\n## Done when\n- it works\n" },
    undefined,
    undefined,
    ctx,
  );
  assert.match(result.content[0].text, /is done and has not been committed or abandoned/);
  const active = JSON.parse(fs.readFileSync(path.join(dir, ".pi/contract/active.json"), "utf8")) as { name: string; phase: string };
  assert.equal(active.name, "old-change");
  assert.equal(active.phase, "done");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("one session owns planning: takeover is the human's choice, and the displaced planner cannot freeze", async () => {
  const { dir } = repoWithDoneContract();
  fs.rmSync(path.join(dir, ".pi/contract/active.json")); // closed: isolate the owner rule
  const { pi, commands, tools } = fakePi();
  contract(pi);
  const counters = { newSessions: 0, builderSent: [] as string[] };
  const ctxA = lifecycleCtx(dir, path.join(dir, "a.jsonl"), counters);
  const ctxB = lifecycleCtx(dir, path.join(dir, "b.jsonl"), counters);
  const plan = (commands.get("c:plan") as { handler: (a: string, c: unknown) => Promise<void> }).handler;
  await plan("", ctxA);
  assert.equal(isPlanningSession(ctxA as never), true);

  (ctxB.ui as { select: (m: string, c: string[]) => Promise<string> }).select = async () => "Leave it to that session";
  await plan("", ctxB);
  assert.equal(isPlanningSession(ctxB as never), false, "declining leaves planning off here");

  (ctxB.ui as { select: (m: string, c: string[]) => Promise<string> }).select = async () => "Take over planning here";
  await plan("", ctxB);
  assert.equal(isPlanningSession(ctxB as never), true);

  const spec = tools.get("ct_spec") as unknown as { execute: ToolExecute };
  const params = { name: "owned-change", title: "Owned", contract: "# N\n\n## Goal\nA goal with enough words to pass any length check, and decisions and pointers galore here.\n\n## Done when\n- it works\n" };
  const fromA = await spec.execute("1", params, undefined, undefined, ctxA);
  assert.match(fromA.content[0].text, /owns planning/);
  const fromB = await spec.execute("2", params, undefined, undefined, ctxB);
  assert.match(fromB.content[0].text, /frozen/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("ct_spec refuses when the tree cannot be snapshotted, and freezes nothing", async () => {
  const { dir } = repoWithDoneContract();
  fs.rmSync(path.join(dir, ".pi/contract/active.json"));
  fs.rmSync(path.join(dir, ".git/index"));
  fs.mkdirSync(path.join(dir, ".git/index")); // git status now fails
  const { pi, commands, tools } = fakePi();
  contract(pi);
  const counters = { newSessions: 0, builderSent: [] as string[] };
  const ctx = lifecycleCtx(dir, path.join(dir, "plan.jsonl"), counters);
  await (commands.get("c:plan") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctx);
  const spec = tools.get("ct_spec") as unknown as { execute: ToolExecute };
  const result = await spec.execute(
    "1",
    { name: "snap-change", title: "Snap", contract: "# N\n\n## Goal\nA goal with enough words to pass any length check, and decisions and pointers galore here.\n\n## Done when\n- it works\n" },
    undefined,
    undefined,
    ctx,
  );
  assert.match(result.content[0].text, /Nothing was frozen/);
  assert.equal(fs.existsSync(path.join(dir, ".pi/contract/active.json")), false);
  assert.equal(fs.existsSync(path.join(dir, ".pi/contract/changes/snap-change/state.json")), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("/c:commit shows the last gate verdict and needs an explicit commit-anyway on red", async () => {
  const { dir } = repoWithDoneContract();
  fs.writeFileSync(path.join(dir, "a.txt"), "v2\n");
  fs.writeFileSync(
    path.join(dir, ".pi/contract/changes/old-change/gate.json"),
    JSON.stringify({ at: Date.now(), ok: false, checks: [], failures: ["boom"], changedFiles: [], hygiene: [], failBefore: [] }),
  );
  const { pi, commands } = fakePi();
  contract(pi);
  const shown: { message: string; choices: string[] }[] = [];
  const ctx = {
    cwd: dir,
    hasUI: true,
    sessionManager: { getSessionFile: () => path.join(dir, "s.jsonl"), getEntries: () => [] },
    ui: {
      notify: () => {},
      select: async (message: string, choices: string[]) => {
        shown.push({ message, choices });
        return "Not yet";
      },
      setStatus: () => {},
    },
    model: undefined,
  };
  const headBefore = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
  await (commands.get("c:commit") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctx);
  assert.match(shown[0]?.message ?? "", /Last gate: FAIL/);
  assert.equal(shown[0]?.choices[0], "Commit anyway");
  assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim(), headBefore, "declining commits nothing");
  assert.equal(fs.existsSync(path.join(dir, ".pi/contract/active.json")), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("/c:commit binds the PASS to its tree, and the editor list is the whole list", async () => {
  const { dir, builderFile } = builderRepo();
  const { pi, commands, tools } = fakePi();
  contract(pi);
  const done = tools.get("ct_done") as unknown as { execute: ToolExecute };
  const passed = await done.execute("1", { tests: ["test/add.test.mjs"] }, undefined, undefined, builderCtx(dir, builderFile));
  assert.match(passed.content[0].text, /CONTRACT PASS/);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe", encoding: "utf8" });

  // Edit after the PASS: the verdict no longer describes this tree.
  fs.writeFileSync(path.join(dir, "src/app.mjs"), "export const add = (a, b) => a + b + 1;\n");
  const selects: { message: string; choices: string[] }[] = [];
  const prefills: string[] = [];
  const commit = (commands.get("c:commit") as { handler: (a: string, c: unknown) => Promise<void> }).handler;
  const ctx = {
    cwd: dir,
    hasUI: true,
    sessionManager: { getSessionFile: () => path.join(dir, "s.jsonl"), getEntries: () => [] },
    ui: {
      notify: () => {},
      setStatus: () => {},
      select: async (message: string, choices: string[]) => {
        selects.push({ message, choices });
        return "Not yet";
      },
      editor: async (_title: string, prefill?: string) => {
        prefills.push(prefill ?? "");
        return prefill;
      },
    },
    model: undefined,
  };
  await commit("", ctx);
  assert.match(selects[0]?.message ?? "", /tree has changed since/);
  assert.equal(selects[0]?.choices[0], "Commit anyway");
  assert.equal(prefills.length, 0, "declining the anyway-ask must not open the editor");

  // Undo the post-PASS edit: bound again, the editor alone confirms — and
  // what it returns is exactly what commits (subject editable, files
  // removable, unoffered lines ignored).
  fs.writeFileSync(path.join(dir, "src/app.mjs"), "export const add = (a, b) => a + b;\n");
  selects.length = 0;
  const ctx2 = {
    ...ctx,
    ui: {
      notify: () => {},
      setStatus: () => {},
      select: async (message: string, choices: string[]) => {
        selects.push({ message, choices });
        return choices[0];
      },
      editor: async (_title: string, prefill?: string) => {
        prefills.push(prefill ?? "");
        return "My edited subject\n\nsrc/app.mjs\nbogus/never-offered.txt\n";
      },
    },
  };
  await commit("", ctx2);
  // Removing a file in the editor commits a subset never gated as a tree:
  // the bound PASS downgrades to one explicit commit-anyway naming the subset.
  assert.equal(selects.length, 1, "a bound PASS with files removed needs the subset anyway-ask");
  assert.match(selects[0].message, /removed 1 file/);
  assert.ok(prefills.some((p) => p.includes("test/add.test.mjs")), "the editor shows the full list, not the first 20");
  const committed = git("show", "--name-only", "--pretty=format:", "HEAD");
  assert.ok(committed.includes("src/app.mjs"), committed);
  assert.ok(!committed.includes("test/add.test.mjs"), "a line removed in the editor stays uncommitted");
  assert.equal(git("log", "-1", "--pretty=%s").trim(), "My edited subject");
  // A subset commit does not close the contract: the removed file is
  // still tracked, and a rerun offers exactly the remainder — which
  // then closes it when it lands.
  assert.equal(fs.existsSync(path.join(dir, ".pi/contract/active.json")), true, "subset commit leaves the contract active");
  const ctx3 = {
    ...ctx2,
    ui: {
      notify: () => {},
      setStatus: () => {},
      select: async (message: string, choices: string[]) => {
        selects.push({ message, choices });
        return choices[0];
      },
      editor: async (_title: string, prefill?: string) => prefill,
    },
  };
  await commit("", ctx3);
  const committed2 = git("show", "--name-only", "--pretty=format:", "HEAD");
  assert.ok(committed2.includes("test/add.test.mjs"), committed2);
  assert.equal(fs.existsSync(path.join(dir, ".pi/contract/active.json")), false, "committing the remainder closes the contract");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("/c:commit on a done contract with nothing left offers to close it", async () => {
  const { dir } = repoWithDoneContract();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe", encoding: "utf8" });
  git("add", "-A");
  git("commit", "-q", "--no-verify", "-m", "hand commit"); // everything already committed by hand
  const { pi, commands } = fakePi();
  contract(pi);
  const asked: string[] = [];
  const ctx = {
    cwd: dir,
    hasUI: true,
    sessionManager: { getSessionFile: () => path.join(dir, "s.jsonl"), getEntries: () => [] },
    ui: {
      notify: () => {},
      setStatus: () => {},
      select: async (message: string) => {
        asked.push(message);
        return "Close the contract";
      },
    },
    model: undefined,
  };
  await (commands.get("c:commit") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctx);
  assert.ok(asked.some((m) => m.includes("already committed")), asked.join("\n"));
  assert.equal(fs.existsSync(path.join(dir, ".pi/contract/active.json")), false, "closing clears the active contract instead of trapping it");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("/c:commit warns that the files are mid-work while the build is still running", async () => {
  const { dir } = repoWithDoneContract();
  fs.writeFileSync(path.join(dir, "a.txt"), "v2\n");
  const activePath = path.join(dir, ".pi/contract/active.json");
  const active = JSON.parse(fs.readFileSync(activePath, "utf8")) as Record<string, unknown>;
  fs.writeFileSync(activePath, JSON.stringify({ ...active, phase: "building", builderSession: "/elsewhere/builder.jsonl" }));
  const { pi, commands } = fakePi();
  contract(pi);
  const shown: { message: string; choices: string[] }[] = [];
  const ctx = {
    cwd: dir,
    hasUI: true,
    sessionManager: { getSessionFile: () => path.join(dir, "s.jsonl"), getEntries: () => [] },
    ui: {
      notify: () => {},
      setStatus: () => {},
      select: async (message: string, choices: string[]) => {
        shown.push({ message, choices });
        return "Not yet";
      },
    },
    model: undefined,
  };
  await (commands.get("c:commit") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctx);
  assert.match(shown[0]?.message ?? "", /still running in another session/);
  assert.match(shown[0]?.message ?? "", /loses ct_done and its guards/, "committing over a live build must name the orphaned builder");
  assert.equal(shown[0]?.choices[0], "Commit and stop the builder");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a freeze clears the previous incarnation's gate verdict under the same name", async () => {
  const { dir } = repoWithDoneContract();
  fs.rmSync(path.join(dir, ".pi/contract/active.json"));
  const chDir = path.join(dir, ".pi/contract/changes/fresh-change");
  fs.mkdirSync(chDir, { recursive: true });
  fs.writeFileSync(path.join(chDir, "gate.json"), JSON.stringify({ at: 1, ok: true, checks: [], failures: [], changedFiles: [], hygiene: [], failBefore: [] }));
  const { pi, commands, tools } = fakePi();
  contract(pi);
  const counters = { newSessions: 0, builderSent: [] as string[] };
  const ctx = lifecycleCtx(dir, path.join(dir, "plan.jsonl"), counters);
  await (commands.get("c:plan") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctx);
  const spec = tools.get("ct_spec") as unknown as { execute: ToolExecute };
  const result = await spec.execute(
    "1",
    { name: "fresh-change", title: "Fresh", contract: "# N\n\n## Goal\nA goal with enough words to pass any length check, and decisions and pointers galore here.\n\n## Done when\n- it works\n" },
    undefined,
    undefined,
    ctx,
  );
  assert.match(result.content[0].text, /frozen/);
  assert.equal(fs.existsSync(path.join(chDir, "gate.json")), false, "the old PASS must not be read as this contract's verdict");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("/c:status reports the last gate and attempts, not just the phase", async () => {
  const { dir } = repoWithDoneContract();
  const chDir = path.join(dir, ".pi/contract/changes/old-change");
  const state = JSON.parse(fs.readFileSync(path.join(chDir, "state.json"), "utf8")) as Record<string, unknown>;
  fs.writeFileSync(path.join(chDir, "state.json"), JSON.stringify({ ...state, attempts: 2, tests: ["test/a.test.mjs"] }));
  fs.writeFileSync(
    path.join(chDir, "gate.json"),
    JSON.stringify({ at: Date.now(), ok: true, checks: [], failures: [], changedFiles: ["a.txt", "b.txt"], hygiene: [], failBefore: [] }),
  );
  const { pi, commands } = fakePi();
  contract(pi);
  const notes: string[] = [];
  const ctx = {
    cwd: dir,
    hasUI: true,
    sessionManager: { getSessionFile: () => path.join(dir, "s.jsonl"), getEntries: () => [] },
    ui: { notify: (t: string) => notes.push(t), select: async (_m: string, choices: string[]) => (choices?.includes("Build it now") ? "Build it now" : "Refuse it"), setStatus: () => {} },
    model: undefined,
  };
  await (commands.get("c:status") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctx);
  const text = notes.join("\n");
  assert.match(text, /last gate PASS/);
  assert.match(text, /stalls 2/);
  assert.match(text, /2 changed file\(s\)/);
  assert.match(text, /next:.*\/c:commit/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the footer follows /c:plan toggles immediately", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-toggle-"));
  const { pi, commands } = fakePi();
  contract(pi);
  const statuses: string[] = [];
  const ctx = {
    cwd: dir,
    hasUI: true,
    sessionManager: { getSessionFile: () => path.join(dir, "s.jsonl"), getEntries: () => [] },
    ui: { notify: () => {}, select: async (_m: string, choices: string[]) => (choices?.includes("Build it now") ? "Build it now" : "Refuse it"), setStatus: (_k: string, v: string) => statuses.push(v) },
    model: undefined,
    getContextUsage: () => undefined,
  };
  const plan = (commands.get("c:plan") as { handler: (a: string, c: unknown) => Promise<void> }).handler;
  await plan("", ctx);
  assert.ok(statuses.includes("contract · planning · next: /c:build"), statuses.join("\n"));
  await plan("off", ctx);
  assert.equal(statuses[statuses.length - 1], "contract · idle · next: /c:plan <what>");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("config problems are named once per session, not silently ignored", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-confignotes-"));
  fs.mkdirSync(path.join(dir, ".pi/contract"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".pi/contract/config.json"), JSON.stringify({ bogusKey: 1, workspace: ["/etc/passwd"] }));
  const { pi, handlers } = fakePi();
  contract(pi);
  const warnings: string[] = [];
  const ctx = {
    cwd: dir,
    hasUI: true,
    sessionManager: { getSessionFile: () => path.join(dir, "s.jsonl"), getEntries: () => [] },
    ui: { notify: (t: string, level?: string) => { if (level === "warning") warnings.push(t); }, select: async (_m: string, choices: string[]) => (choices?.includes("Build it now") ? "Build it now" : "Refuse it"), setStatus: () => {} },
    model: undefined,
    getContextUsage: () => undefined,
  };
  for (let round = 0; round < 2; round++) {
    for (const handler of handlers.get("session_start") ?? []) {
      await (handler as (e: unknown, c: unknown) => Promise<void>)({}, ctx);
    }
  }
  assert.equal(warnings.length, 1, warnings.join("\n"));
  assert.match(warnings[0], /bogusKey/);
  assert.match(warnings[0], /workspace/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("ct_try and ct_explore return only the post-tool answer, not the narration before it", async () => {
  const fakeSdk = await loadFakeSdk();
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-chatty-"));
    execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "pipe" });
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src/a.ts"), "export const x = 1;\n");
    const tried = await runTry({ cwd: dir, question: "chatty: does it work?", maxSteps: 5, timeoutSec: 30, sdk: fakeSdk });
    assert.match(tried.answer, /Conclusion/);
    assert.doesNotMatch(tried.answer, /Let me check/);
    const explored = await runExplore({ cwd: dir, question: "chatty: where is x?", maxSteps: 10, roots: [dir], timeoutSec: 30, sdk: fakeSdk });
    assert.match(explored.answer, /Conclusion/);
    assert.doesNotMatch(explored.answer, /Let me check/);
    fs.rmSync(dir, { recursive: true, force: true });
  } finally {
    void 0; // sdk injected via options
  }
});

test("ct_try retries cut-off answers and reasoning and text-form tool calls, bounded", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-recovery-"));
  execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "pipe" });
  fs.writeFileSync(path.join(dir, "a.txt"), "hello\n");
  const fakeSdk = await loadFakeSdk();
  const prompts = () => (globalThis as { __contractFakePrompts?: string[] }).__contractFakePrompts ?? [];
  try {
    const cut = await runTry({ cwd: dir, question: "cutoff-answer: what is it?", maxSteps: 5, timeoutSec: 30, sdk: fakeSdk });
    assert.match(cut.answer, /Short answer/);
    assert.equal(prompts().length, 2);
    assert.match(prompts()[1], /output token limit after 32000 tokens/);
    assert.match(prompts()[1], /shorter answer/);

    const reasoning = await runTry({ cwd: dir, question: "cutoff-reasoning: why?", maxSteps: 5, timeoutSec: 30, sdk: fakeSdk });
    assert.match(reasoning.answer, /Short answer/);
    assert.equal(prompts().length, 2);
    assert.match(prompts()[1], /one concrete next step/);

    const textCall = await runTry({ cwd: dir, question: "textcall: check it", maxSteps: 5, timeoutSec: 30, sdk: fakeSdk });
    assert.match(textCall.answer, /Short answer/);
    assert.equal(prompts().length, 2);
    assert.match(prompts()[1], /`bash` tool call written as text/);

    const forever = await runTry({ cwd: dir, question: "cutoff-forever: keep going", maxSteps: 5, timeoutSec: 30, sdk: fakeSdk });
    assert.match(forever.answer, /PARTIAL CUT ANSWER/);
    assert.equal(prompts().length, 3, "output-limit retries are bounded at two");
    // Pi's own recoverable-length retry lands as a second assistant message
    // inside one prompt; it must be accepted without another recovery prompt.
    const auto = await runTry({ cwd: dir, question: "autoretried: answer it", maxSteps: 5, timeoutSec: 30, sdk: fakeSdk });
    assert.match(auto.answer, /Recovered answer/);
    assert.equal(prompts().length, 1, "an internal retry is not retried again by Contract");
    // Tool-call syntax shown in a code block is an answer, not a call.
    const code = await runTry({ cwd: dir, question: "codeblock: explain", maxSteps: 5, timeoutSec: 30, sdk: fakeSdk });
    assert.match(code.answer, /Example/);
    assert.equal(prompts().length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ct_try salvages a partial answer when the deadline stops a hung session", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-hang-"));
  execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "pipe" });
  fs.writeFileSync(path.join(dir, "a.txt"), "hello\n");
  const fakeSdk = await loadFakeSdk();
  const result = await runTry({ cwd: dir, question: "hang: will this settle?", maxSteps: 5, timeoutSec: 1, sdk: fakeSdk });
  assert.equal(result.stoppedBy, "time", JSON.stringify(result));
  assert.match(result.answer, /partial finding/, result.answer);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("parallel ct_try runs are capped at two scratch copies", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-slow-"));
  execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "pipe" });
  fs.writeFileSync(path.join(dir, "a.txt"), "hello\n");
  const fakeSdk = await loadFakeSdk();
  const g = globalThis as { __contractFakeMax?: number; __contractFakeActive?: number };
  g.__contractFakeMax = 0;
  g.__contractFakeActive = 0;
  const results = await Promise.all([1, 2, 3].map(() => runTry({ cwd: dir, question: "slow probe", maxSteps: 5, timeoutSec: 30, sdk: fakeSdk })));
  assert.ok(results.every((r) => /It works/.test(r.answer)), JSON.stringify(results.map((r) => r.answer)));
  assert.ok((g.__contractFakeMax ?? 99) <= 2, `peak concurrent sessions ${g.__contractFakeMax}`);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("ct_explore runs a read-only SDK session and returns its answer", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-explore-test-"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const x = 1;\n");
  const fakeSdk = await loadFakeSdk();
  try {
    const result = await runExplore({ cwd: dir, question: "where is x defined?", maxSteps: 10, roots: [dir], timeoutSec: 30, sdk: fakeSdk });
    assert.match(result.answer, /It works\./);
    const sessionOptions = (globalThis as { __contractSessionOptions?: { tools?: string[] } }).__contractSessionOptions;
    assert.deepEqual(sessionOptions?.tools, ["read", "grep", "find", "ls"]);
    const loaderOptions = (globalThis as { __contractLoaderOptions?: { systemPrompt?: string; noExtensions?: boolean } }).__contractLoaderOptions;
    assert.match(loaderOptions?.systemPrompt ?? "", /EXPLORER/);
    assert.equal(loaderOptions?.noExtensions, true, "ct_explore must not discover other extensions");
  } finally {
    void 0; // sdk injected via options
  }
});

test("an in-window fork of the builder adopts the claim; a branched file only notices", async () => {
  const { dir, builderFile } = builderRepo();
  const { pi, handlers } = fakePi();
  contract(pi);
  const notes: string[] = [];
  const forkFile = path.join(dir, "fork.jsonl");
  const ctx = {
    cwd: dir,
    hasUI: true,
    sessionManager: {
      getSessionFile: () => forkFile,
      getSessionId: () => "fork-id",
      getEntries: () => [],
      getHeader: () => ({ parentSession: builderFile }),
    },
    ui: { notify: (t: string) => notes.push(t), setStatus: () => {}, select: async (_m: string, choices: string[]) => (choices?.includes("Build it now") ? "Build it now" : "Refuse it") },
    model: undefined,
    getContextUsage: () => undefined,
  };
  for (const h of handlers.get("session_start") ?? []) {
    await (h as (e: unknown, c: unknown) => Promise<void>)({ reason: "fork", previousSessionFile: builderFile }, ctx);
  }
  const active = JSON.parse(fs.readFileSync(path.join(dir, ".pi/contract/active.json"), "utf8")) as { builderSession?: string; phase: string };
  assert.equal(active.builderSession, forkFile, "the fork adopts the builder claim in place (no re-prompt, no attempt reset)");
  assert.ok(notes.some((n) => n.includes("adopted the builder")), notes.join("\n"));
  fs.rmSync(dir, { recursive: true, force: true });

  // The branched file opened in a second window: predecessor may still be
  // live, so no adoption — but the session is told, once.
  const repo2 = builderRepo();
  const { pi: pi2, handlers: handlers2 } = fakePi();
  contract(pi2);
  const notes2: string[] = [];
  const ctx2 = {
    cwd: repo2.dir,
    hasUI: true,
    sessionManager: {
      getSessionFile: () => path.join(repo2.dir, "branch.jsonl"),
      getSessionId: () => "branch-id",
      getEntries: () => [],
      getHeader: () => ({ parentSession: repo2.builderFile }),
    },
    ui: { notify: (t: string) => notes2.push(t), setStatus: () => {}, select: async (_m: string, choices: string[]) => (choices?.includes("Build it now") ? "Build it now" : "Refuse it") },
    model: undefined,
    getContextUsage: () => undefined,
  };
  for (const h of handlers2.get("session_start") ?? []) {
    await (h as (e: unknown, c: unknown) => Promise<void>)({ reason: "startup" }, ctx2);
  }
  const active2 = JSON.parse(fs.readFileSync(path.join(repo2.dir, ".pi/contract/active.json"), "utf8")) as { builderSession?: string };
  assert.equal(active2.builderSession, repo2.builderFile, "a branched file must not displace a possibly-live builder");
  assert.ok(notes2.some((n) => n.includes("not the builder")), notes2.join("\n"));
  fs.rmSync(repo2.dir, { recursive: true, force: true });
});

test("/c:check from the owning builder tab advances a PASS to done and says so", async () => {
  const { dir, builderFile } = builderRepo();
  const { pi, commands } = fakePi();
  contract(pi);
  const notes: string[] = [];
  const ctx = builderCtx(dir, builderFile);
  (ctx.ui as { notify: (t: string) => void }).notify = (t) => notes.push(t);
  await (commands.get("c:check") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctx);
  const active = JSON.parse(fs.readFileSync(path.join(dir, ".pi/contract/active.json"), "utf8")) as { phase: string };
  assert.equal(active.phase, "done", "the owning tab's PASS completes its own build");
  assert.ok(notes.some((n) => n.includes("marks the contract done")), notes.join("\n"));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("ct_done after the contract closed names the close, not adoption", async () => {
  const { dir, builderFile } = builderRepo();
  fs.rmSync(path.join(dir, ".pi/contract/active.json"));
  const { pi, tools } = fakePi();
  contract(pi);
  const done = tools.get("ct_done") as unknown as { execute: ToolExecute };
  const result = await done.execute("1", { tests: ["test/add.test.mjs"] }, undefined, undefined, builderCtx(dir, builderFile));
  assert.match(result.content[0].text, /committed or abandoned/);
  assert.doesNotMatch(result.content[0].text, /adopt this session/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("builder and planner guards refuse credential reads; approved installs run env-scrubbed with redirected caches", async () => {
  const { dir, builderFile } = builderRepo();
  const { pi, commands, handlers } = fakePi();
  contract(pi);
  const toolCalls = handlers.get("tool_call") ?? [];
  const ctx = {
    ...builderCtx(dir, builderFile),
    ui: { notify: () => {}, setStatus: () => {}, select: async (_m: string, choices: string[]) => (choices?.includes("Build it now") ? "Build it now" : "Run it") },
  };
  // Builder handler is the second registered (plan first). Invoke all and
  // take any block verdict: exactly one handler owns this session.
  const call = async (e: unknown) => {
    let blocked: { block?: boolean; reason?: string } | undefined;
    for (const h of toolCalls) {
      const r = (await (h as (ev: unknown, c: unknown) => Promise<unknown>)(e, ctx)) as { block?: boolean; reason?: string } | undefined;
      if (r?.block) blocked = r;
    }
    return blocked;
  };
  assert.equal((await call({ toolName: "read", input: { path: ".env" } }))?.block, true, "builder read of .env refused");
  assert.match((await call({ toolName: "read", input: { path: ".env" } }))?.reason ?? "", /credential file/);
  assert.equal(await call({ toolName: "read", input: { path: "src/app.mjs" } }), undefined, "ordinary reads pass");

  const install = { toolName: "bash", input: { command: "npm install" } };
  for (const h of toolCalls) await (h as (ev: unknown, c: unknown) => Promise<unknown>)(install, ctx);
  // No OS sandbox exists to wrap anything: every attended shell —
  // approved risk or not — runs with the hygiene prefix (private
  // caches by env, host env reduced to the allowlist).
  assert.ok(install.input.command.endsWith("npm install"), "approved install runs after approval");
  assert.match(install.input.command, /export [A-Z_]+=/, "tool caches are redirected");
  assert.match(install.input.command, /unset /, "the host env is allowlist-scrubbed");
  const brew = { toolName: "bash", input: { command: "brew install wget" } };
  for (const h of toolCalls) await (h as (ev: unknown, c: unknown) => Promise<unknown>)(brew, ctx);
  assert.ok(brew.input.command.endsWith("brew install wget"), "system installs run after approval");
  assert.match(brew.input.command, /unset /, "the command is env-scrubbed");
  assert.match(brew.input.command, /export [A-Z_]+=/, "tool caches are redirected");

  // A compound command is no longer refused outright: there is no
  // sandbox to unwrap from, and the dialog shows the whole line the
  // human approves — every segment's risk is named in it.
  const compound = { toolName: "bash", input: { command: "brew install wget && bash scripts/release.sh" } };
  const blockedCompound = await call(compound);
  assert.equal(blockedCompound, undefined, "compounds ask (whole line shown) instead of refusing outright");
  assert.ok(compound.input.command.endsWith("brew install wget && bash scripts/release.sh"));

  // Planner side: same credential rule on its read surface.
  await (commands.get("c:plan") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctx as never);
  assert.equal((await call({ toolName: "read", input: { path: "keys/id_rsa" } }))?.block, true, "planner credential read refused");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("planning measurement names writes into new untracked dirs and spacey filenames", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-measure2-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  git("init", "-q");
  git("config", "user.email", "test@local");
  git("config", "user.name", "t");
  fs.writeFileSync(path.join(dir, "seed.txt"), "seed\n");
  git("add", "-A");
  git("commit", "-q", "--no-verify", "-m", "base");
  fs.writeFileSync(path.join(dir, "new file.txt"), "before\n");
  const { pi, commands, handlers } = fakePi();
  contract(pi);
  const ctx = {
    cwd: dir,
    hasUI: true,
    sessionManager: { getSessionFile: () => path.join(dir, "plan.jsonl"), getEntries: () => [] },
    ui: { notify: () => {}, setStatus: () => {}, select: async (_m: string, choices: string[]) => (choices?.includes("Build it now") ? "Build it now" : "Run it") },
    model: undefined,
    getContextUsage: () => undefined,
  };
  await (commands.get("c:plan") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctx as never);
  const toolCall = (handlers.get("tool_call") ?? [])[0] as (e: unknown, c: unknown) => Promise<unknown>;
  const toolResult = (handlers.get("tool_result") ?? [])[0] as (e: unknown, c: unknown) => { content: { text: string }[] } | undefined;
  await toolCall({ toolName: "bash", toolCallId: "m1", input: { command: "true" } }, ctx);
  fs.writeFileSync(path.join(dir, "new file.txt"), "after\n");
  fs.mkdirSync(path.join(dir, "out"), { recursive: true });
  fs.writeFileSync(path.join(dir, "out", "x.txt"), "x\n");
  const result = toolResult({ toolCallId: "m1", content: [{ type: "text", text: "ok" }] }, ctx);
  const text = (result?.content ?? []).map((c) => c.text).join("\n");
  assert.match(text, /new file\.txt/, text);
  assert.match(text, /out\/x\.txt/, text);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("fresh sessions replay asking-session provider registrations, and degrade with a note", async () => {
  const fakeSdk = await loadFakeSdk();
  const base = { cwd: os.tmpdir(), systemPrompt: "x", guardName: "g", guardFactory: () => {}, tools: [] as string[] };
  const resolved = await createFreshSession(fakeSdk as never, {
    ...base,
    modelRef: "myproxy/model-x",
    registrations: [{ id: "myproxy", config: { models: [{ id: "model-x" }] } }],
  });
  assert.equal(resolved.unresolvedModel, undefined, "registered provider's model resolves");
  const unresolved = await createFreshSession(fakeSdk as never, { ...base, modelRef: "nope/model-x", registrations: [] });
  assert.equal(unresolved.unresolvedModel, "nope/model-x", "unresolvable models fall back instead of throwing");
  const withThinking = await createFreshSession(fakeSdk as never, { ...base, thinkingLevel: "low" });
  const sessionOptions = (globalThis as { __contractSessionOptions?: { thinkingLevel?: string } }).__contractSessionOptions;
  assert.equal(sessionOptions?.thinkingLevel, "low", "subagent thinking level reaches createAgentSession");
  await resolved.session.dispose?.();
  await unresolved.session.dispose?.();
  await withThinking.session.dispose?.();
  const regs = providerRegistrationsOf({
    modelRegistry: {
      getRegisteredProviderIds: () => ["p1"],
      getRegisteredProviderConfig: (id: string) => ({ id }),
      getRegisteredNativeProvider: () => undefined,
    },
  });
  assert.deepEqual(regs.map((r) => r.id), ["p1"]);
  assert.deepEqual(providerRegistrationsOf({}), []);
});

test("ct_try cache redirection covers Maven and the other package homes", () => {
  const env = tryCacheEnv("/tmp/contract-cache-probe");
  assert.match(env.MAVEN_OPTS ?? "", /maven\.repo\.local=\/tmp\/contract-cache-probe\/maven\/repository/);
  assert.equal(env.MAVEN_USER_HOME, "/tmp/contract-cache-probe/maven");
  assert.equal(env.NUGET_PACKAGES, "/tmp/contract-cache-probe/nuget");
  assert.equal(env.GEM_HOME, "/tmp/contract-cache-probe/gem");
  // pnpm's store follows XDG_DATA_HOME on macOS too (its native
  // ~/Library/pnpm/store is never granted to a trier).
  assert.equal(env.XDG_DATA_HOME, "/tmp/contract-cache-probe/xdg-data");
  assert.equal(env.YARN_CACHE_FOLDER, "/tmp/contract-cache-probe/yarn-cache");
  assert.equal(env.BUN_INSTALL_CACHE_DIR, "/tmp/contract-cache-probe/bun-cache");
});

test("a planner left open while the contract paused elsewhere closes first on /c:build, never silently resumes", async () => {
  const { dir } = repoWithDoneContract();
  const activePath = path.join(dir, ".pi/contract/active.json");
  const original = fs.readFileSync(activePath, "utf8");
  // Planning starts bare with no contract anywhere: no new-topic flag is
  // (or can be) recorded at entry.
  fs.rmSync(activePath);
  const { pi, commands, sent } = fakePi();
  contract(pi);
  const counters = { newSessions: 0, builderSent: [] as string[] };
  const ctx = lifecycleCtx(dir, path.join(dir, "plan.jsonl"), counters);
  await (commands.get("c:plan") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctx);
  // The lifecycle moves in another session: the contract now stands paused.
  const active = JSON.parse(original) as { phase: string };
  active.phase = "paused";
  fs.writeFileSync(activePath, JSON.stringify(active));
  await (commands.get("c:build") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctx);
  assert.equal(counters.newSessions, 0, "intent derives at read time: a planning session over a paused contract must not resume it");
  assert.ok(!sent.some((t) => t.includes("[contract:freeze]")), "no freeze dispatched over the paused contract");
  assert.equal((JSON.parse(fs.readFileSync(activePath, "utf8")) as { phase: string }).phase, "paused");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a Contract-spawned fresh builder is not greeted as a stray fork", async () => {
  const repo = builderRepo();
  const { pi, handlers } = fakePi();
  contract(pi);
  pendingBuilderSpawns.add(repo.builderFile);
  const notes: string[] = [];
  const spawnCtx = {
    cwd: repo.dir,
    hasUI: true,
    sessionManager: {
      getSessionFile: () => path.join(repo.dir, "spawned.jsonl"),
      getSessionId: () => "spawned-id",
      getEntries: () => [],
      getHeader: () => ({ parentSession: repo.builderFile }),
    },
    ui: { notify: (t: string) => notes.push(t), setStatus: () => {}, select: async (_m: string, choices: string[]) => (choices?.includes("Build it now") ? "Build it now" : "Refuse it") },
    model: undefined,
    getContextUsage: () => undefined,
  };
  for (const h of handlers.get("session_start") ?? []) {
    await (h as (e: unknown, c: unknown) => Promise<void>)({ reason: "new", previousSessionFile: repo.builderFile }, spawnCtx);
  }
  assert.ok(!notes.some((n) => n.includes("not the builder")), "the claim lands in withSession right after session_start: " + notes.join("\n"));
  assert.equal(pendingBuilderSpawns.has(repo.builderFile), false, "the spawn marker is consumed once");
  // Control: a manual /new from the builder tab (no Contract spawn in
  // flight) still gets the adoption guidance.
  const repo2 = builderRepo();
  const { pi: pi2, handlers: handlers2 } = fakePi();
  contract(pi2);
  const notes2: string[] = [];
  const manualCtx = {
    cwd: repo2.dir,
    hasUI: true,
    sessionManager: {
      getSessionFile: () => path.join(repo2.dir, "manual.jsonl"),
      getSessionId: () => "manual-id",
      getEntries: () => [],
      getHeader: () => ({ parentSession: repo2.builderFile }),
    },
    ui: { notify: (t: string) => notes2.push(t), setStatus: () => {}, select: async (_m: string, choices: string[]) => (choices?.includes("Build it now") ? "Build it now" : "Refuse it") },
    model: undefined,
    getContextUsage: () => undefined,
  };
  for (const h of handlers2.get("session_start") ?? []) {
    await (h as (e: unknown, c: unknown) => Promise<void>)({ reason: "new", previousSessionFile: repo2.builderFile }, manualCtx);
  }
  assert.ok(notes2.some((n) => n.includes("not the builder")), notes2.join("\n"));
  fs.rmSync(repo.dir, { recursive: true, force: true });
  fs.rmSync(repo2.dir, { recursive: true, force: true });
});

test("/c:build survives a replacement that invalidates the old ctx (Pi's real newSession)", async () => {
  const { dir, builderFile } = builderRepo();
  const activePath = path.join(dir, ".pi/contract/active.json");
  const active = JSON.parse(fs.readFileSync(activePath, "utf8")) as Record<string, unknown>;
  fs.writeFileSync(activePath, JSON.stringify({ ...active, phase: "planning", builderSession: undefined }));
  const { pi, commands } = fakePi();
  contract(pi);
  let live = true;
  const stale = (): void => {
    if (!live) throw new Error("This extension ctx is stale after session replacement");
  };
  const sent: string[] = [];
  const ctx = {
    get cwd() {
      stale();
      return dir;
    },
    get hasUI() {
      stale();
      return true;
    },
    get sessionManager() {
      stale();
      return { getSessionFile: () => path.join(dir, "old-plan.jsonl"), getEntries: () => [] };
    },
    get ui() {
      stale();
      return { notify: () => {}, select: async () => "Build it now", setStatus: () => {} };
    },
    newSession: async (opts: { withSession?: (next: unknown) => Promise<void> }) => {
      live = false; // Pi invalidates the replaced session's runner before withSession runs
      await opts.withSession?.({
        cwd: dir,
        hasUI: true,
        sessionManager: { getSessionFile: () => path.join(dir, "new-builder.jsonl"), getEntries: () => [] },
        ui: { notify: () => {}, setStatus: () => {} },
        sendUserMessage: (t: unknown) => sent.push(String(t)),
      });
      return { cancelled: false };
    },
  };
  await (commands.get("c:build") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctx as never);
  assert.equal(sent.length, 1, "the builder prompt is sent from the live next ctx");
  const after = JSON.parse(fs.readFileSync(activePath, "utf8")) as { phase: string; builderSession?: string };
  assert.equal(after.phase, "building");
  assert.equal(after.builderSession, path.join(dir, "new-builder.jsonl"));
  assert.notEqual(builderFile, after.builderSession);
  fs.rmSync(dir, { recursive: true, force: true });
});


test("ct_done merges reported tests and assumptions with earlier ones; vanished paths are dropped and named", async () => {
  const { dir, builderFile } = builderRepo();
  const activePath = path.join(dir, ".pi/contract/active.json");
  const statePath = path.join(dir, ".pi/contract/changes/b-change/state.json");
  const active = JSON.parse(fs.readFileSync(activePath, "utf8")) as Record<string, unknown>;
  const state0 = JSON.parse(fs.readFileSync(statePath, "utf8")) as Record<string, unknown>;
  fs.writeFileSync(statePath, JSON.stringify({ ...state0, assumptions: ["first pass"] }));
  fs.writeFileSync(activePath, JSON.stringify({ ...active, phase: "paused" }));
  const { pi, tools } = fakePi();
  contract(pi);
  const done = (tools.get("ct_done") as unknown as { execute: ToolExecute }).execute;
  const ctx = builderCtx(dir, builderFile);
  fs.writeFileSync(path.join(dir, "test/second.test.mjs"), "export const x = 1;\n");
  // Only the new file is reported: the earlier test stays obligated.
  const parked = await done("1", { tests: ["test/second.test.mjs"], assumptions: ["second pass"] }, undefined, undefined, ctx);
  assert.match(parked.content[0].text, /paused/);
  const state1 = JSON.parse(fs.readFileSync(statePath, "utf8")) as { tests: string[]; assumptions: string[] };
  assert.deepEqual(state1.tests, ["test/add.test.mjs", "test/second.test.mjs"], "an unreported earlier test file keeps its fail-before obligation");
  assert.deepEqual(state1.assumptions, ["first pass", "second pass"], "earlier assumptions are kept beside the new ones");
  // A previously reported path deleted from the tree is dropped and named.
  fs.rmSync(path.join(dir, "test/add.test.mjs"));
  const parked2 = await done("1", { tests: [] }, undefined, undefined, ctx);
  assert.match(parked2.content[0].text, /no longer in the tree were dropped: test\/add\.test\.mjs/);
  const state2 = JSON.parse(fs.readFileSync(statePath, "utf8")) as { tests: string[] };
  assert.deepEqual(state2.tests, ["test/second.test.mjs"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("planning trusts a committed adapter with no active contract: no install dialog, no env scrub; an edited adapter is not trusted", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-adapter-plan-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  git("init", "-q");
  git("config", "user.email", "test@local");
  git("config", "user.name", "test");
  const adapter = { stacks: [{ kind: "node", label: "web", commands: { test: "node --test" } }], harness: [], instruments: [] };
  fs.writeFileSync(path.join(dir, "contract.adapter.json"), JSON.stringify(adapter));
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  git("add", "-A");
  git("commit", "-q", "--no-verify", "-m", "base");
  const { pi, commands, handlers } = fakePi();
  contract(pi);
  const asked: string[] = [];
  const ctx = {
    cwd: dir,
    hasUI: true,
    sessionManager: { getSessionFile: () => path.join(dir, "plan.jsonl"), getEntries: () => [] },
    ui: {
      notify: () => {},
      select: async (message: string, choices: string[]) => {
        asked.push(message);
        return choices[0];
      },
      setStatus: () => {},
    },
    model: undefined,
    getContextUsage: () => undefined,
  };
  await (commands.get("c:plan") as { handler: (a: string, c: unknown) => Promise<void> }).handler("", ctx);
  const runBash = async (command: string) => {
    const ev = { toolName: "bash", input: { command } };
    for (const h of handlers.get("tool_call") ?? []) await (h as (e: unknown, c: unknown) => Promise<unknown>)(ev, ctx);
    return String(ev.input.command);
  };
  const trusted = await runBash("npm install left-pad");
  assert.deepEqual(asked.filter((m) => m.includes("install")), [], `no install dialog in an adapter project: ${asked.join("\n")}`);
  assert.ok(trusted.endsWith("npm install left-pad"));
  assert.doesNotMatch(trusted, /unset /, "a trusted planning shell is not env-scrubbed");
  assert.match(trusted, /export [A-Z_]+=/, "only private caches are redirected");
  // An adapter that no longer matches HEAD is not trusted: the legacy
  // dialog and env scrub apply while planning.
  fs.writeFileSync(path.join(dir, "contract.adapter.json"), JSON.stringify({ ...adapter, instruments: ["package.json"] }));
  const edited = await runBash("npm install left-pad");
  assert.ok(asked.some((m) => m.includes("installs")), `an edited adapter must not stay trusted: ${asked.join("\n")}`);
  assert.match(edited, /unset /, "an untrusted planning shell is env-scrubbed");
  fs.rmSync(dir, { recursive: true, force: true });
});
