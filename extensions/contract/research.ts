/**
 * ct_explore and ct_try, registered in every session: answer a question from
 * a fresh context and get back only the answer, so the asking session stays
 * lean. ct_explore reads the code (no shell); ct_try runs code in a scratch
 * copy. Both are bounded by a tool-step budget.
 */
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readConfig } from "./config.ts";
import { runExplore } from "./explore.ts";
import { readActive, readChange, resolveRepos } from "./state.ts";
import { providerRegistrationsOf, runTry } from "./try.ts";
import { hiddenContractToolError } from "./toolscope.ts";

/** Cap for a subagent answer injected back into the asking context; over-cap answers keep head, tail and a marker. */
export const SUBAGENT_ANSWER_CAP = 16_000;

export function limitSubagentAnswer(text: string, cap: number = SUBAGENT_ANSWER_CAP): string {
  if (text.length <= cap) return text;
  const marker = `\n…[truncated ${text.length - cap} chars]…\n`;
  const room = Math.max(0, cap - marker.length);
  const tail = Math.floor(room * 0.35);
  const head = room - tail;
  return `${text.slice(0, head)}${marker}${tail > 0 ? text.slice(-tail) : ""}`;
}

export function registerTry(pi: ExtensionAPI): void {
  /** Both sub-sessions spend the asking session's model budget; record either, or the usage view undercounts ct_try. */
  const recordUsage = (
    result: {
      provider?: string;
      model?: string;
      tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
      costs: { input: number; output: number; cacheRead: number; cacheWrite: number };
      cost: number;
    },
    note: string,
  ): void => {
    if (result.provider && result.model) {
      pi.appendUsage?.({
        kind: "contract",
        provider: result.provider,
        model: result.model,
        usage: {
          input: result.tokens.input,
          output: result.tokens.output,
          cacheRead: result.tokens.cacheRead,
          cacheWrite: result.tokens.cacheWrite,
          totalTokens: result.tokens.input + result.tokens.output + result.tokens.cacheRead + result.tokens.cacheWrite,
          cost: { ...result.costs, total: result.cost },
        },
        note,
      });
    }
  };
  pi.registerTool({
    name: "ct_explore",
    label: "Explore",
    description:
      "Answer a question about the code from a separate, read-only context and return only the answer (where things live, how a feature is built, conventions, what calls what). It sees only the question, not this conversation: make the question self-contained; several calls run in parallel.",
    parameters: Type.Object({
      question: Type.String({
        description:
          "what to find out, self-contained: what you already know (paths, names) and what the answer decides",
      }),
    }),
    executionMode: "parallel",
    directCallError: hiddenContractToolError,
    async execute(_id, params, signal, onUpdate, ctx) {
      const question = params.question.trim();
      if (question.length < 10) {
        return { content: [{ type: "text", text: "ct_explore needs a self-contained question: what to find out, and what the answer decides." }], details: {} };
      }
      const { config } = readConfig(ctx.cwd);
      const active = readActive(ctx.cwd);
      const declared = active ? (readChange(ctx.cwd, active.name)?.repos ?? []) : [];
      const roots = resolveRepos(ctx.cwd, [...new Set([...config.workspace, ...declared])]).map((r) => r.root);
      const modelRef = config.subagentModel || (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined);
      const result = await runExplore({
        cwd: ctx.cwd,
        question: question.slice(0, 8_000),
        maxSteps: config.exploreSteps,
        timeoutSec: config.subagentTimeoutSec > 0 ? config.subagentTimeoutSec : undefined,
        roots,
        signal,
        modelRef,
        thinkingLevel: config.subagentThinking,
        registrations: providerRegistrationsOf(ctx),
        onActivity: (text) => onUpdate?.({ content: [{ type: "text", text }], details: {} }),
      });
      recordUsage(result, "ct_explore");
      const suffix = result.stoppedBy ? `\n\n(Stopped by ${result.stoppedBy}.)` : "";
      return { content: [{ type: "text", text: `${limitSubagentAnswer(result.answer || "(no answer produced)")}${suffix}` }], details: {} };
    },
  });

  pi.registerTool({
    name: "ct_try",
    label: "Try",
    description:
      "Settle a question by running code in a scratch copy of the workspace and return only the answer (Commands / Result / Conclusion): library behaviour, a probe, a query, a draft check. It sees only the question, not this conversation; a remote write, your logins, an install, a credential file or sudo is refused there, not asked about. Several calls run in parallel.",
    parameters: Type.Object({
      question: Type.String({
        description:
          "what to settle, self-contained: what you already know (paths, names), what to run or find out, and the decision it informs",
      }),
    }),
    executionMode: "parallel",
    directCallError: hiddenContractToolError,
    async execute(_id, params, signal, onUpdate, ctx) {
      const question = params.question.trim();
      if (question.length < 10) {
        return { content: [{ type: "text", text: "ct_try needs a self-contained question: what to run or find out, and what it decides." }], details: {} };
      }
      const { config } = readConfig(ctx.cwd);
      const modelRef = config.subagentModel || (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined);
      const active = readActive(ctx.cwd);
      const declared = active ? (readChange(ctx.cwd, active.name)?.repos ?? []) : [];
      const siblings = resolveRepos(ctx.cwd, [...new Set([...config.workspace, ...declared])]).filter((r) => r.rel !== ".");
      const result = await runTry({
        cwd: ctx.cwd,
        question: question.slice(0, 8_000),
        maxSteps: config.trySteps,
        timeoutSec: config.subagentTimeoutSec > 0 ? config.subagentTimeoutSec : undefined,
        signal,
        modelRef,
        thinkingLevel: config.subagentThinking,
        registrations: providerRegistrationsOf(ctx),
        siblings,
        onActivity: (text) => onUpdate?.({ content: [{ type: "text", text }], details: {} }),
      });
      recordUsage(result, "ct_try");
      const suffix = [
        result.filesChanged.length ? `\n\n(Changed in the scratch copy, discarded: ${result.filesChanged.join(", ")})` : "",
        result.stoppedBy ? `\n\n(Stopped by ${result.stoppedBy}.)` : "",
      ].join("");
      return { content: [{ type: "text", text: `${limitSubagentAnswer(result.answer || "(no answer produced)")}${suffix}` }], details: {} };
    },
  });
}
