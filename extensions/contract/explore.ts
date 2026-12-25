/**
 * ct_explore: answer a broad question about the code from a fresh context,
 * so the asking session stays lean. A read-only in-process SDK session in
 * the real project — no scratch copy, no shell, nothing to guard beyond
 * keeping its reads inside the contract's repositories. The session
 * lifecycle (step budget, steering, salvage, usage) is the shared
 * runFreshSession in try.ts; this module is prompt + guard + tools.
 */
import path from "node:path";
import { landingPath, realPathOrSelf } from "./git.ts";
import { EXPLORER_SYSTEM, exploreBrief } from "./prompts.ts";
import { globNamesCredential, namesCredentialFile } from "./risk.ts";
import { runFreshSession, type ProviderRegistration, type TrySdk } from "./try.ts";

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
export function exploreGuardFactory(roots: readonly string[], maxSteps?: number) {
  const home = roots[0] ?? "";
  const allowedRoots = [...roots].map(realPathOrSelf);
  return (pi: {
    on(event: "tool_call", handler: (e: any, ctx: any) => any): void;
  }) => {
    let toolCalls = 0;
    pi.on("tool_call", (e: any) => {
      if (maxSteps && maxSteps > 0) {
        toolCalls++;
        if (toolCalls > maxSteps) {
          return { block: true, reason: `Budget spent (${maxSteps} tool calls). Answer now, in the Answer / Files / Uncertainties form, from what you have.` };
        }
      }
      if (!READ_TOOLS.has(String(e.toolName ?? ""))) return { block: true, reason: "ct_explore is read-only." };
      const target = String((e.input as Record<string, unknown> | undefined)?.path ?? "");
      if (!target) return undefined;
      // The same credential rule the shell path enforces: a real-tree read
      // must not quote secret values into the asking session's transcript.
      // Judged on the resolved landing path too (symlink aliases).
      if (namesCredentialFile(home, target) || (String(e.toolName ?? "") === "grep" && globNamesCredential((e.input as Record<string, unknown> | undefined)?.glob))) {
        return { block: true, reason: `Refused in ct_explore: ${target} names a credential file. Answer without it — say the configuration lives there, not its values.` };
      }
      const absolute = landingPath(home, target);
      const inside = allowedRoots.some((root) => absolute === root || absolute.startsWith(`${root}${path.sep}`));
      if (!inside) {
        return { block: true, reason: `Refused in ct_explore: ${target} is outside this project's repositories.` };
      }
      return undefined;
    });
  };
}

export async function runExplore(options: {
  cwd: string;
  question: string;
  maxSteps: number;
  roots: readonly string[];
  timeoutSec?: number;
  signal?: AbortSignal;
  modelRef?: string;
  thinkingLevel?: string;
  registrations?: readonly ProviderRegistration[];
  onActivity?: (text: string) => void;
  /** Injectable SDK for tests; production always loads Pi's own. */
  sdk?: TrySdk;
}): Promise<ExploreResult> {
  const fresh = await runFreshSession({
    sdk: options.sdk,
    cwd: options.cwd,
    systemPrompt: EXPLORER_SYSTEM,
    guardName: "contract-explore-guard",
    guardFactory: exploreGuardFactory(options.roots, options.maxSteps),
    tools: ["read", "grep", "find", "ls"],
    modelRef: options.modelRef,
    thinkingLevel: options.thinkingLevel,
    registrations: options.registrations,
    promptText: exploreBrief(options.question, options.maxSteps),
    label: "ct_explore",
    steerText: "Budget spent: answer now, in the Answer / Files / Uncertainties form, from what you have.",
    maxSteps: options.maxSteps,
    timeoutSec: options.timeoutSec,
    signal: options.signal,
    onActivity: options.onActivity,
  });
  return {
    answer: fresh.answer,
    stoppedBy: fresh.stoppedBy,
    ms: fresh.ms,
    provider: fresh.provider,
    model: fresh.model,
    tokens: fresh.tokens,
    costs: fresh.costs,
    cost: fresh.cost,
  };
}
