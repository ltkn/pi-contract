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
 * loop.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export type DialogOutcome = "approved" | "refused" | "dismissed";

const remembered = new Map<string, DialogOutcome>();

/** Risk classes a human can allow wholesale for this session: routine, reversible-ish work inside the contract's own trees. The reason string is the kind key — installs carry their installer (`installs software (npm)`) so kinds stay per-tool like git's per-subcommand. */
export function isSoftReason(reason: string): boolean {
  return (
    reason.startsWith("modifies git state") ||
    reason.startsWith("writes into a repository's .git/config") ||
    reason.startsWith("installs software") ||
    reason.startsWith("runs a self-sandboxing toolchain")
  );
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
 */
export async function askRunCommand(
  ctx: ExtensionContext,
  session: string,
  reason: string,
  command: string,
  who: string,
): Promise<DialogOutcome> {
  const soft = isSoftReason(reason);
  if (soft && remembered.get(`${session}\0${reason}`) === "approved") return "approved";
  const exactKey = `${session}\0${reason}\0${command}`;
  const decided = remembered.get(exactKey);
  if (decided) return decided;
  if (!ctx.hasUI) return "refused";
  const choices = soft ? ["Run it", "Always this kind this session", "Refuse it"] : ["Run it", "Refuse it"];
  const choice = await ctx.ui.select(`${who} ${reason}:\n\n${JSON.stringify(command)}`, choices);
  if (choice === "Always this kind this session") {
    remembered.set(`${session}\0${reason}`, "approved");
    return "approved";
  }
  const outcome: DialogOutcome = choice === "Run it" ? "approved" : choice === "Refuse it" ? "refused" : "dismissed";
  remembered.set(exactKey, outcome);
  return outcome;
}
