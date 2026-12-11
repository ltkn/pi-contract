/**
 * ct_try, registered in every session: settle a question by running code in
 * a scratch copy, and get back only the answer. The caller session keeps its
 * context; build output and experiments never land in it.
 */
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readConfig } from "./config.ts";
import { readActive, readChange, resolveRepos } from "./state.ts";
import { runTry } from "./try.ts";

export function registerTry(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "ct_try",
    label: "Try",
    description:
      "Settle a question by running code in a scratch copy of the workspace, and get back only the answer (Commands / Result / Conclusion). Use it when the decision needs running code: library behaviour, a probe, a query, a draft check. Anything risky — a remote write, your logins, an install, a credential file — is refused there, not asked about; say what you would run and why if it matters. One question per call; independent calls in parallel.",
    parameters: Type.Object({
      question: Type.String({
        description:
          "what to settle, self-contained: what you already know (paths, names), what to run or find out, and the decision it informs",
      }),
    }),
    executionMode: "parallel",
    async execute(_id, params, signal, onUpdate, ctx) {
      const question = params.question.trim();
      if (question.length < 10) {
        return { content: [{ type: "text", text: "ct_try needs a self-contained question: what to run or find out, and what it decides." }], details: {} };
      }
      const { config } = readConfig(ctx.cwd);
      const modelRef = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
      const active = readActive(ctx.cwd);
      const declared = active ? (readChange(ctx.cwd, active.name)?.repos ?? []) : [];
      const siblings = resolveRepos(ctx.cwd, [...new Set([...config.workspace, ...declared])]).filter((r) => r.rel !== ".");
      const result = await runTry({
        cwd: ctx.cwd,
        question: question.slice(0, 8_000),
        maxSteps: config.trySteps,
        signal,
        modelRef,
        siblings,
        onActivity: (text) => onUpdate?.({ content: [{ type: "text", text }], details: {} }),
      });
      const suffix = [
        result.filesChanged.length ? `\n\n(Changed in the scratch copy, discarded: ${result.filesChanged.join(", ")})` : "",
        result.stoppedBy ? `\n\n(Stopped by ${result.stoppedBy}.)` : "",
      ].join("");
      return { content: [{ type: "text", text: `${result.answer || "(no answer produced)"}${suffix}`.slice(0, 16_000) }], details: {} };
    },
  });
}
