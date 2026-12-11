/**
 * Contract for Pi: plan it, contract it, build it fresh, prove it at the gate.
 *
 *   /contract:plan [what]   plan in this conversation (planner prompt, no
 *                           file writes, ct_try for experiments)
 *   /contract:build         freeze the spec (ct_spec) and build it in a
 *                           fresh session from contract.md alone (--here
 *                           builds in this session instead)
 *   ct_done                 the builder's end: Contract runs the gate —
 *                           format, build, tests, lint, hygiene, weakened
 *                           tests, fail-before proof — and returns failures
 *   /contract:check         run the gate now
 *   /contract:commit        commit the contract's files, after you confirm
 *   ct_try                  settle a question by running code in a scratch
 *                           copy; only the answer comes back
 *   ct_explore              answer a broad question about the code from a
 *                           fresh read-only context; only the answer returns
 *
 * State lives in `.pi/contract/` (add `.pi/` to your .gitignore).
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerBuild, forgetBuildSession } from "./build.ts";
import { registerCommit } from "./commit.ts";
import { forgetPlanningSession, isPlanningSession, registerPlan } from "./plan.ts";
import { registerTry } from "./research.ts";
import { readActive } from "./state.ts";

/**
 * The one next-step derivation: the footer line and `/contract:status` both
 * read it, so they can never disagree about what to type next. `footer` is
 * the short token for the status line; `status` is the full sentence with a
 * concrete example for the command.
 */
export function nextStepFor(active: { phase: string } | undefined, planning: boolean): { footer: string; status: string } {
  if (!active) {
    return planning
      ? {
          footer: "next: /contract:build",
          status: "keep planning, then `/contract:build` freezes the spec — e.g. `/contract:build --here` builds in this session instead of a fresh one",
        }
      : {
          footer: "next: /contract:plan <what>",
          status: "`/contract:plan let admins cancel a pending order` starts planning in this conversation",
        };
  }
  switch (active.phase) {
    case "planning":
      return {
        footer: "next: /contract:build",
        status: "keep planning, then `/contract:build` freezes the spec and starts the fresh build — e.g. `/contract:build keep the public API`",
      };
    case "building":
      return {
        footer: "next: gate at ct_done",
        status: "nothing to type — the builder works until `ct_done`, when the gate runs",
      };
    case "paused":
      return {
        footer: "next: /contract:build <direction>",
        status: "`/contract:build keep the public API` sends one more pass with your direction",
      };
    default: // done
      return {
        footer: "next: /contract:commit",
        status: "gate green — `/contract:commit` commits the proven files when you're ready",
      };
  }
}

function refreshStatus(ctx: ExtensionContext): void {
  try {
    const active = readActive(ctx.cwd);
    const where = active ? `${active.name} · ${active.phase}` : isPlanningSession(ctx) ? "planning" : "idle";
    ctx.ui.setStatus("contract", `contract · ${where} · ${nextStepFor(active, isPlanningSession(ctx)).footer}`);
  } catch {
    /* a replaced session must never throw */
  }
}

export default function contract(pi: ExtensionAPI): void {
  registerPlan(pi);
  registerBuild(pi);
  registerTry(pi);
  registerCommit(pi);

  pi.registerCommand("contract:status", {
    description: "Where the active contract stands, and what to do next.",
    handler: async (_args, ctx) => {
      const active = readActive(ctx.cwd);
      const next = nextStepFor(active, isPlanningSession(ctx));
      ctx.ui.notify(
        active ? `contract · ${active.name} · ${active.phase} — next: ${next.status}` : `Contract: no active contract. ${next.status}`,
        "info",
      );
    },
  });

  pi.on("session_start", (_e, ctx) => refreshStatus(ctx));
  pi.on("turn_end", (_e, ctx) => refreshStatus(ctx));
  pi.on("agent_settled", (_e, ctx) => refreshStatus(ctx));
  pi.on("session_shutdown", (_e, ctx) => {
    forgetPlanningSession(ctx);
    forgetBuildSession(ctx);
  });
}
