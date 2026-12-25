/**
 * Contract's context watchdog: one prompt-aware compaction for every long
 * session Contract runs (planning keeps its ledger; the builder keeps the
 * contract and what is already proven). Each role compacts early, by
 * default at 70% of the window (config compactAt), with its own summary
 * instructions, so Pi's generic summary never drops what the role builds on.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Default share of the window at which to compact (overridden by config compactAt). */
export const COMPACT_AT = 0.7;

const compacting = new Set<string>();

/** Compact this session if it is near its window; one compaction in flight per session. */
export function compactContextIfNeeded(ctx: ExtensionContext, key: string, instructions: string, compactAt: number = COMPACT_AT): void {
  if (compacting.has(key)) return;
  const usage = ctx.getContextUsage?.();
  if (!usage?.tokens || !usage.contextWindow) return;
  if (usage.tokens < Math.floor(compactAt * usage.contextWindow)) return;
  compacting.add(key);
  // Both exits clear the guard: Pi routes failures/aborts to onError, and
  // an uncleared flag disabled Contract's compaction for the rest of the
  // session after one transient error.
  const clear = (): void => {
    compacting.delete(key);
  };
  try {
    ctx.compact({
      customInstructions: instructions,
      onComplete: clear,
      onError: clear,
    });
  } catch {
    clear();
  }
}

/** Forget the in-flight flag for a session that ended. */
export function forgetCompaction(key: string): void {
  compacting.delete(key);
}

/** Whether a compaction is in flight because Contract's watchdog started it (not a human's /compact). */
export function isContractCompaction(key: string): boolean {
  return compacting.has(key);
}
