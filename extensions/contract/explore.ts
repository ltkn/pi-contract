/**
 * ct_explore: answer a broad question about the code from a fresh context,
 * so the asking session stays lean. A read-only in-process SDK session in
 * the real project — no scratch copy, no shell, nothing to guard beyond
 * keeping its reads inside the contract's repositories. Bounded by a tool
 * budget; at the budget it is steered once to answer from what it has.
 */
import fs from "node:fs";
import path from "node:path";
import { landingPath } from "./git.ts";
import { EXPLORER_SYSTEM, exploreBrief } from "./prompts.ts";
import { tempRoots } from "./sandbox.ts";
import { createFreshLoader, loadSdk } from "./try.ts";

export interface ExploreResult {
  answer: string;
  stoppedBy?: "steps" | "time" | "aborted";
  ms: number;
  provider?: string;
  model?: string;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
  costs: { input: number; output: number; cacheRead: number; cacheWrite: number };
  cost: number;
}

const READ_TOOLS = new Set(["read", "grep", "find", "ls"]);

function realOrSelf(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/** Keep an explore session's reads inside the given roots (plus the temp dir). */
export function exploreGuardFactory(roots: readonly string[]) {
  const home = roots[0] ?? "";
  const allowedRoots = [...roots, ...tempRoots()].map(realOrSelf);
  return (pi: {
    on(event: "tool_call", handler: (e: any, ctx: any) => any): void;
  }) => {
    pi.on("tool_call", (e: any) => {
      if (!READ_TOOLS.has(String(e.toolName ?? ""))) return { block: true, reason: "ct_explore is read-only." };
      const target = String((e.input as Record<string, unknown> | undefined)?.path ?? "");
      if (!target) return undefined;
      const absolute = landingPath(home, target);
      const inside = allowedRoots.some((root) => absolute === root || absolute.startsWith(`${root}${path.sep}`));
      if (!inside) {
        return { block: true, reason: `Refused in ct_explore: ${target} is outside this project's repositories.` };
      }
      return undefined;
    });
  };
}

interface ExploreSession {
  prompt(text: string): Promise<void>;
  subscribe(listener: (event: any) => void): () => void;
  steer(text: string): Promise<void> | void;
  abort(): Promise<void> | void;
  dispose?: () => void;
}

export async function runExplore(options: {
  cwd: string;
  question: string;
  maxSteps: number;
  roots: readonly string[];
  timeoutSec?: number;
  signal?: AbortSignal;
  modelRef?: string;
  onActivity?: (text: string) => void;
}): Promise<ExploreResult> {
  const started = Date.now();
  const result: ExploreResult = {
    answer: "",
    ms: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    costs: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    cost: 0,
  };
  let session: ExploreSession | undefined;
  let stoppedBy: ExploreResult["stoppedBy"];
  let toolCalls = 0;
  let steered = false;
  try {
    const sdk = await loadSdk();
    const agentDir = sdk.getAgentDir();
    const runtime = await sdk.ModelRuntime.create({ agentDir });
    const slash = options.modelRef?.indexOf("/") ?? -1;
    const model =
      options.modelRef && slash > 0 ? runtime.getModel(options.modelRef.slice(0, slash), options.modelRef.slice(slash + 1)) : undefined;
    if (options.modelRef && !model) throw new Error(`unknown model ${options.modelRef}`);

    const loader = createFreshLoader(sdk, {
      cwd: options.cwd,
      agentDir,
      systemPrompt: EXPLORER_SYSTEM,
      guardName: "contract-explore-guard",
      guardFactory: exploreGuardFactory(options.roots),
    });
    const created = await sdk.createAgentSession({
      cwd: options.cwd,
      agentDir,
      modelRuntime: runtime,
      ...(model ? { model } : {}),
      tools: ["read", "grep", "find", "ls"],
      resourceLoader: loader,
      sessionManager: sdk.SessionManager.inMemory(),
    });
    session = created.session as ExploreSession;

    const stop = (by: NonNullable<ExploreResult["stoppedBy"]>) => {
      stoppedBy ??= by;
      void Promise.resolve(session?.abort()).catch(() => {});
    };
    const onAbort = () => stop("aborted");
    if (options.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }
    const timeoutSec = options.timeoutSec && options.timeoutSec > 0 ? options.timeoutSec : 300;
    const timer = setTimeout(() => stop("time"), timeoutSec * 1_000);

    const texts: string[] = [];
    const unsubscribe = session.subscribe((ev: any) => {
      if (ev.type === "tool_execution_start") {
        // Text before a tool call is narration ("let me check…"), not the
        // answer: only what follows the last tool call goes back.
        texts.length = 0;
        toolCalls++;
        options.onActivity?.(`${toolCalls}/${options.maxSteps} tool calls`);
        if (toolCalls >= options.maxSteps && !steered) {
          steered = true;
          void Promise.resolve(
            session?.steer("Budget spent: answer now, in the Answer / Files / Uncertainties form, from what you have."),
          ).catch(() => {});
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
        for (const part of ev.message.content ?? []) {
          if (part.type === "text" && typeof part.text === "string" && part.text.trim()) texts.push(part.text);
        }
      }
    });
    try {
      await session.prompt(exploreBrief(options.question, options.maxSteps));
    } finally {
      unsubscribe();
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    }
    result.answer = texts.join("\n").trim();
    if (stoppedBy) result.stoppedBy = stoppedBy;
  } catch (e) {
    result.answer = result.answer || `ct_explore failed: ${e instanceof Error ? e.message : String(e)}`;
    if (stoppedBy) result.stoppedBy = stoppedBy;
  } finally {
    try {
      session?.dispose?.();
    } catch {
      /* already gone */
    }
  }
  result.ms = Date.now() - started;
  return result;
}
