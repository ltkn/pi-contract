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
 *
 * State lives in `.pi/contract/` (add `.pi/` to your .gitignore).
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerBuild, forgetBuildSession } from "./build.ts";
import { registerCommit } from "./commit.ts";
import { forgetPlanningSession, isPlanningSession, registerPlan } from "./plan.ts";
import { registerTry } from "./research.ts";
import { readActive } from "./state.ts";

function refreshStatus(ctx: ExtensionContext): void {
  try {
    const active = readActive(ctx.cwd);
    const status = active
      ? `contract · ${active.name} · ${active.phase}`
      : isPlanningSession(ctx)
        ? "contract · planning"
        : "contract · idle";
    ctx.ui.setStatus("contract", status);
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
      if (!active) {
        ctx.ui.notify("Contract: no active contract. /contract:plan <what> starts one.", "info");
        return;
      }
      const next =
        active.phase === "planning"
          ? "keep planning, then /contract:build freezes the spec"
          : active.phase === "building"
            ? "the builder works; ct_done runs the gate"
            : active.phase === "paused"
              ? "/contract:build <direction> sends one more pass"
              : "gate green — /contract:commit when ready";
      ctx.ui.notify(`contract · ${active.name} · ${active.phase} — next: ${next}`, "info");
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
