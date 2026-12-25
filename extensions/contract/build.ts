/**
 * The build session: one fresh session per contract, owning the change from
 * `ct_done` onwards. Its file tools cannot touch Contract's own state; its
 * shell is asked about before anything `commandRisk` names. `ct_done` runs
 * the gate; failures go back to the builder in this session, and only a
 * build that stops making progress (no lower gate score) spends an attempt —
 * after `maxAttempts` such stalls it pauses for the human.
 */
import fs from "node:fs";
import path from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { adapterTrustedAtBase } from "./adapter.ts";
import { compactContextIfNeeded, forgetCompaction, isContractCompaction } from "./compaction.ts";
import { readConfig } from "./config.ts";
import { canAutoContinue, lastTurnInterrupted, sessionBranchEntries } from "./continuation.ts";
import { askRunCommand, defaultBashTimeout, forgetDecidedCommands } from "./dialog.ts";
import { INSTALL_SEGMENTS, hasProtectedSegment, headSha, landingPath, realPathOrSelf } from "./git.ts";
import { approveCurrentInstruments, currentInstrumentHashes, gateFullOutputPath, gateProgressScore, gateSummary, runGate } from "./gate.ts";
import { notifyDesktop } from "./notify.ts";
import { consumePendingBuilderSpawn, isPlanningSession, sessionKey } from "./plan.ts";
import { BUILDER_SUMMARY_INSTRUCTIONS, CONTRACT_ANCHOR_TYPE, CONTRACT_CONTINUATION_TYPE, contractAnchor, continuationPrompt } from "./prompts.ts";
import { commandRisk, globNamesCredential, namesCredentialFile, riskKindScope } from "./risk.ts";
import {
  canonicalToolArguments,
  repeatCallKey,
  repeatReminder,
  REPEAT_REMINDER_EXCLUDED,
  REPEAT_REMINDER_TYPE,
  type RepeatCallState,
} from "./recovery.ts";
import { ATTENDED_ENV_EXTRA, cacheRedirectPrefix, hygienePrefix, inSiblingCheckout, privateCacheRoot, tempRoots } from "./execenv.ts";
import { doneWhenItems, readActive, readChange, readContract, resolveRepos, withStateLockSync, writeActive, writeChange } from "./state.ts";

const repeatChains = new Map<string, RepeatCallState>();

export function forgetBuildSession(ctx: ExtensionContext): void {
  const key = sessionKey(ctx);
  forgetCompaction(key);
  forgetDecidedCommands(key);
  repeatChains.delete(key);
}

export function isBuilderSession(ctx: ExtensionContext): boolean {
  const active = readActive(ctx.cwd);
  return Boolean(active?.builderSession && active.builderSession === sessionKey(ctx));
}

export { gateSummary } from "./gate.ts";

/**
 * Canonicalise reported test paths before they are stored or gated:
 * `./test/a` ≡ `test/a`, an absolute path inside the project becomes
 * relative, duplicates collapse (so coverage can never count one file
 * twice under two spellings), and paths outside the project are dropped
 * and counted so the drop can be named back to the builder.
 */
function normalizeReportedTests(raw: string[], cwd: string): { tests: string[]; dropped: number } {
  const seen = new Set<string>();
  const tests: string[] = [];
  let dropped = 0;
  for (const entry of raw) {
    let t = entry.trim();
    if (!t) continue;
    if (path.isAbsolute(t)) {
      const rel = path.relative(cwd, t);
      if (rel.startsWith("..")) {
        dropped++;
        continue;
      }
      t = rel;
    }
    t = path.posix.normalize(t.split(path.sep).join("/"));
    if (t === "." || t === "..") {
      dropped++;
      continue;
    }
    if (seen.has(t)) continue;
    seen.add(t);
    tests.push(t);
  }
  return { tests, dropped };
}

/** Whether a repo-relative reported path is a file in the tree (siblings via ../name resolve from the project root). */
function fileInTree(cwd: string, rel: string): boolean {
  try {
    return fs.statSync(path.join(cwd, rel)).isFile();
  } catch {
    return false;
  }
}

/**
 * Merge newly reported paths with the ones already recorded for this
 * contract: the reported set only grows within a freeze generation (ct_spec
 * resets it), so a fail-before obligation cannot be dropped by omitting a
 * file on a later ct_done — and the builder need not re-list every path
 * each round. Previously recorded paths no longer in the tree (renamed or
 * removed) are dropped and named; entries past `cap` are counted.
 */
function mergeReported(
  previous: readonly string[],
  reported: readonly string[],
  cap: number,
  exists: (rel: string) => boolean,
): { merged: string[]; missing: string[]; pastCap: number } {
  const out: string[] = [];
  const seen = new Set<string>();
  const missing: string[] = [];
  for (const rel of previous) {
    if (seen.has(rel)) continue;
    seen.add(rel);
    if (!exists(rel)) {
      missing.push(rel);
      continue;
    }
    out.push(rel);
  }
  for (const rel of reported) {
    if (seen.has(rel)) continue;
    seen.add(rel);
    out.push(rel);
  }
  const merged = out.slice(0, cap);
  return { merged, missing, pastCap: out.length - merged.length };
}

export function registerBuild(pi: ExtensionAPI, onPhaseChange?: (ctx: ExtensionContext) => void): void {
  // Fork reconciliation for the builder role (the planner's lives in
  // plan.ts): an in-window fork replaces the builder session — adopt it in
  // place by CAS on the claim, so guards/ct_done follow without re-sending
  // the builder prompt or resetting stall attempts. A branched file opened
  // elsewhere may fork from a live builder: notice only, and name adoption.
  pi.on("session_start", (e, ctx) => {
    try {
      repeatChains.delete(sessionKey(ctx));
    } catch {
      /* a session key must never break restore */
    }
    try {
      const active = readActive(ctx.cwd);
      if (!active?.builderSession) return;
      const key = sessionKey(ctx);
      if (active.builderSession === key) return;
      const event = e as unknown as { reason?: string; previousSessionFile?: string };
      const header = (ctx.sessionManager as unknown as { getHeader?: () => { parentSession?: unknown } }).getHeader?.();
      const predecessor = event.previousSessionFile ?? (typeof header?.parentSession === "string" ? header.parentSession : undefined);
      if (!predecessor || predecessor !== active.builderSession) return;
      // Contract's own fresh-builder spawn: session_start fires before
      // the claim lands (withSession), so the "not the builder" notice
      // below would greet the new builder tab with wrong advice.
      if (event.reason === "new" && consumePendingBuilderSpawn(predecessor)) return;
      if (event.reason === "fork") {
        // Compare-and-swap under the state lock: an unlocked
        // read-then-write here could overwrite a claim that landed
        // between the read and the write.
        let adopted = false;
        withStateLockSync(ctx.cwd, () => {
          const current = readActive(ctx.cwd);
          if (current && current.name === active.name && current.builderSession === predecessor) {
            writeActive(ctx.cwd, { ...current, builderSession: key });
            adopted = true;
          }
        });
        if (adopted) {
          try {
            ctx.ui.notify(`Contract: this fork adopted the builder session for "${active.name}" — its guards and ct_done apply here.`, "info");
          } catch {
            /* diagnostics must never break session start */
          }
        }
        return;
      }
      try {
        ctx.ui.notify(
          `Contract: this session forked from the builder of "${active.name}" but is not the builder — guards and ct_done are off here. /c:build --here adopts it (Contract asks before displacing the recorded builder).`,
          "warning",
        );
      } catch {
        /* diagnostics must never break session start */
      }
    } catch {
      /* restore must never throw */
    }
  });

  // The builder compacts early on Contract's instructions too: the contract
  // is its first user message, and Pi's generic summary need not keep the
  // Done-when lines or the proof state a long build runs on.
  pi.on("turn_end", (_e, ctx) => {
    if (!isBuilderSession(ctx)) return;
    compactContextIfNeeded(ctx, sessionKey(ctx), BUILDER_SUMMARY_INSTRUCTIONS, readConfig(ctx.cwd).config.compactAt);
  });

  // A summary is the model's best effort at keeping the contract, even with
  // instructions to copy it; after every compaction in the builder session,
  // restate the exact frozen text as a hidden custom message so the contract
  // survives as an invariant, not as a summary's best effort. When the
  // compaction interrupted an active build (Contract's watchdog or Pi's own
  // threshold pass, not Pi's in-flight overflow retry and not a human's
  // manual /compact), resume it with one bounded continuation after the
  // anchor — unless the human already has a message waiting.
  pi.on("session_compact", (e, ctx) => {
    try {
      if (!isBuilderSession(ctx) || typeof pi.sendMessage !== "function") return;
      const active = readActive(ctx.cwd);
      if (!active) return;
      const contract = readContract(ctx.cwd, active.name);
      if (!contract?.trim()) return;
      pi.sendMessage({ customType: CONTRACT_ANCHOR_TYPE, content: contractAnchor(contract), display: false }, {});
      if (active.phase !== "building") return;
      if (e.willRetry) return;
      if (e.reason === "manual" && !isContractCompaction(sessionKey(ctx))) return;
      if (typeof ctx.hasPendingMessages === "function" && ctx.hasPendingMessages()) return;
      const key = sessionKey(ctx);
      const cwd = ctx.cwd;
      const name = active.name;
      if (!canAutoContinue(sessionBranchEntries(ctx.sessionManager))) return;
      // Defer the continuation out of the compaction event: during a manual
      // compaction the session is still compacting, and starting a run here
      // races compaction's own cleanup. The anchor above is already queued.
      setTimeout(() => {
        try {
          if (typeof pi.sendMessage !== "function") return;
          const now = readActive(cwd);
          if (!now || now.name !== name || now.phase !== "building" || now.builderSession !== key) return;
          if (typeof ctx.hasPendingMessages === "function" && ctx.hasPendingMessages()) return;
          if (!canAutoContinue(sessionBranchEntries(ctx.sessionManager))) return;
          pi.sendMessage(
            { customType: CONTRACT_CONTINUATION_TYPE, content: continuationPrompt(name, "compaction"), display: false },
            { triggerTurn: true },
          );
        } catch {
          /* a replaced session must not throw into the timer */
        }
      }, 0);
    } catch {
      /* diagnostics must never break compaction */
    }
  });

  // After a restart/resume of the builder session, continue once a bounded
  // time if the last turn was interrupted and the build is still active.
  // Deferred out of session_start so Pi finishes binding the session before
  // a triggered run starts; a human message or a pause wins. Pi uses
  // "startup" for a resumed session loaded at launch and "resume" for one
  // opened from the session picker later.
  pi.on("session_start", (e, ctx) => {
    try {
      if (e.reason !== "resume" && e.reason !== "startup") return;
      if (!isBuilderSession(ctx)) return;
      const active = readActive(ctx.cwd);
      if (!active || active.phase !== "building") return;
      const key = sessionKey(ctx);
      const cwd = ctx.cwd;
      const entries = sessionBranchEntries(ctx.sessionManager);
      if (!lastTurnInterrupted(entries) || !canAutoContinue(entries)) return;
      const contract = readContract(cwd, active.name);
      if (!contract?.trim()) return;
      setTimeout(() => {
        try {
          if (typeof pi.sendMessage !== "function") return;
          const now = readActive(cwd);
          if (!now || now.name !== active.name || now.phase !== "building" || now.builderSession !== key) return;
          if (ctx.isIdle?.() === false) return;
          if (ctx.hasPendingMessages?.()) return;
          if (!canAutoContinue(sessionBranchEntries(ctx.sessionManager))) return;
          pi.sendMessage({ customType: CONTRACT_ANCHOR_TYPE, content: contractAnchor(contract), display: false }, {});
          pi.sendMessage(
            { customType: CONTRACT_CONTINUATION_TYPE, content: continuationPrompt(active.name, "resume"), display: false },
            { triggerTurn: true },
          );
        } catch {
          /* a replaced session must not throw into the timer */
        }
      }, 0);
    } catch {
      /* restore must never throw */
    }
  });

  // Exact repeated tool calls get an advisory reminder at 3, 5 and 8 in a
  // row, delivered as a hidden steering notice rather than rewriting the
  // tool result. Arguments are canonicalised; Contract's own gate call is
  // transparent to the chain. A human user message starts a fresh chain.
  pi.on("message_start", (e, ctx) => {
    try {
      if (e.message?.role === "user") repeatChains.delete(sessionKey(ctx));
    } catch {
      /* diagnostics must never break a run */
    }
  });

  pi.on("tool_result", (e, ctx) => {
    if (!isBuilderSession(ctx)) return undefined;
    try {
      const toolName = e.toolName;
      if (e.parentToolCallId || REPEAT_REMINDER_EXCLUDED.has(toolName)) return undefined;
      const key = sessionKey(ctx);
      const canonical = canonicalToolArguments(e.input);
      const callKey = repeatCallKey(toolName, canonical);
      const prev = repeatChains.get(key);
      const next: RepeatCallState = prev?.key === callKey ? { key: callKey, count: prev.count + 1 } : { key: callKey, count: 1 };
      repeatChains.set(key, next);
      const reminder = repeatReminder(toolName, canonical, next.count);
      if (reminder && typeof pi.sendMessage === "function") {
        pi.sendMessage({ customType: REPEAT_REMINDER_TYPE, content: reminder, display: false }, { deliverAs: "steer" });
      }
      return undefined;
    } catch {
      return undefined;
    }
  });

  pi.on("tool_call", async (e, ctx) => {
    if (!isBuilderSession(ctx)) return undefined;
    const ev = e as unknown as { toolName: string; input: Record<string, unknown> };
    const activeNow = readActive(ctx.cwd);
    const changeNow = activeNow ? readChange(ctx.cwd, activeNow.name) : undefined;
    const siblings = [...new Set([...(activeNow?.repos ?? []), ...(changeNow?.repos ?? [])])];
    const writableRoots = resolveRepos(ctx.cwd, siblings).map((r) => r.root);
    // The one credential rule on the read surface too (see plan.ts): the
    // builder reads widely while implementing; secrets must not ride along.
    if (ev.toolName === "read" || ev.toolName === "grep" || ev.toolName === "find" || ev.toolName === "ls") {
      const target = String(ev.input.path ?? "");
      if ((target && namesCredentialFile(ctx.cwd, target)) || (ev.toolName === "grep" && globNamesCredential(ev.input.glob))) {
        return {
          block: true,
          reason: `${target} names a credential file. Work without it — report the configuration fact, not its values, in ct_done's assumptions.`,
        };
      }
      return undefined;
    }
    if (ev.toolName === "write" || ev.toolName === "edit") {
      const target = String(ev.input.path ?? "");
      // Judge where the bytes land, links followed: a link inside the repo
      // must not stand for a file in Contract's state or another repository.
      // Roots are resolved to the same canonical spelling as the landing
      // path, or a symlinked spelling of the project compares unequal and
      // the check silently passes. A repository root wins over the temp
      // exemption, and inside it `.git`/`.pi` are never the builder's to
      // edit (hooks and git config execute on the human's next git command;
      // `.pi` holds Contract's state and loadable extensions) — the same
      // segment rule `commandRisk` applies to the shell.
      const absolute = landingPath(ctx.cwd, target);
      // A hardlinked existing target shares its inode with every other
      // link (pnpm's store, a file linked from outside the roots): the
      // file tools would overwrite all of them through one edit. Path
      // checks cannot see it; the link count can.
      const hardlinkBlock = (): { block: true; reason: string } | undefined => {
        try {
          const st = fs.lstatSync(absolute);
          if (st.isFile() && st.nlink > 1) {
            return {
              block: true,
              reason: `${target} is hardlinked to other files (link count ${st.nlink}), so editing it would modify those files too — replace it with a fresh file (remove and recreate) or edit through a mechanism that breaks the link first.`,
            };
          }
        } catch {
          /* absent: a new file shares nothing */
        }
        return undefined;
      };
      const under = (root: string) => absolute === root || absolute.startsWith(`${root}${path.sep}`);
      const repoRoot = writableRoots.map(realPathOrSelf).find(under);
      if (repoRoot) {
        if (hasProtectedSegment(path.relative(repoRoot, absolute))) {
          return {
            block: true,
            reason: `${target} lands inside a repository's .git or .pi, which are never the builder's to edit (hooks, git config and Contract's state). Build the contract in the repositories; report problems in ct_done.`,
          };
        }
        // Installed dependencies are linked (not copied) into gate copies,
        // so an edit there would prove the gate against edited library code
        // and then never ship — installs are gitignored. Source only.
        const relSegments = path.relative(repoRoot, absolute).split(path.sep).map((s) => s.toLowerCase());
        if (relSegments.some((s) => INSTALL_SEGMENTS.includes(s))) {
          return {
            block: true,
            reason: `${target} lands inside installed dependencies, which are never the builder's to edit: the gate links the real installs into its copy, so an edit there would hide from the verdict and never ship. Fix the contract's source instead; report library problems in ct_done.`,
          };
        }
        const linked = hardlinkBlock();
        if (linked) return linked;
        return undefined;
      }
      // A sibling checkout beside the project under a temp root is not
      // scratch space: the temp exemption must not swallow repositories
      // the contract did not declare (edits there never reach the gate).
      if (inSiblingCheckout(absolute, ctx.cwd, writableRoots)) {
        return { block: true, reason: `${target} lands in a sibling checkout that is not one of this contract's repositories. Build inside the contract's repositories; put experiments in ct_try.` };
      }
      const inTemp = tempRoots().map(realPathOrSelf).some(under);
      if (!inTemp) {
        return { block: true, reason: `${target} is outside this contract's repositories. Build inside them; put experiments in ct_try.` };
      }
      const linkedTemp = hardlinkBlock();
      if (linkedTemp) return linkedTemp;
      return undefined;
    }
    if (ev.toolName !== "bash") return undefined;
    defaultBashTimeout(ev.input);
    const command = String(ev.input.command ?? "");
    // Explicit adapter projects trust the host: the builder shell runs
    // unjudged (no shell-dialog risk class, no env scrub), with only
    // private tool caches redirected; legacy projects keep the risk table
    // and hygiene prefix. Only the adapter frozen at the contract base is
    // trusted — a builder-written contract.adapter.json cannot mint itself
    // the shell trust mid-build.
    const adapterProject = await adapterTrustedAtBase(ctx.cwd, activeNow?.baseSha ?? null);
    const risk = adapterProject
      ? undefined
      : commandRisk(command, {
          cwd: ctx.cwd,
          writableRoots: [...writableRoots, ...tempRoots()],
        });
    const hygienic = adapterProject
      ? `${cacheRedirectPrefix(privateCacheRoot())}${command}`
      : `${hygienePrefix(privateCacheRoot(), ATTENDED_ENV_EXTRA)}${command}`;
    if (risk) {
      const outcome = await askRunCommand(ctx, sessionKey(ctx), risk.reason, command, "Contract's builder wants to run", risk.reasons, riskKindScope(risk), risk.simple === true);
      if (outcome === "refused") {
        return {
          block: true,
          reason: `The human refused ${risk.reason}. Don't look for another way: name what you would run and why when you call ct_done.`,
        };
      }
      if (outcome === "dismissed") {
        return {
          block: true,
          reason: `The human dismissed the dialog for ${risk.reason}; don't retry it in this session. Name what you would run and why when you call ct_done.`,
        };
      }
    }
    ev.input.command = hygienic;
    return undefined;
  });

  pi.registerTool({
    name: "ct_done",
    label: "Done (gate runs)",
    description:
      "Call when every 'Done when' line in the contract has a passing test and the suite is green. Contract then runs its gate (format, build, tests, lint, hygiene, weakened tests, and fail-before proof for your new tests against the pre-change code) and returns the failures here if any. A red gate is an ordinary step: fix and call again.",
    parameters: Type.Object({
      tests: Type.Array(Type.String({ description: "paths of the tests you wrote or changed this round, one per behaviour (files already reported are kept; at most 40 in a build)" })),
      assumptions: Type.Optional(Type.Array(Type.String({ description: "judgement calls where the contract was silent (at most 20 in a build)" }))),
      notes: Type.Optional(Type.String({ description: "anything the human should look at" })),
    }),
    async execute(_id, params, signal, onUpdate, ctx) {
      // Closed before mismatch: after a commit/abandon (including one that
      // stopped a live builder), "adopt this session" is a dead end — there
      // is no contract to adopt. Name which of the two happened instead.
      const active = readActive(ctx.cwd);
      if (!active) {
        return {
          content: [
            {
              type: "text",
              text: "No contract is active — it was committed or abandoned, so there is nothing to gate and nothing to adopt. Nothing was gated. If work remains, it belongs to the next plan: tell the human to type /c:plan.",
            },
          ],
          details: {},
        };
      }
      if (!isBuilderSession(ctx)) {
        return {
          content: [
            {
              type: "text",
              text: "ct_done belongs to the contract's build session. Nothing was gated. To adopt this session as the builder (e.g. after a fork or resume under a new session file), tell the human to type /c:build --here — Contract asks before displacing the recorded builder.",
            },
          ],
          details: {},
        };
      }
      const change = readChange(ctx.cwd, active.name);
      const contract = readContract(ctx.cwd, active.name) ?? "";
      const doneWhen = doneWhenItems(contract);
      const rawTests = (params.tests ?? []).map((t) => t.trim()).filter(Boolean);
      const normalized = normalizeReportedTests(rawTests, ctx.cwd);
      // The reported set only grows within a freeze generation (ct_spec
      // resets it): a fail-before obligation cannot be dropped by omitting
      // a file on a later ct_done, and the builder need not re-list every
      // path each round.
      const reportedTests = mergeReported(change?.tests ?? [], normalized.tests, 40, (rel) => fileInTree(ctx.cwd, rel));
      const tests = reportedTests.merged;
      const rawAssumptions = (params.assumptions ?? []).map((t) => t.trim()).filter(Boolean);
      const reportedAssumptions = mergeReported(change?.assumptions ?? [], rawAssumptions, 20, () => true);
      const assumptions = reportedAssumptions.merged;
      const droppedReports = normalized.dropped + reportedTests.pastCap + reportedAssumptions.pastCap;
      const dropNote = [
        reportedTests.missing.length > 0
          ? `\nNote: previously reported test file(s) no longer in the tree were dropped: ${reportedTests.missing.slice(0, 10).join(", ")}${reportedTests.missing.length > 10 ? ` and ${reportedTests.missing.length - 10} more` : ""}.`
          : "",
        droppedReports > 0
          ? `\nNote: ${droppedReports} reported item(s) were duplicates, outside the project, or past Contract's caps (40 tests / 20 assumptions) and were dropped — report distinct paths inside the repositories.`
          : "",
      ].join("");

      // A paused build's old session is a zombie builder: its ct_done must
      // not gate (the fresh pass resets the stall budget — gating here
      // would re-pause instantly on stale attempts). Record what it
      // reported so the resumed pass's prompt lists those tests, and send
      // the human to /c:build.
      if (active.phase === "paused") {
        if (change) writeChange(ctx.cwd, { ...change, tests, assumptions });
        return {
          content: [
            {
              type: "text",
              text: `Contract "${active.name}" is paused for the human; nothing was gated. Your reported tests are recorded for the next pass. The human resumes it in this session with /c:build --here <direction> (or /c:build <direction> from any other session for a fresh pass).${dropNote}`,
            },
          ],
          details: { ok: false, paused: true },
        };
      }

      if (doneWhen.length > 0 && tests.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: `The contract has ${doneWhen.length} "Done when" behaviour(s) but you reported no tests. Write one test per behaviour (through the real entry point), watch each fail on the missing behaviour, then call ct_done again with their paths.${dropNote}`,
            },
          ],
          details: {},
        };
      }

      const { config } = readConfig(ctx.cwd);
      let gate: Awaited<ReturnType<typeof runGate>>;
      try {
        gate = await runGate(ctx.cwd, active.name, config, {
          signal,
          reportedTests: tests,
          onProgress: (message) => onUpdate?.({ content: [{ type: "text", text: message }], details: {} }),
        });
      } catch (err) {
        return {
          content: [{ type: "text", text: `The gate did not run: ${err instanceof Error ? err.message : String(err)}. Nothing was recorded. If the cause is still present, fix it first — retrying unchanged will fail the same way; if it has cleared, call ct_done again.` }],
          details: { ok: false },
        };
      }
      // An aborted gate (the human pressed Esc) is no verdict at all: record
      // nothing — no attempts spent, no tests or assumptions overwritten, no
      // verdict persisted for the commit step to misread.
      if (signal?.aborted) {
        return {
          content: [{ type: "text", text: "The gate was aborted; nothing was recorded from it. Call ct_done again when you're ready — Contract will gate the tree as it then stands." }],
          details: { ok: false, aborted: true },
        };
      }
      // The gate can run a long time; re-prove ownership against the state as
      // it is now, and account from the change as it is now. A build that
      // moved while its gate ran writes nothing back over its successor.
      const currentActive = readActive(ctx.cwd);
      if (!currentActive || currentActive.name !== active.name || currentActive.builderSession !== sessionKey(ctx)) {
        return {
          content: [
            {
              type: "text",
              text: `Contract changed while the gate was running (active is now ${currentActive ? `"${currentActive.name}"` : "none"}). Nothing was written from this result; the session that owns the build gates its own tree.`,
            },
          ],
          details: { ok: false },
        };
      }
      const freshChange = readChange(ctx.cwd, active.name) ?? change;
      const fullGatePath = gateFullOutputPath(ctx.cwd, active.name);
      const reusedNote = gate.reused ? "\n\nNo files changed since this verdict — edit something before calling ct_done again." : "";
      // Stall accounting on the weighted score (bestFailures stores the
      // best score seen): breaking the build scores worse, never better.
      const score = gateProgressScore(gate);
      const progressed = freshChange?.bestFailures === null || freshChange?.bestFailures === undefined || score < freshChange.bestFailures;
      const attempts = (freshChange?.attempts ?? 0) + (gate.ok ? 0 : progressed ? 0 : 1);
      writeChange(ctx.cwd, {
        ...(freshChange ?? {
          name: currentActive.name,
          title: currentActive.name,
          specReady: true,
          baseSha: currentActive.baseSha,
          baseShas: currentActive.baseShas,
          repos: currentActive.repos ?? [],
          createdAt: currentActive.createdAt,
        }),
        tests,
        assumptions,
        attempts,
        bestFailures: gate.ok ? 0 : Math.min(freshChange?.bestFailures ?? Number.POSITIVE_INFINITY, score),
      });

      if (gate.ok) {
        writeActive(ctx.cwd, { ...currentActive, phase: "done" });
        notifyDesktop("Contract PASS", `${active.name} — gate green, ready to commit.`);
        const report = [
          `CONTRACT PASS — gate green.`,
          ``,
          gateSummary(gate, { fullPath: fullGatePath }),
          assumptions.length ? `\nAssumptions recorded:\n${assumptions.map((a) => `- ${a}`).join("\n")}` : "",
          params.notes?.trim() ? `\nBuilder notes: ${params.notes.trim().slice(0, 1_000)}` : "",
          dropNote,
          `\nTell the human in one or two lines what shipped and how each behaviour is proven. The human commits with /c:commit when ready.`,
        ]
          .filter(Boolean)
          .join("\n");
        return { content: [{ type: "text", text: report }], details: { ok: true } };
      }

      // A red gate on a done contract un-does it: the verdict that closed
      // the build no longer describes this tree, so the phase follows the
      // last completed verdict back to paused (mirroring /c:check).
      const wasDone = currentActive.phase === "done";
      if (wasDone) writeActive(ctx.cwd, { ...currentActive, phase: "paused" });

      if (attempts >= config.maxAttempts) {
        writeActive(ctx.cwd, { ...currentActive, phase: "paused" });
        notifyDesktop("Contract paused", `${active.name} needs you — the gate stopped getting less red.`);
        return {
          content: [
            {
              type: "text",
              text: `${gateSummary(gate, { fullPath: fullGatePath })}\n\nThe gate is no further than the last one (${attempts} stalled attempt(s)); Contract has paused the build for the human. Stop here and say plainly where you're stuck. The human resumes it in this session with /c:build --here <direction> (or /c:build <direction> from any other session for a fresh pass).${reusedNote}${dropNote}`,
            },
          ],
          details: { ok: false },
        };
      }
      // Red after a PASS: the contract just dropped to paused, where
      // ct_done records without gating — "fix and call again" would be a
      // dead instruction. Only a still-building contract hears it.
      if (wasDone) {
        return {
          content: [
            {
              type: "text",
              text: `${gateSummary(gate, { fullPath: fullGatePath })}\n\nThis gate is red after a PASS, so Contract has moved the contract back to paused: ct_done here no longer gates. Stop here. The human resumes it in this session with /c:build --here <direction> (or /c:build <direction> from any other session for a fresh pass).${dropNote}`,
            },
          ],
          details: { ok: false },
        };
      }
      return {
        content: [
          {
            type: "text",
            text: `${gateSummary(gate, { fullPath: fullGatePath })}\n\nFix these and call ct_done again. (Stalls: ${attempts}/${config.maxAttempts} — a gate that gets closer is progress and spends none.)${progressed && attempts === 0 && (freshChange?.bestFailures ?? null) === null ? "\n(This was the first red gate: it set the baseline and spends no stall.)" : ""}${reusedNote}${dropNote}`,
          },
        ],
        details: { ok: false },
      };
    },
  });

  pi.registerCommand("c:check", {
    description: "Run Contract's gate now on the active change (format check, build, tests, lint and fail-before run in private copies; nothing in the real tree is written).",
    handler: async (_args, ctx) => {
      let active = readActive(ctx.cwd);
      const { config } = readConfig(ctx.cwd);
      const notifyGateError = (err: unknown) =>
        ctx.ui.notify(`Contract: the gate did not run (${err instanceof Error ? err.message : String(err)}).`, "error");
      // Every exit refreshes the footer: the adhoc path, gate errors and
      // early returns must not strand the last progress string (set below)
      // as the standing status line.
      const done = (): void => onPhaseChange?.(ctx);
      // Phase-boundary narration in the footer line (restored by the refresh
      // below): a gate can run for many minutes with nothing to show.
      const gateProgress = (message: string): void => {
        try {
          ctx.ui.setStatus("contract", message);
        } catch {
          /* diagnostics must never break the check */
        }
      };
      if (!active) {
        ctx.ui.notify("Contract: no active contract — gating the tree against HEAD (no contract proof).", "info");
        try {
          const gate = await runGate(ctx.cwd, "adhoc-check", config, { baseSha: await headSha(ctx.cwd), ephemeral: true, onProgress: gateProgress });
          ctx.ui.notify(`Contract gate ${gate.ok ? "PASS" : "FAIL"}\n${gateSummary(gate)}`, gate.ok ? "info" : "error");
        } catch (err) {
          notifyGateError(err);
        }
        done();
        return;
      }
      // Gating a live build from a session that does not own it races the
      // builder's own gate and edits: the check writes nothing, but two gates
      // still cannot run at once. The owner checks freely; anyone else is
      // asked first (or refused without a UI).
      const beforeChange = readChange(ctx.cwd, active.name);
      if (active.phase === "building" && active.builderSession && active.builderSession !== sessionKey(ctx)) {
        if (!ctx.hasUI) {
          ctx.ui.notify(`Contract: "${active.name}" is building in another session; refusing to gate its tree from here without anyone to ask.`, "warning");
          done();
          return;
        }
        const choice = await ctx.ui.select(
          `Contract "${active.name}" is building in another session. Run the gate here anyway? The gate only reads the tree (format runs in a copy); the builder's own ct_done gate still runs afterwards.`,
          ["Gate it anyway", "Leave it running"],
        );
        if (choice !== "Gate it anyway") {
          done();
          return;
        }
      }
      // Re-prove identity after the dialog (the commit/abandon pattern):
      // the contract may have been committed and a successor frozen or
      // claimed while the human decided — gating from the pre-dialog
      // record would format and judge the successor's tree under a dead
      // contract's name. Snapshot only from the fresh record.
      const freshActive = readActive(ctx.cwd);
      const freshChange = freshActive ? readChange(ctx.cwd, freshActive.name) : undefined;
      if (
        !freshActive ||
        freshActive.name !== active.name ||
        freshActive.builderSession !== active.builderSession ||
        (freshChange?.specGeneration ?? 0) !== (beforeChange?.specGeneration ?? 0)
      ) {
        ctx.ui.notify(
          `Contract: "${active.name}" changed while the confirmation was open (committed, re-frozen, or a new builder claimed it) — nothing gated here. Rerun /c:check if that is what you mean.`,
          "warning",
        );
        done();
        return;
      }
      active = freshActive;
      const change = freshChange;
      // Snapshot the state this verdict will judge, before the long gate
      // runs: if a build starts, a contract closes, or a same-name contract
      // re-freezes underneath, this verdict must not move the successor's
      // phase (marking a live build `done` would let commit close the
      // contract under its builder). A planning contract never advances —
      // no builder has run, so there is nothing to call done.
      const snapshot = {
        name: active.name,
        phase: active.phase,
        builderSession: active.builderSession,
        generation: change?.specGeneration ?? 0,
      };
      ctx.ui.notify("Contract: gate running…", "info");
      // From a planning session the check is read-only w.r.t. the real tree:
      // ephemeral (format skipped, no verdict written) — planning's promise
      // is that nothing is written here. Only ct_done gates the builder's tree.
      const ephemeral = isPlanningSession(ctx);
      let gate: Awaited<ReturnType<typeof runGate>>;
      try {
        gate = await runGate(ctx.cwd, active.name, config, { reportedTests: change?.tests ?? [], ephemeral, onProgress: gateProgress });
      } catch (err) {
        notifyGateError(err);
        done();
        return;
      }
      // A check moves the phase only where that cannot lie: pass advances a
      // paused contract to done, a fail on a done contract drops it back to
      // paused. A live build (`building`) never advances from someone else's
      // check — marking it done would let commit close the contract under
      // its builder; the owning builder's ct_done is the sole arbiter of
      // done. A planning contract never advances either. Only when the
      // record is still exactly the one judged.
      const now = readActive(ctx.cwd);
      const unchanged =
        now !== undefined &&
        now.name === snapshot.name &&
        now.phase === snapshot.phase &&
        now.builderSession === snapshot.builderSession &&
        (readChange(ctx.cwd, now.name)?.specGeneration ?? 0) === snapshot.generation;
      // One verdict-effect derivation, narrated the same way to every
      // caller: what this PASS/FAIL *did* to the phase (or why it did
      // nothing), so an advisory or non-advancing verdict never reads as
      // a recorded "done". An owning builder's exact-snapshot PASS
      // advances building→done (the snapshot proves this session's build
      // is the record judged); anyone else's PASS on a live build is
      // recorded but the builder's ct_done still decides.
      const iAmBuilder = snapshot.builderSession === sessionKey(ctx);
      let advanced = false;
      if (unchanged && !ephemeral) {
        if (gate.ok && (now.phase === "paused" || (now.phase === "building" && iAmBuilder))) {
          writeActive(ctx.cwd, { ...now, phase: "done" });
          advanced = true;
        } else if (!gate.ok && now.phase === "done") writeActive(ctx.cwd, { ...now, phase: "paused" });
      }
      const effect = ephemeral
        ? "advisory only — a planning check: ephemeral (format skipped), nothing recorded, no phase change"
        : !unchanged
          ? "recorded, but the contract moved while the gate ran — no phase change from this verdict"
          : gate.ok
            ? advanced
              ? "recorded — marks the contract done"
              : now.phase === "done"
                ? "recorded — already done"
                : now.phase === "building"
                  ? "recorded — the builder's ct_done still decides done (this session is not the builder)"
                  : "recorded — a planning contract does not advance; /c:build starts the build"
            : now.phase === "done" && snapshot.phase === "done"
              ? "recorded — drops the contract back to paused"
              : "recorded — no phase change";
      done();
      ctx.ui.notify(`Contract gate ${gate.ok ? "PASS" : "FAIL"} — ${effect}\n${gateSummary(gate)}`, gate.ok ? "info" : "error");
    },
  });

  // The human's instrument approval: pin the exact current bytes of the
  // measurement files changed vs the contract base. The gate fails on
  // any unapproved instrument change, so a PASS is never earned under
  // instruments the builder rewrote on its own say-so.
  pi.registerCommand("c:approve-instruments", {
    description: "Approve the test/build instrument files changed vs the contract base (by exact bytes), so the gate may PASS under them.",
    handler: async (_args, ctx) => {
      const active = readActive(ctx.cwd);
      if (!active) {
        ctx.ui.notify("Contract: no active contract — nothing to approve instruments for.", "warning");
        return;
      }
      if (!ctx.hasUI) {
        ctx.ui.notify("Contract: refusing to approve instruments without a human to confirm.", "error");
        return;
      }
      let rels: string[];
      try {
        rels = Object.keys(await currentInstrumentHashes(ctx.cwd, active.name)).sort();
      } catch (err) {
        ctx.ui.notify(`Contract: could not list changed measurement files (${err instanceof Error ? err.message : String(err)}).`, "error");
        return;
      }
      if (rels.length === 0) {
        ctx.ui.notify("Contract: no measurement files differ from the contract base — nothing to approve.", "info");
        return;
      }
      const choice = await ctx.ui.select(
        `Approve these measurement files for "${active.name}"? The gate will run under exactly these bytes until they change again.\n\n${rels.slice(0, 30).join("\n")}${rels.length > 30 ? `\n… and ${rels.length - 30} more` : ""}`,
        ["Approve them", "Not yet"],
      );
      if (choice !== "Approve them") return;
      const approved = await approveCurrentInstruments(ctx.cwd, active.name);
      ctx.ui.notify(`Contract: approved ${approved.length} measurement file(s) for "${active.name}".`, "info");
      onPhaseChange?.(ctx);
    },
  });
}
