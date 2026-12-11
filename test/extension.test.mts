import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import contract from "../extensions/contract/index.ts";
import { isPlanningSession } from "../extensions/contract/plan.ts";
import { writeActive } from "../extensions/contract/state.ts";
import { PLANNER_SECTION } from "../extensions/contract/prompts.ts";
import { exploreGuardFactory, runExplore } from "../extensions/contract/explore.ts";
import { runTry, tryGuardFactory } from "../extensions/contract/try.ts";

function fakePi() {
  const commands = new Map<string, unknown>();
  const tools = new Map<string, { name: string }>();
  const handlers = new Map<string, unknown[]>();
  const pi = {
    registerCommand: (name: string, def: unknown) => commands.set(name, def),
    registerTool: (def: { name: string }) => tools.set(def.name, def),
    on: (event: string, fn: unknown) => handlers.set(event, [...(handlers.get(event) ?? []), fn]),
    sendUserMessage: () => {},
  };
  return { pi: pi as never, commands, tools, handlers };
}

test("the extension registers the Contract commands and tools, with no pb names", () => {
  const { pi, commands, tools } = fakePi();
  contract(pi);
  for (const name of ["contract:plan", "contract:build", "contract:check", "contract:commit", "contract:status"]) {
    assert.ok(commands.has(name), `missing command ${name}`);
  }
  for (const name of ["ct_try", "ct_explore", "ct_spec", "ct_done"]) {
    assert.ok(tools.has(name), `missing tool ${name}`);
  }
  assert.ok(![...commands.keys(), ...tools.keys()].some((n) => n.includes("pb")));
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

  // Tier 1: printing the environment is refused in ct_try; using a key is not.
  const printEnv = handler({ toolName: "bash", input: { command: "printenv" } }) as { block?: boolean; reason?: string };
  assert.equal(printEnv.block, true);
  assert.match(printEnv.reason ?? "", /print the environment/);
  const useKey = { toolName: "bash", input: { command: 'curl -s -H "Authorization: Bearer $API_KEY" https://api.example.test/' } };
  assert.equal(handler(useKey), undefined);
});

test("ct_try runs a scratch SDK session and returns its answer", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-try-test-"));
  fs.writeFileSync(path.join(dir, "a.txt"), "hello\n");
  const here = path.dirname(fileURLToPath(import.meta.url));
  process.env.CONTRACT_SDK_MODULE = path.join(here, "fake-sdk.mjs");
  try {
    const result = await runTry({ cwd: dir, question: "does it work?", maxSteps: 5, timeoutSec: 30 });
    assert.match(result.answer, /It works\./);
    const loaderOptions = (globalThis as { __contractLoaderOptions?: { extensionFactories?: unknown[] } }).__contractLoaderOptions;
    assert.equal(loaderOptions?.extensionFactories?.length, 1);
    const sessionOptions = (globalThis as { __contractSessionOptions?: { tools?: string[] } }).__contractSessionOptions;
    assert.deepEqual(sessionOptions?.tools, ["read", "grep", "find", "ls", "write", "edit", "bash"]);
  } finally {
    delete process.env.CONTRACT_SDK_MODULE;
  }
});

test("the explore guard keeps reads inside the project and refuses writes", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "contract-explore-"));
  let handler: (e: unknown) => unknown = () => undefined;
  const pi = { on: (_event: string, fn: never) => (handler = fn as never) };
  exploreGuardFactory([root])(pi as never);

  assert.equal(handler({ toolName: "read", input: { path: "src/a.ts" } }), undefined);
  const outside = handler({ toolName: "read", input: { path: "/etc/passwd" } }) as { block?: boolean };
  assert.equal(outside.block, true);
  const bash = handler({ toolName: "bash", input: { command: "ls" } }) as { block?: boolean };
  assert.equal(bash.block, true);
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
    ui: { notify: () => {}, select: async () => "Refuse it" },
    model: undefined,
  };
  const planHandler = (commands.get("contract:plan") as { handler: (args: string, ctx: unknown) => Promise<void> }).handler;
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
    ui: { notify: () => {}, select: async () => "Refuse it", setStatus: () => {} },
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

test("/contract:check with no active contract gates the tree instead of dead-ending", async () => {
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
    ui: { notify: (text: string) => notes.push(text), select: async () => "Refuse it", setStatus: () => {} },
    model: undefined,
  };
  const handler = (commands.get("contract:check") as { handler: (args: string, ctx: unknown) => Promise<void> }).handler;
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
    ui: { notify: () => {}, select: async () => "Refuse it", setStatus: (_k: string, v: string) => statuses.push(v) },
    model: undefined,
    getContextUsage: () => undefined,
  };
  for (const handler of handlers.get("session_start") ?? []) {
    await (handler as (e: unknown, c: unknown) => Promise<void>)({}, ctx);
  }
  assert.ok(statuses.some((s) => s === "contract · cancel-order · paused · next: /contract:build <direction>"), statuses.join("\n"));
});

test("ct_explore runs a read-only SDK session and returns its answer", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-explore-test-"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const x = 1;\n");
  const here = path.dirname(fileURLToPath(import.meta.url));
  process.env.CONTRACT_SDK_MODULE = path.join(here, "fake-sdk.mjs");
  try {
    const result = await runExplore({ cwd: dir, question: "where is x defined?", maxSteps: 10, roots: [dir], timeoutSec: 30 });
    assert.match(result.answer, /It works\./);
    const sessionOptions = (globalThis as { __contractSessionOptions?: { tools?: string[] } }).__contractSessionOptions;
    assert.deepEqual(sessionOptions?.tools, ["read", "grep", "find", "ls"]);
    const loaderOptions = (globalThis as { __contractLoaderOptions?: { systemPrompt?: string } }).__contractLoaderOptions;
    assert.match(loaderOptions?.systemPrompt ?? "", /EXPLORER/);
  } finally {
    delete process.env.CONTRACT_SDK_MODULE;
  }
});
