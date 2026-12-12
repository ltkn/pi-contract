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
 *   /contract:abandon       stop tracking the active contract (files stay)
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
import { readConfig } from "./config.ts";
import { forgetPlanningSession, isPlanningSession, registerPlan, sessionKey } from "./plan.ts";
import { readGate } from "./gate.ts";
import { registerTry } from "./research.ts";
import { workingSandbox } from "./sandbox.ts";
import { readActive, readChange, readPlanningOwner } from "./state.ts";

/**
 * The one next-step derivation: the footer line and `/contract:status` both
 * read it, so they can never disagree about what to type next. `footer` is
 * the short token for the status line; `status` is the full sentence with a
 * concrete example for the command.
 */
export interface NextStepSession {
  /** This session is in planning mode. */
  planning: boolean;
  /** This session is the build's owning session. */
  builder: boolean;
}

export function roleOf(ctx: ExtensionContext, active: { builderSession?: string } | undefined): NextStepSession {
  const key = sessionKey(ctx);
  // Ownership-aware: a displaced planner session is still in planning mode
  // locally, but it is not the session that can freeze — the footer must
  // not promise /contract:build will freeze from here.
  const owner = readPlanningOwner(ctx.cwd);
  return {
    planning: isPlanningSession(ctx) && (!owner || owner.session === key),
    builder: Boolean(active?.builderSession && active.builderSession === key),
  };
}

export function nextStepFor(active: { phase: string } | undefined, session: NextStepSession): { footer: string; status: string } {
  if (!active) {
    return session.planning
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
      return session.planning
        ? {
            footer: "next: /contract:build",
            status: "keep planning, then `/contract:build` freezes the spec and starts the fresh build — e.g. `/contract:build keep the public API`",
          }
        : {
            footer: "next: /contract:build",
            status: "the spec is frozen — `/contract:build` starts the build from it, no planning needed in this conversation",
          };
    case "building":
      return session.builder
        ? {
            footer: "next: gate at ct_done",
            status: "nothing to type — the builder works until `ct_done`, when the gate runs",
          }
        : {
            footer: "next: builder in another session",
            status: "a build is already running in another session — `/contract:build` here asks before starting another builder; `ct_done` belongs to that session",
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
    const sandboxBit = workingSandbox() === undefined ? " · no OS sandbox" : "";
    ctx.ui.setStatus("contract", `contract · ${where}${sandboxBit} · ${nextStepFor(active, roleOf(ctx, active)).footer}`);
  } catch {
    /* a replaced session must never throw */
  }
}

/** A machine with no working OS sandbox runs on the text heuristic alone — say so once, not silently. */
const shownSandboxNotes = new Set<string>();
function notifySandboxNote(ctx: ExtensionContext): void {
  try {
    if (workingSandbox() !== undefined || shownSandboxNotes.has(ctx.cwd)) return;
    shownSandboxNotes.add(ctx.cwd);
    ctx.ui.notify(
      "Contract: no working OS sandbox on this machine (sandbox-exec/bwrap probe failed) — shell writes are judged from command text and asked about, not kernel-confined.",
      "warning",
    );
  } catch {
    /* diagnostics must never break session start */
  }
}

/** Config problems (unknown keys, rejected values) are named once per session, never silently ignored. */
const shownConfigNotes = new Set<string>();
function notifyConfigNotes(ctx: ExtensionContext): void {
  try {
    const { notes } = readConfig(ctx.cwd);
    if (notes.length === 0) return;
    const key = `${ctx.cwd}\0${notes.join("\0")}`;
    if (shownConfigNotes.has(key)) return;
    shownConfigNotes.add(key);
    ctx.ui.notify(`Contract config: ${notes.join("; ")}`, "warning");
  } catch {
    /* diagnostics must never break session start */
  }
}

export default function contract(pi: ExtensionAPI): void {
  // One refresh path for every phase write a command makes (plan toggle,
  // check verdict, commit, abandon): commands run at idle, so no turn_end
  // follows to redraw the footer — without this the footer and
  // /contract:status disagree on the same screen. Config notes ride along,
  // so a config edited mid-session is named at its next use, not only at
  // session start.
  const refresh = (ctx: ExtensionContext): void => {
    refreshStatus(ctx);
    notifyConfigNotes(ctx);
  };
  registerPlan(pi, refresh);
  registerBuild(pi, refresh);
  registerTry(pi);
  registerCommit(pi, refresh);

  pi.registerCommand("contract:status", {
    description: "Where the active contract stands, and what to do next.",
    handler: async (_args, ctx) => {
      const active = readActive(ctx.cwd);
      const next = nextStepFor(active, roleOf(ctx, active));
      if (!active) {
        ctx.ui.notify(`Contract: no active contract. ${next.status}`, "info");
        return;
      }
      const bits = [`contract · ${active.name} · ${active.phase}`];
      const gate = readGate(ctx.cwd, active.name);
      if (gate) bits.push(`last gate ${gate.ok ? "PASS" : "FAIL"} (${new Date(gate.at).toLocaleString()})`, `${gate.changedFiles.length} changed file(s)`);
      const change = readChange(ctx.cwd, active.name);
      if (change) bits.push(`stalls ${change.attempts}`, `${change.tests.length} reported test file(s)`);
      ctx.ui.notify(`${bits.join(" · ")} — next: ${next.status}`, "info");
    },
  });

  pi.on("session_start", (_e, ctx) => {
    refreshStatus(ctx);
    notifyConfigNotes(ctx);
    notifySandboxNote(ctx);
  });
  pi.on("turn_end", (_e, ctx) => refreshStatus(ctx));
  pi.on("agent_settled", (_e, ctx) => refreshStatus(ctx));
  pi.on("session_shutdown", (_e, ctx) => {
    forgetPlanningSession(ctx);
    forgetBuildSession(ctx);
  });
}
