/**
 * Bounded auto-continuation decisions for the builder session: after a
 * compaction or an interrupted session resume, one hidden continuation prompt
 * resumes work the active build still owes. Continuations are counted from
 * the session log (our custom messages since the last human user message),
 * capped, and gated by the active phase and pending human input in build.ts.
 */
import { CONTRACT_CONTINUATION_TYPE } from "./prompts.ts";

/** Most automatic continuations between human messages before the builder waits for the human. */
export const MAX_BUILDER_CONTINUATIONS = 3;

interface EntryLike {
  type?: unknown;
  customType?: unknown;
  message?: { role?: unknown; content?: unknown; stopReason?: unknown };
}

/** The session's current branch entries, falling back to the flat list for older/simple doubles. */
export function sessionBranchEntries(manager: unknown): readonly unknown[] {
  const m = manager as { getBranch?: () => unknown; getEntries?: () => unknown } | undefined;
  try {
    if (typeof m?.getBranch === "function") {
      const branch = m.getBranch();
      if (Array.isArray(branch)) return branch;
    }
  } catch {
    /* fall through to getEntries */
  }
  try {
    const entries = m?.getEntries?.();
    if (Array.isArray(entries)) return entries;
  } catch {
    /* no entries available */
  }
  return [];
}

/** Continuation messages logged since the latest human user message. */
export function countContinuationsSinceHuman(entries: readonly unknown[]): number {
  let count = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i] as EntryLike | undefined;
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "message" && entry.message?.role === "user") break;
    if (entry.type === "custom_message" && entry.customType === CONTRACT_CONTINUATION_TYPE) count++;
  }
  return count;
}

export function canAutoContinue(entries: readonly unknown[], max: number = MAX_BUILDER_CONTINUATIONS): boolean {
  return countContinuationsSinceHuman(entries) < max;
}

/**
 * Whether the latest relevant entry shows a turn that never finished: a
 * pending user/tool result, a custom message awaiting a response, a
 * compaction boundary, or an assistant message whose tool calls have no
 * results. A completed answer, user cancellation (`aborted`) or failed
 * (`error`) turn is left alone.
 */
export function lastTurnInterrupted(entries: readonly unknown[]): boolean {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i] as EntryLike | undefined;
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "compaction") return true;
    if (entry.type === "custom_message") return true;
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (!message) continue;
    const role = message.role;
    if (role === "system") continue;
    if (role === "user" || role === "toolResult") return true;
    if (role === "assistant") {
      if (message.stopReason === "aborted" || message.stopReason === "error") return false;
      const content = Array.isArray(message.content) ? message.content : [];
      const hasToolCall = content.some((part) => part && typeof part === "object" && (part as { type?: unknown }).type === "toolCall");
      if (hasToolCall) return true;
      return message.stopReason === "length";
    }
    if (role === "custom" || role === "branchSummary" || role === "compactionSummary") return true;
  }
  return false;
}
