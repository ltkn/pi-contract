/**
 * Contract for Pi: plan it, contract it, build it fresh, prove it at the gate.
 *
 *   /c:plan [what]   plan in this conversation (planner prompt, no
 *                           file writes, ct_try for experiments)
 *   /c:build         freeze the spec (ct_spec) and build it in a
 *                           fresh session from contract.md alone (--here
 *                           builds in this session instead)
 *   ct_done                 the builder's end: Contract runs the gate —
 *                           format, build, tests, lint, hygiene, weakened
 *                           tests, fail-before proof — and returns failures
 *   /c:check         run the gate now
 *   /c:commit        commit the contract's files, after you confirm
 *   /c:abandon       stop tracking the active contract (files stay)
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
import { forgetPlanningSession, registerPlan, sessionIntent, type SessionIntent } from "./plan.ts";
import { computeTreeHash, readGate } from "./gate.ts";
import { registerTry } from "./research.ts";
import { workingSandbox } from "./sandbox.ts";
import { readActive, readChange } from "./state.ts";

/**
 * The one next-step derivation: the footer line and `/c:status` both
 * read it, so they can never disagree about what to type next. It reads
 * the same `SessionIntent` the /c:build router routes on (plan.ts) —
 * guidance can never diverge from routing, owner or displaced alike.
 * `footer` is the short token for the status line; `status` is the full
 * sentence with a concrete example for the command.
 */
export function nextStepFor(active: { phase: string } | undefined, intent: SessionIntent): { footer: string; status: string } {
  if (!active) {
    return intent.ownerPlanner
      ? {
          footer: "next: /c:build",
          status: "keep planning, then `/c:build` freezes the spec — e.g. `/c:build --here` builds in this session instead of a fresh one",
        }
      : {
          footer: "next: /c:plan <what>",
          status: "`/c:plan let admins cancel a pending order` starts planning in this conversation",
        };
  }
  switch (active.phase) {
    case "planning":
      return intent.ownerPlanner
        ? {
            footer: "next: /c:build",
            status: "keep planning, then `/c:build` freezes the spec and starts the fresh build — e.g. `/c:build keep the public API`",
          }
        : {
            footer: "next: /c:build",
            status: "the spec is frozen — `/c:build` starts the build from it, no planning needed in this conversation",
          };
    case "building":
      // The router's own verdict: a new-topic conversation (owner or
      // displaced) routes close-first, so the footer must say so instead
      // of promising a builder-displacing `/c:build` ask.
      if (intent.buildIntent === "close-first") {
        return {
          footer: "next: wait for builder, then commit/abandon",
          status: "this conversation is planning new work over a still-building contract — let the builder reach `ct_done`, then `/c:commit` lands it (or `/c:abandon` closes it); after that `/c:build` freezes this plan. To displace the builder instead: `/c:plan off`, then `/c:build`",
        };
      }
      return intent.builder
        ? {
            footer: "next: gate at ct_done",
            status: "nothing to type — the builder works until `ct_done`, when the gate runs",
          }
        : {
            footer: "next: builder in another session",
            status: "a build is already running in another session — `/c:build` here asks before starting another builder; `ct_done` belongs to that session",
          };
    case "paused":
      if (intent.buildIntent === "close-first") {
        return {
          footer: "next: /c:commit or /c:abandon",
          status: "this conversation is planning new work over a paused contract — `/c:commit` lands it (or `/c:abandon` closes it), then `/c:build` freezes this plan. To resume instead: `/c:plan off`, then `/c:build`",
        };
      }
      // The paused builder's own tab: a bare /c:build there opens the
      // own-tab dialog and discards the direction — prescribe --here.
      if (intent.builder) {
        return {
          footer: "next: /c:build --here <direction>",
          status: "`/c:build --here keep the public API` resumes the paused build in this session (bare `/c:build` from here would discard your direction; from another session it starts a fresh pass)",
        };
      }
      return {
        footer: "next: /c:build <direction>",
        status: "`/c:build keep the public API` sends one more pass with your direction (add `--here` to stay in this session)",
      };
    default: // done
      return {
        footer: "next: /c:commit",
        status: "gate green — `/c:commit` commits the proven files when you're ready",
      };
  }
}

function refreshStatus(ctx: ExtensionContext): void {
  try {
    const active = readActive(ctx.cwd);
    // One role derivation for both tokens: a displaced planner's footer must
    // not read "planning" while its next-step token says otherwise.
    const intent = sessionIntent(ctx, active);
    const where = active ? `${active.name} · ${active.phase}` : intent.ownerPlanner ? "planning" : "idle";
    const sandboxBit = workingSandbox() === undefined ? " · no OS sandbox" : "";
    ctx.ui.setStatus("contract", `contract · ${where}${sandboxBit} · ${nextStepFor(active, intent).footer}`);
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
  // /c:status disagree on the same screen. Config notes ride along,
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

  pi.registerCommand("c:status", {
    description: "Where the active contract stands, and what to do next.",
    handler: async (_args, ctx) => {
      refresh(ctx);
      const active = readActive(ctx.cwd);
      const next = nextStepFor(active, sessionIntent(ctx, active));
      if (!active) {
        ctx.ui.notify(`Contract: no active contract. ${next.status}`, "info");
        return;
      }
      const bits = [`contract · ${active.name} · ${active.phase}`];
      const gate = readGate(ctx.cwd, active.name);
      if (gate) {
        bits.push(`last gate ${gate.ok ? "PASS" : "FAIL"} (${new Date(gate.at).toLocaleString()})`, `${gate.changedFiles.length} changed file(s)`);
        // A verdict is bound to the tree it judged: say so when the tree has
        // since moved, instead of letting a stale PASS read as proven.
        if (gate.ok && gate.treeHash && (await computeTreeHash(ctx.cwd, active.name)) !== gate.treeHash) {
          bits.push("tree changed since that gate — verdict stale");
        }
      }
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
