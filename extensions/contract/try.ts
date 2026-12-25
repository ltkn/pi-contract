/**
 * ct_try: settle a question by running code, in a scratch copy, from a fresh
 * in-process SDK session. The session's own guard extension refuses what
 * `commandRisk` names (a remote write, the user's logins, an install, a
 * credential file, sudo, hidden characters) and prepends the env scrub
 * plus private-cache exports to every shell. There is no OS sandbox by
 * design (see execenv.ts): the scratch copy, deleted afterwards, is the
 * containment, and only the answer comes back. A refused command is
 * reported, not put to the human with a dialog.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MAX_COPY_BYTES, copyWorktree, initSnapshotRepo, landingPath, listedFiles, realPathOrSelf, repoProblem, runShell, throwIfAborted, worktreeBytes } from "./git.ts";
import { DEFAULT_BASH_TIMEOUT_SEC, defaultBashTimeout } from "./dialog.ts";
import { cacheEnvFor, hygienePrefixWithCacheEnv } from "./execenv.ts";
import { trierSystem, tryBrief } from "./prompts.ts";
import { MAX_OUTPUT_LIMIT_RETRIES, MAX_TEXT_TOOL_CALL_RETRIES, cutOffFeedback, cutOffWhere, findTextToolCall, textToolCallFeedback } from "./recovery.ts";
import { commandRisk, globNamesCredential, namesCredentialFile } from "./risk.ts";

export interface TryResult {
  answer: string;
  commandsRun: string[];
  filesChanged: string[];
  stoppedBy?: "steps" | "time" | "aborted";
  ms: number;
  provider?: string;
  model?: string;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
  costs: { input: number; output: number; cacheRead: number; cacheWrite: number };
  cost: number;
}

/** Default per-bash-call timeout for trier shells that set none (dialog.ts policy): a hung step dies inside the run (partial answers salvage) instead of hanging the asking turn until Esc. */
export { DEFAULT_BASH_TIMEOUT_SEC };

interface TrySdkSession {
  prompt(text: string): Promise<void>;
  subscribe(listener: (event: any) => void): () => void;
  steer(text: string): Promise<void> | void;
  abort(): Promise<void> | void;
  dispose?: () => void;
}

export interface FreshLoader {
  reload(): Promise<void>;
  getExtensions(): { extensions: unknown[]; errors?: unknown[] };
  getSystemPrompt(): string | undefined;
}

export interface TrySdk {
  createAgentSession(options: Record<string, unknown>): Promise<{ session: TrySdkSession }>;
  DefaultResourceLoader: new (options: Record<string, unknown>) => FreshLoader;
  SessionManager: { create(cwd: string, dir: string): unknown; inMemory(): unknown };
  SettingsManager: { create(cwd: string, agentDir: string, options?: { projectTrusted?: boolean }): unknown };
  ModelRuntime: {
    create(options?: { agentDir?: string }): Promise<{
      getModel(p: string, id: string): unknown;
      registerProvider?: (id: string, config: unknown) => void;
      registerNativeProvider?: (provider: unknown) => void;
      /** Pi 1.11: stop catalog refreshes and auth resolution; resolves when in-flight credential writes finish. */
      dispose?: () => Promise<void>;
    }>;
  };
  getAgentDir(): string;
}

/** One provider registration carried from the asking session into a fresh runtime (config form or native Provider form). */
export interface ProviderRegistration {
  id: string;
  config?: unknown;
  provider?: unknown;
}

/**
 * The asking session's provider registrations, read through the public
 * registry getters. Extension-registered providers (custom gateways, local
 * providers) exist only on the asking session's runtime instance — a fresh
 * ModelRuntime without them resolves no model at all, which made ct_try /
 * ct_explore fail outright for exactly those users.
 */
export function providerRegistrationsOf(ctx: unknown): ProviderRegistration[] {
  try {
    const registry = (ctx as { modelRegistry?: {
      getRegisteredProviderIds?: () => readonly string[];
      getRegisteredProviderConfig?: (id: string) => unknown;
      getRegisteredNativeProvider?: (id: string) => unknown;
    } }).modelRegistry;
    if (!registry?.getRegisteredProviderIds) return [];
    return registry.getRegisteredProviderIds().map((id) => ({
      id,
      config: registry.getRegisteredProviderConfig?.(id),
      provider: registry.getRegisteredNativeProvider?.(id),
    }));
  } catch {
    return [];
  }
}

export async function loadSdk(): Promise<TrySdk> {
  return (await import("@earendil-works/pi-coding-agent")) as unknown as TrySdk;
}

/**
 * One deadline for a fresh session: fires once, on timeout (only when a
 * caller sets one — fresh runs are step-budgeted, not time-capped) or
 * caller abort, whichever comes first. `expired` lets the caller race a
 * prompt that may never settle against the deadline and salvage what was
 * said before it; with no timeout it races the abort signal alone.
 */
export function sessionDeadline(
  signal: AbortSignal | undefined,
  timeoutSec: number | undefined,
  onExpire: (by: "time" | "aborted") => void,
): { expired: Promise<void>; cancel: () => void } {
  let settled = false;
  let resolve!: () => void;
  const expired = new Promise<void>((res) => {
    resolve = res;
  });
  const fire = (by: "time" | "aborted"): void => {
    if (settled) return;
    settled = true;
    onExpire(by);
    resolve();
  };
  const timer = timeoutSec && timeoutSec > 0 ? setTimeout(() => fire("time"), timeoutSec * 1_000) : undefined;
  const onAbort = (): void => fire("aborted");
  if (signal) {
    if (signal.aborted) fire("aborted");
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  return {
    expired,
    cancel: () => {
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

export interface FreshLoaderOptions {
  cwd: string;
  agentDir: string;
  systemPrompt: string;
  guardName: string;
  guardFactory: (pi: { on(event: "tool_call", handler: (e: any, ctx: any) => any): void }) => void;
}

/**
 * The resource loader for every fresh Contract session (ct_try, ct_explore).
 * `noExtensions: true` is the point: without it, every enabled user and
 * project extension loads into the sub-session too — hooks, prompt sections
 * and tools from extensions the human never asked for here, and, in a
 * scratch copy, a cloned repo's tracked `.pi/extensions/*` executing
 * in-process unchecked. A fresh session loads its one guard and nothing else.
 *
 * Two load-bearing details, both verified against Pi's own SDK source:
 * `createAgentSession` reloads only a loader it created itself, so a loader
 * passed in must be reloaded here or nothing in it ever loads (no guard, no
 * system prompt) — this function reloads and then proves the guard and the
 * prompt actually landed, failing closed otherwise. And the settings are
 * created with `projectTrusted: false`: a scratch copy's `.pi/settings.json`
 * must never configure how the host spawns shells (`shellPath`) or installs
 * packages. The same settings instance goes to the loader and the session.
 */
export async function createFreshLoader(
  sdk: TrySdk,
  options: FreshLoaderOptions,
): Promise<{ loader: FreshLoader; settingsManager: unknown }> {
  const settingsManager = sdk.SettingsManager.create(options.cwd, options.agentDir, { projectTrusted: false });
  const loader = new sdk.DefaultResourceLoader({
    cwd: options.cwd,
    agentDir: options.agentDir,
    settingsManager,
    extensionFactories: [{ name: options.guardName, factory: options.guardFactory }],
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    disabledBuiltinExtensions: ["mcp"],
    systemPrompt: options.systemPrompt,
  });
  await loader.reload();
  const loaded = loader.getExtensions();
  if ((loaded.errors?.length ?? 0) > 0) {
    throw new Error(`fresh Contract session: guard extension failed to load (${String(loaded.errors?.length)} error(s))`);
  }
  if (loaded.extensions.length !== 1) {
    throw new Error(`fresh Contract session: expected exactly the guard extension, found ${loaded.extensions.length}`);
  }
  if (loader.getSystemPrompt() !== options.systemPrompt) {
    throw new Error("fresh Contract session: custom system prompt did not load");
  }
  return { loader, settingsManager };
}

/**
 * Create a guarded fresh SDK session (ct_try/ct_explore share this one path).
 * The asking session's provider registrations are replayed into the fresh
 * runtime first — without them an extension-registered provider's model
 * cannot resolve here at all. A model that still cannot resolve falls back
 * to the session default and is reported (`unresolvedModel`), never thrown
 * into the answer text.
 */
export async function createFreshSession(
  sdk: TrySdk,
  options: {
    cwd: string;
    systemPrompt: string;
    guardName: string;
    guardFactory: FreshLoaderOptions["guardFactory"];
    tools: string[];
    modelRef?: string;
    thinkingLevel?: string;
    registrations?: readonly ProviderRegistration[];
  },
): Promise<{ session: TrySdkSession; unresolvedModel?: string; disposeRuntime?: () => Promise<void> }> {
  const agentDir = sdk.getAgentDir();
  const runtime = await sdk.ModelRuntime.create({ agentDir });
  // Every fresh session owns its runtime: Pi 1.11's dispose() retires it —
  // catalog refreshes and auth resolution stop, and credential writes in
  // progress (an OAuth refresh) finish before the run returns. A failed
  // creation retires it here; a created session's caller retires it after
  // the session itself.
  const disposeRuntime = async (): Promise<void> => {
    try {
      await runtime.dispose?.();
    } catch {
      /* already retired */
    }
  };
  try {
    for (const reg of options.registrations ?? []) {
      try {
        if (reg.provider && typeof runtime.registerNativeProvider === "function") runtime.registerNativeProvider(reg.provider);
        else if (reg.config && typeof runtime.registerProvider === "function") runtime.registerProvider(reg.id, reg.config);
      } catch {
        /* a registration that will not replay: resolution below decides */
      }
    }
    const slash = options.modelRef?.indexOf("/") ?? -1;
    const model =
      options.modelRef && slash > 0 ? runtime.getModel(options.modelRef.slice(0, slash), options.modelRef.slice(slash + 1)) : undefined;
    // Unresolved falls back to the session-default model (no `model` option
    // below) and is surfaced to the caller as a note, never thrown.
    const unresolvedModel = options.modelRef && slash > 0 && !model ? options.modelRef : undefined;
    const { loader, settingsManager } = await createFreshLoader(sdk, {
      cwd: options.cwd,
      agentDir,
      systemPrompt: options.systemPrompt,
      guardName: options.guardName,
      guardFactory: options.guardFactory,
    });
    const created = await sdk.createAgentSession({
      cwd: options.cwd,
      agentDir,
      modelRuntime: runtime,
      ...(model ? { model } : {}),
      ...(options.thinkingLevel ? { thinkingLevel: options.thinkingLevel } : {}),
      settingsManager,
      tools: options.tools,
      resourceLoader: loader,
      sessionManager: sdk.SessionManager.inMemory(),
    });
    return { session: created.session, disposeRuntime, ...(unresolvedModel ? { unresolvedModel } : {}) };
  } catch (err) {
    await disposeRuntime();
    throw err;
  }
}

export interface FreshRunResult {
  answer: string;
  stoppedBy?: "steps" | "time" | "aborted";
  /** The asking session's model could not resolve in the fresh runtime; the default model ran instead. */
  unresolvedModel?: string;
  ms: number;
  provider?: string;
  model?: string;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
  costs: { input: number; output: number; cacheRead: number; cacheWrite: number };
  cost: number;
  commandsRun: string[];
}

/**
 * The one fresh-session runner behind ct_try and ct_explore: deadline,
 * step budget with one steering nudge, post-tool-only answer salvage, and
 * usage capture. Both tools differ only in prompt, tools, and guard — the
 * lifecycle (and its accounting) lives here once so the two cannot drift.
 */
export async function runFreshSession(options: {
  sdk?: TrySdk;
  cwd: string;
  systemPrompt: string;
  guardName: string;
  guardFactory: FreshLoaderOptions["guardFactory"];
  tools: string[];
  modelRef?: string;
  thinkingLevel?: string;
  registrations?: readonly ProviderRegistration[];
  promptText: string;
  label: string;
  steerText: string;
  maxSteps: number;
  timeoutSec?: number;
  signal?: AbortSignal;
  onActivity?: (text: string) => void;
}): Promise<FreshRunResult> {
  const started = Date.now();
  const result: FreshRunResult = {
    answer: "",
    ms: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    costs: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    cost: 0,
    commandsRun: [],
  };
  let session: TrySdkSession | undefined;
  let disposeRuntime: (() => Promise<void>) | undefined;
  let stoppedBy: FreshRunResult["stoppedBy"];
  let toolCalls = 0;
  let steered = false;
  const texts: string[] = [];
  // Last answer-shaped assistant text (a message with no tool calls), kept
  // across tool boundaries: a stop that lands right after a tool starts
  // clears `texts` but must not discard an answer already given.
  let lastAnswer = "";
  // A discarded completion kept as the answer of last resort if retries run
  // out or stop: a truncated answer is more useful than none.
  let discarded = "";
  let cutOutputTokens: number | undefined;
  let recovery:
    | { kind: "length"; where: "reasoning" | "answer" }
    | { kind: "text-call"; found: { name?: string } }
    | undefined;
  let outputRetries = 0;
  let textCallRetries = 0;
  const stop = (by: NonNullable<FreshRunResult["stoppedBy"]>): void => {
    stoppedBy ??= by;
    void Promise.resolve(session?.abort()).catch(() => {});
  };
  // No time cap unless a caller sets one (the step budget bounds the run;
  // Esc still stops it): the deadline races the prompt so an unsettled
  // session after abort cannot hang the asking turn, and partial answers
  // are salvaged either way.
  const timeoutSec = options.timeoutSec && options.timeoutSec > 0 ? options.timeoutSec : undefined;
  const deadline = sessionDeadline(options.signal, timeoutSec, stop);
  try {
    const sdk = options.sdk ?? (await loadSdk());
    const created = await createFreshSession(sdk, {
      cwd: options.cwd,
      systemPrompt: options.systemPrompt,
      guardName: options.guardName,
      guardFactory: options.guardFactory,
      tools: options.tools,
      modelRef: options.modelRef,
      thinkingLevel: options.thinkingLevel,
      registrations: options.registrations,
    });
    session = created.session;
    disposeRuntime = created.disposeRuntime;
    if (created.unresolvedModel) result.unresolvedModel = created.unresolvedModel;
    if (stoppedBy) void Promise.resolve(session.abort()).catch(() => {});
    const unsubscribe = session.subscribe((ev: any) => {
      if (ev.type === "tool_execution_start") {
        // Text before a tool call is narration ("let me check…"), not the
        // answer: only what follows the last tool call goes back.
        texts.length = 0;
        toolCalls++;
        options.onActivity?.(`${toolCalls}/${options.maxSteps} tool calls`);
        if (toolCalls >= options.maxSteps && !steered) {
          steered = true;
          void Promise.resolve(session?.steer(options.steerText)).catch(() => {});
        } else if (toolCalls >= options.maxSteps + 5) {
          stop("steps");
        }
      }
      if (ev.type === "message_end" && ev.message?.role === "assistant") {
        const u = ev.message.usage ?? {};
        result.tokens.input += Number(u.input ?? 0);
        result.tokens.output += Number(u.output ?? 0);
        result.tokens.cacheRead += Number(u.cacheRead ?? 0);
        result.tokens.cacheWrite += Number(u.cacheWrite ?? 0);
        result.cost += Number(u.cost?.total ?? (typeof u.cost === "number" ? u.cost : 0));
        result.costs.input += Number(u.cost?.input ?? 0);
        result.costs.output += Number(u.cost?.output ?? 0);
        result.costs.cacheRead += Number(u.cost?.cacheRead ?? 0);
        result.costs.cacheWrite += Number(u.cost?.cacheWrite ?? 0);
        if (typeof ev.message.provider === "string") result.provider = ev.message.provider;
        if (typeof ev.message.model === "string") result.model = ev.message.model;
        const parts: any[] = Array.isArray(ev.message.content) ? ev.message.content : [];
        const msgTexts = parts
          .filter((p: any) => p.type === "text" && typeof p.text === "string" && p.text.trim())
          .map((p: any) => p.text as string);
        const hasToolCall = parts.some((p: any) => p.type === "toolCall");
        const stopReason = typeof ev.message.stopReason === "string" ? ev.message.stopReason : undefined;
        // Pi can auto-compact and retry a length stop inside the same prompt
        // (recoverableLength: output below the model's max), producing another
        // assistant message before prompt() resolves. Each message decides
        // recovery on its own, so a stale flag from the discarded one cannot
        // hide the accepted answer or force an extra retry prompt.
        recovery = undefined;
        if (!hasToolCall && stopReason === "length") {
          // A completion cut at the output limit is discarded and retried with
          // feedback aimed at where it stopped, instead of accepted as a
          // fragment; its text stays as the last-resort answer.
          recovery = { kind: "length", where: cutOffWhere(parts) === "answer" ? "answer" : "reasoning" };
          const outputTokens = Number(u.output ?? 0);
          cutOutputTokens = Number.isFinite(outputTokens) && outputTokens > 0 ? outputTokens : undefined;
          discarded = msgTexts.join("\n").trim();
          texts.length = 0;
          lastAnswer = "";
        } else if (!hasToolCall && stopReason !== "error" && stopReason !== "aborted") {
          // A final reply whose tool call was written as text means no tool
          // ran; discard it and ask again with the schema reminder.
          const visible = msgTexts.join("\n").trim();
          const textCall = visible ? findTextToolCall(parts, options.tools) : undefined;
          if (textCall) {
            recovery = { kind: "text-call", found: textCall };
            discarded = visible;
            texts.length = 0;
            lastAnswer = "";
          } else if (msgTexts.length > 0) {
            lastAnswer = msgTexts.join("\n").trim();
          }
        } else if (!hasToolCall && msgTexts.length > 0) {
          lastAnswer = msgTexts.join("\n").trim();
        }
        if (!recovery) {
          for (const part of parts) {
            if (part.type === "text" && typeof part.text === "string" && part.text.trim()) texts.push(part.text);
            if (part.type === "toolCall" && part.name === "bash") {
              const cmd = String(part.arguments?.command ?? "").replace(/\s+/g, " ").trim();
              if (cmd) result.commandsRun.push(cmd.slice(0, 160));
            }
          }
        }
      }
    });
    try {
      let nextPrompt = options.promptText;
      for (;;) {
        recovery = undefined;
        cutOutputTokens = undefined;
        await Promise.race([session.prompt(nextPrompt), deadline.expired]);
        if (stoppedBy || !recovery) break;
        const pending = recovery as { kind: "length"; where: "reasoning" | "answer" } | { kind: "text-call"; found: { name?: string } };
        if (pending.kind === "length") {
          if (outputRetries >= MAX_OUTPUT_LIMIT_RETRIES) break;
          outputRetries++;
          nextPrompt = cutOffFeedback(pending.where, cutOutputTokens);
          continue;
        }
        if (textCallRetries >= MAX_TEXT_TOOL_CALL_RETRIES) break;
        textCallRetries++;
        nextPrompt = textToolCallFeedback(pending.found);
      }
    } finally {
      unsubscribe();
    }
    result.answer = texts.join("\n").trim() || lastAnswer || discarded;
    if (result.unresolvedModel) result.answer = `(model ${result.unresolvedModel} unavailable in the fresh session — ran on the default model)\n\n${result.answer}`;
    if (stoppedBy) result.stoppedBy = stoppedBy;
  } catch (e) {
    // Salvage whatever the sub-session managed to say before the failure/stop.
    result.answer = result.answer || texts.join("\n").trim() || lastAnswer || discarded || `${options.label} failed: ${e instanceof Error ? e.message : String(e)}`;
    if (result.unresolvedModel) result.answer = `(model ${result.unresolvedModel} unavailable in the fresh session — ran on the default model)\n\n${result.answer}`;
    if (stoppedBy) result.stoppedBy = stoppedBy;
  } finally {
    deadline.cancel();
    try {
      session?.dispose?.();
    } catch {
      /* already gone */
    }
    // Retire the fresh runtime after its session: its refreshes and auth
    // resolution stop, and a credential write in progress finishes before
    // the tool returns instead of outliving the run.
    await disposeRuntime?.();
  }
  result.ms = Date.now() - started;
  return result;
}

/**
 * The guard loaded into every ct_try session: refuse risky shells and
 * confine every tool the trier has — reads included — to the scratch roots
 * plus this run's own temp folder. Anything else is default-denied.
 */
export function tryGuardFactory(
  scratch: string | readonly string[],
  options: { tmpRoot?: string; cacheEnv?: Record<string, string>; maxSteps?: number } = {},
) {
  const roots = ((Array.isArray(scratch) ? scratch : [scratch]) as readonly string[]).map(realPathOrSelf);
  const home = roots[0] ?? realPathOrSelf(scratch as string);
  const allowed = [...roots, path.dirname(home)];
  const insideAllowed = (absolute: string): boolean => allowed.some((root) => absolute === root || absolute.startsWith(`${root}${path.sep}`));
  return (pi: {
    on(event: "tool_call", handler: (e: any, ctx: any) => any): void;
  }) => {
    // Budget enforced here, not only by steering/abort: past maxSteps every
    // further tool call is refused with "answer now", forcing a final text
    // turn instead of aborting mid-tool and salvaging an empty answer.
    let toolCalls = 0;
    pi.on("tool_call", (e: any) => {
      if (options.maxSteps && options.maxSteps > 0) {
        toolCalls++;
        if (toolCalls > options.maxSteps) {
          return { block: true, reason: `Budget spent (${options.maxSteps} tool calls). Answer now, in the required form, from what you have.` };
        }
      }
      const tool = String(e.toolName ?? "");
      const input = (e.input ?? {}) as Record<string, unknown>;
      if (tool === "bash") {
        defaultBashTimeout(input);
        const command = String(input.command ?? "");
        const risk = commandRisk(command, { cwd: home, writableRoots: roots });
        // Every judged class is refused outright in ct_try — there is
        // no dialog in a fresh sub-session, so sudo, installs, remote
        // writes and credential touches never run unattended; the
        // trier says what it would run instead.
        if (risk) {
          return {
            block: true,
            reason: `Refused in ct_try: ${risk.reason}. Do not route around it: say in your answer what you would run and why.`,
          };
        }
        // No real build caches for ct_try (a trier writing them could
        // poison later builds): tool cache homes are redirected to a
        // private cache under the run's temp root.
        // `export K=V …;` statement prefix, not a bare assignment prefix:
        // assignments bind only to the first simple command (`cd x && cargo`
        // would lose them) and are a syntax error before compound commands
        // (`for…`, `(…)`, leading comments). Exports apply to the whole call.
        // The env scrub runs first, so script-file code (`node x.mjs`
        // reading process.env) also sees only the allowlisted host env.
        input.command = `${hygienePrefixWithCacheEnv(options.cacheEnv ?? {})}${command}`;
        return undefined;
      }
      if (tool === "write" || tool === "edit") {
        const target = String(input.path ?? "");
        if (namesCredentialFile(home, target)) {
          return { block: true, reason: `Refused in ct_try: ${target} names a credential file. Answer without it.` };
        }
        if (!insideAllowed(landingPath(home, target))) {
          return { block: true, reason: `Refused in ct_try: ${target} is outside the scratch copy. Work in the copy instead.` };
        }
        return undefined;
      }
      if (tool === "read" || tool === "grep" || tool === "find" || tool === "ls") {
        const target = String(input.path ?? ".");
        if (namesCredentialFile(home, target) || (tool === "grep" && globNamesCredential(input.glob))) {
          return { block: true, reason: `Refused in ct_try: ${target} names a credential file. Answer without it — say the configuration lives there, not its values.` };
        }
        if (!insideAllowed(landingPath(home, target))) {
          return { block: true, reason: `Refused in ct_try: ${target} is outside the scratch copy.` };
        }
        return undefined;
      }
      return { block: true, reason: `Refused in ct_try: ${tool} is not available there.` };
    });
  };
}

export interface RunTryOptions {
  cwd: string;
  question: string;
  maxSteps: number;
  timeoutSec?: number;
  signal?: AbortSignal;
  modelRef?: string;
  thinkingLevel?: string;
  registrations?: readonly ProviderRegistration[];
  siblings?: { rel: string; root: string }[];
  maxCopyBytes?: number;
  onActivity?: (text: string) => void;
  /** Injectable SDK for tests; production always loads Pi's own. */
  sdk?: TrySdk;
}

/**
 * Private build-tool caches for a scratch run, redirected by env: the real
 * caches stay untouched (a trier must not poison later builds), and every
 * mainstream tool has a somewhere writable to lock/download — Maven via
 * MAVEN_OPTS' local-repo property (its settings.xml mirrors still apply),
 * NuGet/Bundler/Gem via their package-dir env vars.
 */
/** The private-cache env list (one construction in execenv.ts, shared with the attended shells). */
export const tryCacheEnv = cacheEnvFor;

// At most two scratch copies at once: parallel ct_try calls are invited by
// the tool description, and each copy is synchronous work up to gigabytes.
let activeTryRuns = 0;
const tryWaiters: { wake: () => void }[] = [];

function acquireTrySlot(signal?: AbortSignal, onQueued?: () => void): Promise<() => void> {
  const release = (): void => {
    activeTryRuns--;
    const next = tryWaiters.shift();
    if (next) {
      activeTryRuns++;
      next.wake();
    }
  };
  if (activeTryRuns < 2) {
    activeTryRuns++;
    return Promise.resolve(release);
  }
  onQueued?.();
  return new Promise<() => void>((resolve, reject) => {
    const onAbort = (): void => {
      const at = tryWaiters.findIndex((w) => w.wake === wake);
      if (at >= 0) tryWaiters.splice(at, 1);
      const err = new Error("aborted");
      err.name = "AbortError";
      reject(err);
    };
    const wake = (): void => {
      signal?.removeEventListener("abort", onAbort);
      resolve(release);
    };
    tryWaiters.push({ wake });
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function runTry(options: RunTryOptions): Promise<TryResult> {
  let release: (() => void) | undefined;
  try {
    release = await acquireTrySlot(options.signal, () =>
      options.onActivity?.("waiting for a free scratch slot — 2 scratch copies already running…"),
    );
  } catch {
    return {
      answer: "",
      commandsRun: [],
      filesChanged: [],
      stoppedBy: "aborted",
      ms: 0,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      costs: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      cost: 0,
    };
  }
  try {
    return await runTryInner(options);
  } finally {
    release();
  }
}

async function runTryInner(options: RunTryOptions): Promise<TryResult> {
  const started = Date.now();
  const result: TryResult = {
    answer: "",
    commandsRun: [],
    filesChanged: [],
    ms: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    costs: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    cost: 0,
  };
  // No OS sandbox by design (execenv.ts): the trier's shell is
  // risk-judged, env-scrubbed and cache-redirected, and runs in the
  // disposable scratch copy below. Script files it writes run with
  // the same scrubbed env; deliberate writes by that code outside the
  // copy are the documented residual, not a kernel-prevented case.
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "contract-try-"));
  // Mirror the real layout (project and siblings keep their basenames
  // under one parent) so relative cross-repo references — `../core` path
  // deps, `replace` directives, includeBuild — resolve as they do at home.
  const usedNames = new Set<string>([path.basename(options.cwd) || "proj"]);
  const destName = (root: string): string => {
    const base = path.basename(root) || "proj";
    let name = base;
    for (let n = 2; usedNames.has(name); n++) name = `${base}-${n}`;
    usedNames.add(name);
    return name;
  };
  const scratch = path.join(tmpRoot, path.basename(options.cwd) || "proj");
  const siblingScratches = (options.siblings ?? []).map((s) => ({
    rel: s.rel,
    root: s.root,
    dest: path.join(tmpRoot, destName(s.root)),
  }));
  const scratchRoots = [scratch, ...siblingScratches.map((s) => s.dest)];
  const remap = new Map<string, string>([
    [realPathOrSelf(options.cwd), scratch],
    ...siblingScratches.map((s) => [realPathOrSelf(s.root), s.dest] as const),
  ]);
  // Private build-tool caches under the temp root (env-redirected in the
  // guard): the real caches stay untouched, and cargo/go/gradle locks have
  // somewhere writable to live.
  const cacheRoot = path.join(tmpRoot, ".contract-cache");
  const cacheEnv: Record<string, string> = tryCacheEnv(cacheRoot);
  // Only path-valued entries are directories to create: MAVEN_OPTS carries
  // a `-D…` property string, and mkdir-ing it would plant a junk tree named
  // after the property in the real project root. Absolute-only is the guard
  // that keeps the next non-path entry harmless by construction.
  for (const dir of Object.values(cacheEnv)) {
    if (path.isAbsolute(dir)) fs.mkdirSync(dir, { recursive: true });
  }
  // The controller is the signal every long copy step checks, so an abort
  // is never decorative during the heaviest phase. (The session run's own
  // deadline — steps, optional time cap, Esc — lives in runFreshSession.)
  const ctl = new AbortController();
  const onAbort = (): void => ctl.abort();
  if (options.signal) {
    if (options.signal.aborted) ctl.abort();
    else options.signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    // A non-git folder or a missing/typo'd sibling copies empty through
    // listedFiles' swallowed git failure — refuse by name up front instead
    // of answering from an empty tree.
    for (const root of [options.cwd, ...siblingScratches.map((s) => s.root)]) {
      const problem = await repoProblem(root);
      if (problem) {
        result.answer = `ct_try refused: ${problem}. Run \`git init\` there (and commit or snapshot the work) or fix the workspace entry, then try again.`;
        result.ms = Date.now() - started;
        return result;
      }
    }
    const mainFiles = await listedFiles(options.cwd);
    const siblingFiles = await Promise.all(siblingScratches.map((s) => listedFiles(s.root)));
    const copyCap = options.maxCopyBytes ?? MAX_COPY_BYTES;
    const copyBytes =
      (await worktreeBytes(options.cwd, mainFiles, copyCap)) +
      (await Promise.all(siblingScratches.map((s, idx) => worktreeBytes(s.root, siblingFiles[idx], copyCap)))).reduce((a, b) => a + b, 0);
    if (copyBytes > copyCap) {
      result.answer = `ct_try refused: the workspace copy would be ${copyBytes} bytes (cap ${copyCap}). Narrow workspace or .gitignore the bulk, then try again.`;
      result.ms = Date.now() - started;
      return result;
    }
    throwIfAborted(ctl.signal);
    options.onActivity?.("copying workspace into scratch…");
    await copyWorktree(options.cwd, scratch, mainFiles, 0, { signal: ctl.signal, remap });
    for (let idx = 0; idx < siblingScratches.length; idx++) {
      throwIfAborted(ctl.signal);
      await copyWorktree(siblingScratches[idx].root, siblingScratches[idx].dest, siblingFiles[idx], 0, { signal: ctl.signal, remap });
    }
    let scratchGitNote = "";
    for (const dir of scratchRoots) {
      throwIfAborted(ctl.signal);
      try {
        await initSnapshotRepo(dir, ctl.signal);
      } catch (err) {
        if ((err as { name?: string })?.name === "AbortError") throw err;
        scratchGitNote = `Scratch git could not be initialised (${err instanceof Error ? err.message : String(err)}) — git-based experiments in this run measured a broken snapshot repo.`;
      }
    }

    options.onActivity?.("scratch ready — starting trier…");
    const sdk = options.sdk ?? (await loadSdk());
    const fresh = await runFreshSession({
      sdk,
      cwd: scratch,
      systemPrompt: trierSystem(),
      guardName: "contract-try-guard",
      guardFactory: tryGuardFactory(scratchRoots, { tmpRoot, cacheEnv, maxSteps: options.maxSteps }),
      tools: ["read", "grep", "find", "ls", "write", "edit", "bash"],
      modelRef: options.modelRef,
      thinkingLevel: options.thinkingLevel,
      registrations: options.registrations,
      promptText: tryBrief(options.question, options.maxSteps),
      label: "ct_try",
      steerText: "Budget spent: answer now, in the Commands / Result / Conclusion form, from what you have.",
      maxSteps: options.maxSteps,
      timeoutSec: options.timeoutSec,
      signal: options.signal,
      onActivity: options.onActivity,
    });
    result.answer = scratchGitNote ? `${fresh.answer}\n\n[${scratchGitNote}]` : fresh.answer;
    result.commandsRun = fresh.commandsRun;
    result.stoppedBy = fresh.stoppedBy;
    result.provider = fresh.provider;
    result.model = fresh.model;
    result.tokens = fresh.tokens;
    result.costs = fresh.costs;
    result.cost = fresh.cost;

    const statusOf = async (dir: string, rel: string): Promise<string[]> => {
      // The scratch .git/config is trier-writable: never let host git honour
      // its fsmonitor/hooks (a trier-planted core.fsmonitor would execute
      // host-side right here). Data-only invocation.
      const status = await runShell("git -c core.fsmonitor=false -c core.hooksPath=/dev/null status --porcelain", dir, { timeoutSec: 30 });
      return status.output
        .split("\n")
        .map((line) => line.slice(3).trim())
        .filter(Boolean)
        .map((f) => (rel === "." ? f : `${rel}/${f}`));
    };
    result.filesChanged = [
      ...(await statusOf(scratch, ".")),
      ...(await Promise.all(siblingScratches.map((s) => statusOf(s.dest, s.rel)))).flat(),
    ].slice(0, 40);
  } catch (e) {
    result.answer = result.answer || `ct_try failed: ${e instanceof Error ? e.message : String(e)}`;
    if ((e as { name?: string })?.name === "AbortError") result.stoppedBy ??= "aborted";
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
  result.ms = Date.now() - started;
  return result;
}
