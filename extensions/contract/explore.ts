/**
 * ct_explore: answer a broad question about the code from a fresh context,
 * so the asking session stays lean. A read-only in-process SDK session in
 * the real project — no scratch copy, no shell, nothing to guard beyond
 * keeping its reads inside the contract's repositories. Bounded by a tool
 * budget; at the budget it is steered once to answer from what it has.
 */
import path from "node:path";
import { landingPath, realPathOrSelf } from "./git.ts";
import { EXPLORER_SYSTEM, exploreBrief } from "./prompts.ts";
import { createFreshSession, loadSdk, sessionDeadline, type TrySdk } from "./try.ts";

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

/** Keep an explore session's reads inside the given roots — and nowhere else (shared temp holds other sessions' copies). */
export function exploreGuardFactory(roots: readonly string[]) {
  const home = roots[0] ?? "";
  const allowedRoots = [...roots].map(realPathOrSelf);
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
  /** Injectable SDK for tests; production always loads Pi's own. */
  sdk?: TrySdk;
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
  const texts: string[] = [];
  const stop = (by: NonNullable<ExploreResult["stoppedBy"]>): void => {
    stoppedBy ??= by;
    void Promise.resolve(session?.abort()).catch(() => {});
  };
  // No time cap: the step budget bounds the run, Esc still stops it.
  const timeoutSec = options.timeoutSec && options.timeoutSec > 0 ? options.timeoutSec : undefined;
  const deadline = sessionDeadline(options.signal, timeoutSec, stop);
  try {
    const sdk = options.sdk ?? (await loadSdk());
    const created = await createFreshSession(sdk, {
      cwd: options.cwd,
      systemPrompt: EXPLORER_SYSTEM,
      guardName: "contract-explore-guard",
      guardFactory: exploreGuardFactory(options.roots),
      tools: ["read", "grep", "find", "ls"],
      modelRef: options.modelRef,
    });
    session = created.session;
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
      // Race the prompt against the deadline, as in ct_try: an unsettled
      // prompt after abort must not hang the asking turn.
      await Promise.race([session.prompt(exploreBrief(options.question, options.maxSteps)), deadline.expired]);
    } finally {
      unsubscribe();
    }
    result.answer = texts.join("\n").trim();
    if (stoppedBy) result.stoppedBy = stoppedBy;
  } catch (e) {
    // Salvage whatever the explorer managed to say before the failure/stop.
    result.answer = result.answer || texts.join("\n").trim() || `ct_explore failed: ${e instanceof Error ? e.message : String(e)}`;
    if (stoppedBy) result.stoppedBy = stoppedBy;
  } finally {
    deadline.cancel();
    try {
      session?.dispose?.();
    } catch {
      /* already gone */
    }
  }
  result.ms = Date.now() - started;
  return result;
}
