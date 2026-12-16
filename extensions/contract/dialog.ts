/**
 * The one shell-dialog policy for planning and building: which risky
 * commands ask the human, and how the answer is remembered.
 *
 * Two tiers. Hard classes (remote writes, credential files, env printing,
 * elevation, hidden characters, scripts from stdin or the network) are
 * remembered per exact command — a variant is a new decision. Soft classes
 * (mutating git, installs) ask once per *kind* per session when the human
 * chooses "Always this kind this session", so `git add -A` followed by
 * `git add src/` doesn't re-prompt. Refusals and dismissals are remembered
 * per exact command either way, or the model retries and re-prompts in a
 * loop. A compound command is soft only when *every* judged segment is
 * soft (`git add . && sudo true` is hard behind a soft headline), and —
 * since a compound's script-file tail carries no judged reason at all —
 * compounds are never kind-eligible: every compound gets an exact
 * decision, so no tail rides a session grant.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { assertStateFileContained, stateRoot } from "./state.ts";

export type DialogOutcome = "approved" | "refused" | "dismissed";

const remembered = new Map<string, DialogOutcome>();

/** Risk classes a human can allow wholesale for this session: routine, reversible-ish work inside the contract's own trees. The reason string is the kind key — installs carry their installer (`installs software (npm)`) so kinds stay per-tool like git's per-subcommand. */
export function isSoftReason(reason: string): boolean {
  // Installs are never kind-eligible: the package identity is the risk, and
  // a kind grant cannot name it ("always installs" silently covered the next
  // package). Git-state and inert git-config kinds remain, scope-keyed.
  return reason.startsWith("modifies git state") || reason.startsWith("writes into a repository's .git/config");
}

/**
 * The bash timeout every attended shell gets when the model sets none:
 * Pi's bash tool has no default of its own, so a watcher, pager or dev
 * server would otherwise hold the session forever (Esc rescues a human
 * watching, but a fresh builder session left running never reaches
 * ct_done). One policy here, applied by plan/build guards — ct_try has
 * its own identical default in its guard.
 */
export const DEFAULT_BASH_TIMEOUT_SEC = 600;

export function defaultBashTimeout(input: Record<string, unknown>): void {
  const t = input.timeout;
  // Clamped, not just defaulted: a model-supplied multi-hour timeout held
  // the asking turn hostage on one hung command. 600s is the ceiling for
  // every attended/trier shell (the gate has its own config budgets).
  if (typeof t !== "number" || !Number.isFinite(t) || t <= 0 || t > DEFAULT_BASH_TIMEOUT_SEC) input.timeout = DEFAULT_BASH_TIMEOUT_SEC;
}

/**
 * Append-only record of shell approvals (`.pi/contract/audit.jsonl`):
 * what was asked, which risk classes it carried, and how the human
 * decided. Kind grants previously lived only in memory — after the fact,
 * nobody could reconstruct which commands ran unwrapped on a session's
 * say-so. Best-effort: auditing must never break the guarded call.
 */
function auditDecision(ctx: ExtensionContext, session: string, reason: string, command: string, outcome: DialogOutcome, kind: boolean): void {
  try {
    const cwd = (ctx as { cwd?: unknown }).cwd;
    if (typeof cwd !== "string" || !cwd) return;
    const dir = stateRoot(cwd);
    const audit = path.join(dir, "audit.jsonl");
    assertStateFileContained(cwd, audit);
    fs.mkdirSync(dir, { recursive: true });
    const entry = {
      at: Date.now(),
      session,
      reason,
      command: command.slice(0, 1_000),
      commandSha256: crypto.createHash("sha256").update(command).digest("hex").slice(0, 16),
      outcome,
      kind,
    };
    fs.appendFileSync(audit, `${JSON.stringify(entry)}\n`);
  } catch {
    /* diagnostics must never break the dialog */
  }
}

/** Forget every remembered outcome for one session (session end). */
export function forgetDecidedCommands(session: string): void {
  for (const entry of [...remembered.keys()]) {
    if (entry.startsWith(`${session}\0`)) remembered.delete(entry);
  }
}

/**
 * Ask (or recall) whether `command`, flagged for `reason`, may run.
 * `who` opens the dialog text ("While planning, Pi wants to run …").
 * `reasons` is every judged segment's reason for a compound command:
 * softness is the conjunction over all of them — decided by the
 * headline alone, a soft first segment (`git add`) made a hard tail
 * (`sudo`, a push) kind-approvable behind it.
 */
export async function askRunCommand(
  ctx: ExtensionContext,
  session: string,
  reason: string,
  command: string,
  who: string,
  reasons?: readonly string[],
  /**
   * Typed scope of the risk (riskKindScope): local/global/system installs
   * must never share a kind grant — they previously collided on the
   * reason string alone, so "always" for a local install auto-approved
   * a global one.
   */
  kindScope = "",
  /**
   * Whether a kind grant may answer this command. Only a *simple* (single,
   * uncompound) command is eligible: a compound's unjudged tail (a script
   * file is no segment's reason) used to ride a soft head's kind approval
   * into auto-approved execution. Compounds always get an exact,
   * per-command decision.
   */
  kindEligible = true,
): Promise<DialogOutcome> {
  const soft = kindEligible && (reasons && reasons.length > 0 ? reasons.every((r) => isSoftReason(r)) : isSoftReason(reason));
  const kindKey = `${session}\0kind\0${reason}\0${kindScope}`;
  // Exact decisions outrank kind approvals: a command the human refused
  // outright must never be resurrected by a later "Always this kind" grant
  // for a sibling variant (the kind check used to run first).
  const exactKey = `${session}\0${reason}\0${command}`;
  const decided = remembered.get(exactKey);
  if (decided) return decided;
  if (soft && remembered.get(kindKey) === "approved") {
    auditDecision(ctx, session, reason, command, "approved", true);
    return "approved";
  }
  if (!ctx.hasUI) {
    auditDecision(ctx, session, reason, command, "refused", false);
    return "refused";
  }
  const choices = soft ? ["Run it", "Always this kind this session", "Refuse it"] : ["Run it", "Refuse it"];
  const choice = await ctx.ui.select(
    `${who} ${reason}:\n\n${JSON.stringify(command)}\n\n(Contract runs this with the host environment scrubbed and private tool caches.)`,
    choices,
  );
  if (choice === "Always this kind this session") {
    remembered.set(kindKey, "approved");
    auditDecision(ctx, session, reason, command, "approved", true);
    return "approved";
  }
  const outcome: DialogOutcome = choice === "Run it" ? "approved" : choice === "Refuse it" ? "refused" : "dismissed";
  remembered.set(exactKey, outcome);
  auditDecision(ctx, session, reason, command, outcome, false);
  return outcome;
}
