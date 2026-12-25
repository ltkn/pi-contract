/**
 * ct_explore and ct_try, registered in every session: answer a question from
 * a fresh context and get back only the answer, so the asking session stays
 * lean. ct_explore reads the code (no shell); ct_try runs code in a scratch
 * copy. Both are bounded by a tool-step budget; an over-cap answer is saved
 * under `.pi/contract/spill/` and returned as an excerpt with its path.
 */
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readConfig } from "./config.ts";
import { runExplore } from "./explore.ts";
import { readActive, readChange, resolveRepos, writeSpillFile } from "./state.ts";
import { providerRegistrationsOf, runTry } from "./try.ts";
import { hiddenContractToolError } from "./toolscope.ts";

/** Cap for a subagent answer injected back into the asking context; over-cap answers keep head, tail and a pointer to the saved full text. */
export const SUBAGENT_ANSWER_CAP = 16_000;

/** Cap for a subagent question; a longer question is cut with a visible marker so the subagent knows what it received. */
export const SUBAGENT_QUESTION_CAP = 8_000;

export function limitSubagentQuestion(question: string, cap: number = SUBAGENT_QUESTION_CAP): string {
  const trimmed = question.trim();
  if (trimmed.length <= cap) return trimmed;
  const omitted = trimmed.length - cap;
  return `${trimmed.slice(0, cap)}\n…[question truncated at ${cap} characters — ${omitted} chars omitted]…`;
}

export function limitSubagentAnswer(
  text: string,
  cap: number = SUBAGENT_ANSWER_CAP,
  spill?: { cwd: string; label: string },
): string {
  if (text.length <= cap) return text;
  const saved = spill ? writeSpillFile(spill.cwd, spill.label, text) : undefined;
  const markerFor = (omitted: number, path?: string): string =>
    path
      ? `\n…[${omitted} chars omitted — full answer saved to ${path}; read or grep that file for the rest]…\n`
      : `\n…[truncated ${omitted} chars]…\n`;
  let path = saved?.rel;
  let marker = markerFor(text.length - cap, path);
  if (marker.length > cap) {
    path = undefined;
    marker = markerFor(text.length - cap);
  }
  if (marker.length >= cap) return text.slice(0, cap);
  let room = cap - marker.length;
  let tail = Math.floor(room * 0.35);
  let head = room - tail;
  const omitted = text.length - head - tail;
  marker = markerFor(omitted, path);
  if (marker.length + head + tail > cap) {
    room = Math.max(0, cap - marker.length);
    tail = Math.floor(room * 0.35);
    head = room - tail;
  }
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
      "Answer a question about the code from a separate, read-only context and return only the answer (where things live, how a feature is built, conventions, what calls what). It has no shell or write tools — use ct_try to run code. It sees only the question, not this conversation: make the question self-contained; several calls run in parallel.",
    parameters: Type.Object({
      question: Type.String({
        description:
          "what to find out, self-contained: what you already know (paths, names) and what the answer decides (at most 8,000 characters; longer is truncated with a marker)",
      }),
    }),
    executionMode: "parallel",
    directCallError: hiddenContractToolError,
    async execute(_id, params, signal, onUpdate, ctx) {
      const question = limitSubagentQuestion(params.question);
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
      const answer = limitSubagentAnswer(result.answer || "(no answer produced)", SUBAGENT_ANSWER_CAP, { cwd: ctx.cwd, label: "ct_explore" });
      return { content: [{ type: "text", text: `${answer}${suffix}` }], details: {} };
    },
  });

  pi.registerTool({
    name: "ct_try",
    label: "Try",
    description:
      "Settle a question by running code in a scratch copy of the workspace and return only the answer (Commands / Result / Conclusion): library behaviour, a probe, a query, a draft check. It sees only the question, not this conversation; a remote write, the human's logins, an install, a credential file, sudo or inline code (put it in a script file) is refused there, not asked about. Up to two calls run at once; extra calls wait for a slot.",
    parameters: Type.Object({
      question: Type.String({
        description:
          "what to settle, self-contained: what you already know (paths, names), what to run or find out, and the decision it informs (at most 8,000 characters; longer is truncated with a marker)",
      }),
    }),
    executionMode: "parallel",
    directCallError: hiddenContractToolError,
    async execute(_id, params, signal, onUpdate, ctx) {
      const question = limitSubagentQuestion(params.question);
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
      const answer = limitSubagentAnswer(result.answer || "(no answer produced)", SUBAGENT_ANSWER_CAP, { cwd: ctx.cwd, label: "ct_try" });
      return { content: [{ type: "text", text: `${answer}${suffix}` }], details: {} };
    },
  });
}
