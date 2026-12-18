/**
 * Planning, as a mode of the session you are already in — not a separate
 * session to manage. `/c:plan` toggles it: the planner prompt joins
 * every turn as a system-prompt section, file writes are refused, the shell
 * is judged by `commandRisk` (dialog for judged classes, env-scrubbed
 * always — there is no OS sandbox), and anything a planning command
 * changed is named at once.
 * Only the human's `/c:build` ends planning; it freezes the spec
 * through `ct_spec` and starts the build in a fresh session from
 * `contract.md` alone.
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readConfig } from "./config.ts";
import { adapterTrustedAtBase } from "./adapter.ts";
import { askRunCommand, defaultBashTimeout, forgetDecidedCommands } from "./dialog.ts";
import { gateSummary, instrumentsPath, readGate, removeGate } from "./gate.ts";
import { INSTALL_SEGMENTS, deleteBaseRefs, freezeBase, repoProblem } from "./git.ts";
import {
  PLANNER_SECTION,
  PLANNER_SUMMARY_INSTRUCTIONS,
  builderPrompt,
  freezeNowPrompt,
  planPrompt,
  plannerSection,
} from "./prompts.ts";
import { commandRisk, globNamesCredential, namesCredentialFile, riskKindScope } from "./risk.ts";
import { ATTENDED_ENV_EXTRA, cacheRedirectPrefix, hygienePrefix, privateCacheRoot, tempRoots } from "./execenv.ts";
import {
  type Active,
  changeDir,
  clearPlanningOwner,
  doneWhenItems,
  doneWhenOverflow,
  isSiblingRel,
  readActive,
  readChange,
  readContract,
  readPlanningOwner,
  resolveRepos,
  shownRepoPath,
  withStateLockSync,
  writePlanningOwner,
  writeActive,
  writeChange,
  writeContract,
} from "./state.ts";

const ephemeralKeys = new WeakMap<object, string>();
let ephemeralCounter = 0;

/**
 * Stable per-session key: the session file when saved, else the session
 * manager's own id (unique per session, stable in-memory). Persisted
 * ownership (planning owner, builder claim) must never key on the
 * per-process counter below: it resets every process, so a restarted
 * ephemeral session would inherit a dead session's claim. The counter is
 * only a last resort for managers offering neither.
 */
export function sessionKey(ctx: ExtensionContext): string {
  const file = ctx.sessionManager.getSessionFile();
  if (file) return file;
  const id = (ctx.sessionManager as { getSessionId?: () => string }).getSessionId?.();
  if (id) return `session:${id}`;
  const manager = ctx.sessionManager as unknown as object;
  let key = ephemeralKeys.get(manager);
  if (!key) {
    key = `ephemeral-${++ephemeralCounter}`;
    ephemeralKeys.set(manager, key);
  }
  return key;
}

const PLANNING_ENTRY = "contract-planning";

const planningSessions = new Set<string>();
/**
 * Sessions whose planning conversation is new work over an existing contract
 * (paused/done/building) and has not frozen it yet. This intent — persisted
 * in the planning session entry beside the mode itself — is what separates
 * "resume the paused build" from "freeze the new plan" in the build-intent
 * table below, and is restored with the mode on session_start. Entering
 * planning while a contract is paused/done/building always counts: a frozen
 * spec already exists, so planning can only mean new work, however the
 * human typed /c:plan (bare, with words, after a restart, as takeover).
 */
const planningNewTopic = new Set<string>();

function phaseImpliesNewTopic(phase: string | undefined): boolean {
  return phase === "paused" || phase === "done" || phase === "building";
}

export function isPlanningNewTopic(ctx: ExtensionContext): boolean {
  return planningNewTopic.has(sessionKey(ctx));
}

export type BuildIntent = "freeze" | "resume" | "build-frozen" | "close-first" | "not-planning";

/**
 * The one routing decision behind /c:build. A frozen spec builds from any
 * session; the owning planner's conversation re-freezes the plan as it
 * stands; a conversation that named a new topic while the old contract is
 * paused must close that contract first — never silently resume it.
 */
export function buildIntentFor(o: {
  phase: string | undefined;
  specReady: boolean;
  ownerPlanner: boolean;
  planningSession: boolean;
  planningNewTopic: boolean;
}): BuildIntent {
  if (o.phase === "done" && o.specReady) return "close-first";
  // A conversation that named new work over a paused *or still building*
  // contract closes it first — over building it must never read as
  // "resume" (start another builder for the old spec) either.
  if (o.planningNewTopic && o.specReady && (o.phase === "paused" || o.phase === "building")) return "close-first";
  if (o.specReady && (o.phase === "paused" || o.phase === "building")) return "resume";
  if (o.specReady && o.phase === "planning" && !o.ownerPlanner) return "build-frozen";
  if (o.planningSession) return "freeze";
  return "not-planning";
}

export function isPlanningSession(ctx: ExtensionContext): boolean {
  return planningSessions.has(sessionKey(ctx));
}

/** Planning's measured roots: project + config workspace + the active contract's declared repositories. */
function measuredRepos(ctx: ExtensionContext, active?: Active): { rel: string; root: string }[] {
  const change = active ? readChange(ctx.cwd, active.name) : undefined;
  const declared = [...(active?.repos ?? []), ...(change?.repos ?? [])];
  const { config } = readConfig(ctx.cwd);
  return resolveRepos(ctx.cwd, [...new Set([...config.workspace, ...declared])]);
}

/**
 * The one intent record every surface derives from: the /c:build router,
 * the footer/`/c:status` next step, and the builder-addressed resume
 * texts. Deriving subsets of it per surface is how the footer came to
 * urge a resume the router refuses (a displaced new-topic planner) and
 * how a paused builder's own tab was sent to a bare `/c:build` that
 * discards its direction. Raw facts here; `buildIntent` is the router's
 * verdict over them; guidance reads the record, never re-derives it.
 */
export interface SessionIntent {
  /** This session is locally in planning mode (owner or displaced). */
  planningSession: boolean;
  /** Planning here owns the freeze (no other recorded owner). */
  ownerPlanner: boolean;
  /** This conversation named new work over the active contract. */
  planningNewTopic: boolean;
  /** This session is the active contract's recorded builder. */
  builder: boolean;
  /** What /c:build typed here would do, per buildIntentFor. */
  buildIntent: BuildIntent;
}

export function sessionIntent(ctx: ExtensionContext, active: Active | undefined): SessionIntent {
  const key = sessionKey(ctx);
  const planningSession = planningSessions.has(key);
  const owner = readPlanningOwner(ctx.cwd);
  const ownerPlanner = planningSession && (!owner || owner.session === key);
  const specReady = active ? readChange(ctx.cwd, active.name)?.specReady === true : false;
  // New-topic intent is derived, not only remembered: the persisted flag
  // is set at /c:plan entry moments, but the contract's lifecycle can
  // move in another session while this planner sits open (frozen,
  // built, paused elsewhere). A planning session over a frozen spec
  // that is paused/building/done is planning new work whatever the
  // flag remembers — trusting the flag alone silently resumed the old
  // contract. Legitimate resumes never pass through a planning session.
  const newTopic = planningNewTopic.has(key) || (planningSession && specReady && phaseImpliesNewTopic(active?.phase));
  return {
    planningSession,
    ownerPlanner,
    planningNewTopic: newTopic,
    builder: Boolean(active?.builderSession && active.builderSession === key),
    buildIntent: buildIntentFor({ phase: active?.phase, specReady, ownerPlanner, planningSession, planningNewTopic: newTopic }),
  };
}

function setPlanning(pi: ExtensionAPI, ctx: ExtensionContext, on: boolean): void {
  const key = sessionKey(ctx);
  if (on) planningSessions.add(key);
  else {
    planningSessions.delete(key);
    planningNewTopic.delete(key);
  }
  try {
    pi.appendEntry(PLANNING_ENTRY, { on, newTopic: on && planningNewTopic.has(key) });
  } catch {
    /* in-memory only this session */
  }
}

/** Persist (and remember) that this planning conversation is new work over the active contract. */
function markPlanningNewTopic(pi: ExtensionAPI, ctx: ExtensionContext): void {
  const key = sessionKey(ctx);
  if (planningNewTopic.has(key)) return;
  planningNewTopic.add(key);
  try {
    pi.appendEntry(PLANNING_ENTRY, { on: true, newTopic: true });
  } catch {
    /* in-memory only this session */
  }
}
/**
 * Sessions with a Contract-spawned fresh builder in flight, keyed by the
 * spawning session: the new session's `session_start` (reason "new",
 * predecessor = spawner) fires before the builder claim lands in
 * `withSession`, and build.ts's fork notice must not misread Contract's
 * own spawn as a stray fork ("you are not the builder — /c:build --here").
 */
export const pendingBuilderSpawns = new Set<string>();
export function consumePendingBuilderSpawn(spawnerKey: string): boolean {
  return pendingBuilderSpawns.delete(spawnerKey);
}

const pendingFreeze = new Map<string, { direction?: string; here: boolean; frozenName: string | undefined; frozenGeneration: number }>();
/** Builds armed by the settle dispatch, keyed by session: name + generation they may build. */
const armedDispatch = new Map<string, { name: string; generation: number; direction?: string; here: boolean }>();
const compactingSessions = new Set<string>();
/** Dialog outcomes live in dialog.ts (the one shell-dialog policy, shared with the builder guard). */
/** Per-root status + content fingerprints taken before a planning bash call, so tool_result can name everything it changed — approved commands included, already-dirty overwrites included. */
interface TreeSnapshot {
  values: Map<string, string>;
  relOf: Map<string, string>;
}
const treesBefore = new Map<string, TreeSnapshot>();

export function forgetPlanningSession(ctx: ExtensionContext): void {
  const key = sessionKey(ctx);
  planningSessions.delete(key);
  planningNewTopic.delete(key);
  pendingFreeze.delete(key);
  armedDispatch.delete(key);
  compactingSessions.delete(key);
  forgetDecidedCommands(key);
  clearPlanningOwner(ctx.cwd, key);
}

/** NUL-separated listing from one git command (porcelain text quotes spacey paths and collapses untracked dirs — both silently missed changes). */
function gitListedZ(cwd: string, args: string[]): string[] {
  try {
    return execFileSync("git", args, { cwd, timeout: 10_000, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\0").filter(Boolean);
  } catch {
    return [];
  }
}

/** Cheap metadata fingerprint for ignored files: the listing walks them, but their bytes never enter the change. */
function metaFingerprint(abs: string): string {
  try {
    const stat = fs.lstatSync(abs);
    if (stat.isSymbolicLink()) return `link:${fs.readlinkSync(abs)}`;
    if (!stat.isFile()) return "other";
    const mode = (stat.mode & 0o111) !== 0 ? "x" : "-";
    return `meta:${mode}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    return "absent";
  }
}

function fileFingerprint(abs: string): string {
  try {
    const stat = fs.lstatSync(abs);
    if (stat.isSymbolicLink()) return `link:${fs.readlinkSync(abs)}`;
    if (!stat.isFile()) return "other";
    const mode = (stat.mode & 0o111) !== 0 ? "x" : "-";
    if (stat.size > 8 * 1024 * 1024) return `meta:${mode}:${stat.size}:${stat.mtimeMs}`;
    return `${mode}:${crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex").slice(0, 16)}`;
  } catch {
    return "absent";
  }
}

/**
 * Content fingerprint per dirty path, across every measured root, from the
 * same `-z` listing primitives the gate uses: tracked changes vs HEAD
 * (deletions included) plus untracked files *individually* — writing into
 * a new untracked folder still changes a fingerprint, and a file whose
 * name contains a space is a path, not a quoted string.
 */
function snapshotTrees(repos: readonly { rel: string; root: string }[]): TreeSnapshot {
  const values = new Map<string, string>();
  const relOf = new Map<string, string>();
  for (const repo of repos) {
    relOf.set(repo.root, repo.rel);
    const dirty = new Set<string>();
    for (const f of gitListedZ(repo.root, ["diff", "--name-only", "--no-renames", "-z", "HEAD"])) dirty.add(f);
    // Zero-commit repo: no HEAD to diff against — every cached file is dirty.
    let hasHead = true;
    try {
      execFileSync("git", ["rev-parse", "--verify", "-q", "HEAD"], { cwd: repo.root, timeout: 10_000, stdio: "ignore" });
    } catch {
      hasHead = false;
    }
    if (!hasHead) for (const f of gitListedZ(repo.root, ["ls-files", "--cached", "-z"])) dirty.add(f);
    for (const f of gitListedZ(repo.root, ["ls-files", "--others", "--exclude-standard", "-z"])) dirty.add(f);
    // Ignored files are measured too (outside install trees, capped):
    // planning's promise is that a shell change is *named*, and an
    // ignored local database/.env mutated silently broke it.
    const ignored = new Set<string>();
    let ignoredMeasured = 0;
    for (const f of gitListedZ(repo.root, ["ls-files", "--others", "-i", "--exclude-standard", "-z"])) {
      if (ignoredMeasured >= 2_000) break;
      if (f.split("/").some((s) => INSTALL_SEGMENTS.includes(s.toLowerCase()))) continue;
      dirty.add(f);
      ignored.add(f);
      ignoredMeasured++;
    }
    for (const file of dirty) {
      const abs = path.join(repo.root, file);
      values.set(`${repo.root}\0${shownRepoPath(repo.rel, file)}`, ignored.has(file) ? metaFingerprint(abs) : fileFingerprint(abs));
    }
  }
  return { values, relOf };
}

export interface StartBuildOptions {
  here?: boolean;
  direction?: string;
  extraContext?: string;
}

/** Start (or resume) the build for the active change: fresh session from the contract, unless `--here`. */
export async function startBuild(
  ctx: ExtensionCommandContext,
  options: StartBuildOptions,
  pi: ExtensionAPI,
  onPhaseChange?: (ctx: ExtensionCommandContext) => void,
): Promise<boolean> {
  // Captured before any replacement: ctx and pi are invalidated by
  // ctx.newSession(), so nothing after that call may read them; the
  // withSession callback gets the live next ctx.
  const key = sessionKey(ctx);
  const cwd = ctx.cwd;
  const active = readActive(cwd);
  if (!active) {
    ctx.ui.notify("Contract: no frozen contract to build. Plan first with /c:plan, then /c:build.", "warning");
    return false;
  }
  const contract = readContract(cwd, active.name);
  const change = readChange(cwd, active.name);
  if (!contract || !change?.specReady) {
    ctx.ui.notify("Contract: the spec is not frozen yet. The planner freezes it with ct_spec after /c:build.", "warning");
    return false;
  }
  // One builder at a time: starting over a build owned by another session is
  // the human's explicit choice (the displaced builder loses its guards and
  // ct_done), never a silent side effect of typing the command again. The
  // owning session restarting itself needs no confirmation.
  if (active.phase === "building" && active.builderSession && active.builderSession !== key) {
    if (!ctx.hasUI) {
      ctx.ui.notify(`Contract: "${active.name}" is already building in another session; refusing to start a second builder without anyone to ask.`, "warning");
      return false;
    }
    const choice = await ctx.ui.select(
      `Contract "${active.name}" is already building in another session. Start another builder anyway? The current builder will lose ct_done and its guards.`,
      ["Start another builder anyway", "Leave it running"],
    );
    if (choice !== "Start another builder anyway") return false;
  }
  // The owning (or zombie owning) tab starting fresh silently strands itself:
  // the new claim removes this session's builder guards, so a later prompt
  // here edits as plain Pi — including .git and Contract state. Mirror the
  // other-session dialog for the own-tab case; --here keeps this tab builder.
  if (
    !options.here &&
    ctx.hasUI &&
    (active.phase === "building" || active.phase === "paused") &&
    active.builderSession &&
    active.builderSession === key
  ) {
    const choice = await ctx.ui.select(
      `This session ${active.phase === "building" ? "is" : "was"} the builder for "${active.name}". Starting a fresh builder in a new session leaves this tab unguarded (plain Pi — no ct_done, no write guards). Continue here instead with /c:build --here, or start fresh?`,
      ["Start a fresh builder anyway", "Stay in this session"],
    );
    if (choice !== "Start a fresh builder anyway") return false;
  }
  // The claim this start is entitled to make, captured after any dialog:
  // markBuilding re-proves it, so two starts racing through the long
  // newSession window cannot both claim the build (the loser would
  // silently lose its guards and ct_done).
  const expectedClaim = { phase: active.phase, builderSession: active.builderSession };
  const resuming = active.phase === "paused" || active.phase === "building";
  const lastGate = resuming ? readGate(cwd, active.name) : undefined;
  const prompt = builderPrompt({
    title: change.title,
    contract,
    doneWhen: doneWhenItems(contract),
    repos: resolveRepos(cwd, change.repos ?? []).map((r) => r.rel),
    testsFromPreviousAttempt: change.attempts > 0 ? change.tests : undefined,
    direction: [options.direction, options.extraContext].filter(Boolean).join("\n") || undefined,
    previousGate: lastGate ? gateSummary(lastGate, { maxFailures: 6, maxChars: 4_000 }) : undefined,
    assumptions: resuming && change.assumptions.length > 0 ? change.assumptions : undefined,
    dirtyAtFreeze: change.dirtyAtFreeze && change.dirtyAtFreeze.length > 0 ? change.dirtyAtFreeze : undefined,
    extra: readConfig(cwd).config.extra.build,
  });
  const markBuilding = (buildCwd: string, builderSession: string) => {
    // Compare-and-swap on the claim captured at entry, held under the
    // cross-process state lock: if the phase or owning builder moved
    // while dialogs/session creation ran — or in the final instant from
    // another process — that start lost the race and claims nothing.
    return withStateLockSync(buildCwd, () => {
      const current = readActive(buildCwd);
      if (!current || current.name !== active.name) return false;
      if (current.phase !== expectedClaim.phase || current.builderSession !== expectedClaim.builderSession) return false;
      writeActive(buildCwd, { ...current, phase: "building", builderSession });
      // A human-started pass gets a fresh stall budget; the prompt above was
      // built from the pre-reset state, so the handoff still names prior tests.
      const fresh = readChange(buildCwd, active.name);
      if (fresh) writeChange(buildCwd, { ...fresh, attempts: 0, bestFailures: null });
      return true;
    });
  };
  if (options.here) {
    if (!markBuilding(cwd, key)) {
      ctx.ui.notify(`Contract: the build claim for "${active.name}" was lost while starting; this session did not become the builder.`, "warning");
      return false;
    }
    setPlanning(pi, ctx, false);
    clearPlanningOwner(cwd, key);
    onPhaseChange?.(ctx);
    pi.sendUserMessage(prompt);
    return true;
  }
  let claimLost = false;
  const currentSessionFile = ctx.sessionManager.getSessionFile();
  pendingBuilderSpawns.add(key);
  let result: Awaited<ReturnType<typeof ctx.newSession>>;
  try {
    result = await ctx.newSession({
      ...(currentSessionFile ? { parentSession: currentSessionFile } : {}),
      withSession: async (next) => {
        if (!markBuilding(next.cwd, sessionKey(next))) {
          claimLost = true;
          try {
            next.ui?.notify(
              `Contract: another builder claimed "${active.name}" while this build session was starting, so this start claimed nothing and sent no prompt. Planning stays on in the session you came from.`,
              "warning",
            );
          } catch {
            /* diagnostics must never break the replacement session */
          }
          return;
        }
        onPhaseChange?.(next);
        await next.sendUserMessage(prompt);
      },
    });
  } finally {
    pendingBuilderSpawns.delete(key);
  }
  // result.cancelled means no replacement happened (the old ctx is still
  // live); after a replacement the old ctx/pi are stale, so nothing here
  // reads them. session_shutdown already cleared the planner's mode/owner
  // and the new session's session_start refreshes the footer.
  if (result.cancelled) {
    ctx.ui.notify("Contract: the build session was not started.", "warning");
    return false;
  }
  return !claimLost;
}

export function registerPlan(pi: ExtensionAPI, onPlanningChange?: (ctx: ExtensionContext) => void): void {

  // A resumed session restores its planning mode from its own latest entry,
  // so a restart never silently unblocks writes mid-plan.
  pi.on("session_start", (_e, ctx) => {
    try {
      const entries = ctx.sessionManager.getEntries();
      for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i] as { type?: string; customType?: string; data?: { on?: unknown; newTopic?: unknown } };
        if (entry.type !== "custom" || entry.customType !== PLANNING_ENTRY) continue;
        const key = sessionKey(ctx);
        if (entry.data?.on === true) {
          // Mode and authority restore together: a forked/resumed session
          // whose planning belongs to another session does not wake up as
          // a planner that can never freeze (it can take over with
          // /c:plan), and a resumed owner whose claim was cleared
          // at shutdown reclaims it instead of leaving planning ownerless
          // for a stranger to claim without a dialog.
          const owner = readPlanningOwner(ctx.cwd);
          if (!owner || owner.session === key) {
            planningSessions.add(key);
            // Intent restores with the mode: a resumed new-topic plan over a
            // paused contract must still route close-first, not resume.
            if (entry.data.newTopic === true) planningNewTopic.add(key);
            else planningNewTopic.delete(key);
            if (!owner) {
              // Claim-if-absent in one locked section: two sessions
              // restoring together must not both reclaim (last write
              // silently owning while the other still plans locally).
              withStateLockSync(ctx.cwd, () => {
                if (!readPlanningOwner(ctx.cwd)) writePlanningOwner(ctx.cwd, { session: key, startedAt: Date.now() });
              });
            }
          } else {
            planningSessions.delete(key);
            planningNewTopic.delete(key);
            // A fork/branch of the planner opened elsewhere must not wake
            // up silently unplanned (writes unblocked mid-plan): name the
            // recovery once, here.
            try {
              ctx.ui.notify("Contract: planning is off in this session — another session owns planning in this project, so this fork cannot freeze. Type /c:plan to take planning over here, or plan in the owning session.", "warning");
            } catch {
              /* diagnostics must never break session restore */
            }
          }
        } else {
          planningSessions.delete(key);
          planningNewTopic.delete(key);
        }
        break;
      }
    } catch {
      /* unreadable session history: planning simply starts off */
    }
  });
  pi.registerCommand("c:plan", {
    description:
      "Plan a change in this conversation: the planner's role joins every turn, file writes are refused, and experiments go to ct_try. /c:plan off leaves planning; /c:build freezes the spec and starts the build.",
    handler: async (args, ctx) => {
      const key = sessionKey(ctx);
      const words = args.trim();
      if (words === "off") {
        setPlanning(pi, ctx, false);
        clearPlanningOwner(ctx.cwd, key);
        planningNewTopic.delete(key);
        pendingFreeze.delete(key);
        armedDispatch.delete(key);
        onPlanningChange?.(ctx);
        ctx.ui.notify("Contract: planning off in this conversation. Plain Pi again.", "info");
        return;
      }
      // Planning inside the live builder session would block its writes
      // mid-build (the planner guard refuses edits) while its footer still
      // promises ct_done — refuse it there; plan in another session.
      const activeNow = readActive(ctx.cwd);
      if (activeNow?.phase === "building" && activeNow.builderSession === key) {
        ctx.ui.notify(
          `Contract: this session is building "${activeNow.name}". Planning here would block the builder's writes — plan the next change in another session, or let this build reach ct_done first.`,
          "error",
        );
        return;
      }
      // One planning conversation owns the freeze: another session planning
      // here is taken over only by the human's explicit choice. The
      // already-planning short-circuit must not swallow that dialog for a
      // displaced planner — bare /c:plan is exactly its reclaim path.
      const owner = readPlanningOwner(ctx.cwd);
      if (!words && planningSessions.has(key) && (!owner || owner.session === key)) {
        // Already planning, but the contract moved underneath (paused/done/
        // building since this conversation started planning): planning here
        // now means new work over it, however it was entered — bare /c:plan
        // included. Mark the intent so /c:build routes close-first instead
        // of silently resuming the old build.
        if (phaseImpliesNewTopic(activeNow?.phase) && !planningNewTopic.has(key)) {
          markPlanningNewTopic(pi, ctx);
          onPlanningChange?.(ctx);
          ctx.ui.notify(
            activeNow!.phase === "building"
              ? `Contract: "${activeNow!.name}" is still building and uncommitted. /c:build will not freeze over it: let the builder reach ct_done, then /c:commit lands it (or /c:abandon closes it) — after that /c:build freezes this plan. To start a fresh pass on the old contract instead: /c:plan off, then /c:build.`
              : `Contract: "${activeNow!.name}" is ${activeNow!.phase} and uncommitted. /c:build will not freeze over it: /c:commit lands it (or /c:abandon closes it without committing) first. To resume the old build instead: /c:plan off, then /c:build.`,
            "warning",
          );
        } else {
          ctx.ui.notify("Contract: already planning in this conversation. /c:build freezes the spec when you're happy.", "info");
        }
        return;
      }
      if (owner && owner.session !== key) {
        if (!ctx.hasUI) {
          ctx.ui.notify("Contract: another session owns planning in this project; refusing to take it over without a human to ask.", "error");
          return;
        }
        const choice = await ctx.ui.select(
          `Another session started planning in this project (${new Date(owner.startedAt).toLocaleString()}). Plan in this conversation instead? That session keeps its planner prompt until it leaves planning, but its freezes will be refused.`,
          ["Take over planning here", "Leave it to that session"],
        );
        if (choice !== "Take over planning here") return;
      }
      // Any entry into planning over a paused/done/building contract is new
      // work (words or not, fresh or takeover): record the intent before the
      // entry is written, so it persists with the mode itself.
      if (Boolean(words) || phaseImpliesNewTopic(activeNow?.phase)) planningNewTopic.add(key);
      setPlanning(pi, ctx, true);
      writePlanningOwner(ctx.cwd, { session: key, startedAt: Date.now() });
      onPlanningChange?.(ctx);
      // A paused/done contract blocks the next freeze (ct_spec refuses over
      // it): say so now, not after a whole planning conversation is spent.
      const activeForWarning = readActive(ctx.cwd);
      if (activeForWarning?.phase === "paused" || activeForWarning?.phase === "done" || activeForWarning?.phase === "building") {
        ctx.ui.notify(
          activeForWarning.phase === "building"
            ? `Contract: "${activeForWarning.name}" is still building and uncommitted. Planning here is fine, but /c:build will not freeze over it: let the builder reach ct_done, then /c:commit lands it (or /c:abandon closes it) — after that /c:build freezes this plan.`
            : `Contract: "${activeForWarning.name}" is ${activeForWarning.phase} and uncommitted. Planning here is fine, but /c:build will not freeze over it: /c:commit lands it (or /c:abandon closes it without committing) first.`,
          "warning",
        );
      }
      // Surface a non-git/missing repository now — ct_try would copy it
      // empty and freeze would only fail at the very end.
      const problems: string[] = [];
      for (const repo of measuredRepos(ctx, activeForWarning)) {
        const problem = await repoProblem(repo.root);
        if (problem) problems.push(problem);
      }
      if (problems.length > 0) {
        ctx.ui.notify(
          `Contract: planning here, but ${problems.join("; ")} — ct_try experiments and freezing need a git work tree there (\`git init\`, then commit or snapshot the work).`,
          "warning",
        );
      }
      if (words) {
        // A new topic ends any freeze a previous /c:build armed:
        // dispatch state expires with its moment, not with the session.
        planningNewTopic.add(key);
        pendingFreeze.delete(key);
        armedDispatch.delete(key);
        pi.sendUserMessage(planPrompt(words));
      }
      else ctx.ui.notify("Contract: planning in this conversation. File edits are refused and any shell change is named as it happens; nothing is built until the contract is frozen. Say what's next.", "info");
    },
  });

  pi.registerCommand("c:build", {
    description:
      "Freeze the contract and build it: ends planning (the planner records the spec with ct_spec), then builds in a fresh session from contract.md alone. --here builds in this session instead. On a paused build, starts one more pass.",
    handler: async (args, ctx) => {
      const key = sessionKey(ctx);
      const here = /(^|\s)--here(\s|$)/.test(args);
      const direction = args.replace(/--here/g, "").trim() || undefined;
      const active = readActive(ctx.cwd);
      const change = active ? readChange(ctx.cwd, active.name) : undefined;
      // The settle dispatch arms exactly one build (a name + freeze generation);
      // a human-typed /c:build never matches an armed dispatch, because
      // only the dispatch sets one. Taking it here is what lets this command —
      // whose context can open the fresh session — start that build.
      const armed = armedDispatch.get(key);
      if (armed) {
        armedDispatch.delete(key);
        // Only the dispatch's own re-typed command — same flags, same
        // direction — may consume the arm. A differently typed
        // /c:build is the human overriding it, interpreted fresh
        // below rather than silently replaced by the armed terms.
        const matches =
          armed.name === active?.name &&
          change?.specReady === true &&
          (change.specGeneration ?? 0) === armed.generation &&
          here === armed.here &&
          direction === armed.direction;
        if (matches) {
          await startBuild(ctx, { here: armed.here, direction: armed.direction }, pi, onPlanningChange);
          return;
        }
      }
      // The one routing table (buildIntentFor): a frozen spec builds from
      // any session; only the owning planner's conversation means
      // "re-freeze the plan as it now stands" — a displaced planner (still
      // locally in planning mode, no longer the owner) builds the frozen
      // spec directly instead of looping into a refused freeze, and a
      // conversation that named a new topic over a paused contract closes
      // that contract first instead of silently resuming it.
      const session = sessionIntent(ctx, active);
      const intent = session.buildIntent;
      if (intent === "resume" || intent === "build-frozen") {
        await startBuild(ctx, { here, direction }, pi, onPlanningChange);
        return;
      }
      if (intent === "close-first") {
        ctx.ui.notify(
          active?.phase === "done"
            ? `Contract: "${active.name}" is done and not yet committed. /c:commit lands it (or /c:abandon closes it without committing) — then /c:build freezes the next plan.`
            : active?.phase === "building"
              ? `Contract: "${active.name}" is still building in another session, and this conversation is planning something new. Let that builder reach ct_done, then /c:commit lands it (or /c:abandon closes it) — after that /c:build freezes this plan. To displace the running builder with a fresh pass on the old contract instead: /c:plan off, then /c:build.`
              : `Contract: "${active?.name}" is paused and uncommitted, and this conversation is planning something new. /c:commit lands it (or /c:abandon closes it without committing) — then /c:build freezes this plan. To resume the old build instead: /c:plan off, then /c:build.`,
          "warning",
        );
        return;
      }
      if (intent === "not-planning") {
        ctx.ui.notify("Contract: you're not planning in this conversation. /c:plan first, then /c:build when you're happy.", "warning");
        return;
      }
      // A displaced planner with no frozen spec has nothing to build and
      // cannot freeze: the owning session's freeze is refused. Say so
      // now instead of sending a freeze prompt the model can only answer
      // with a refusal.
      if (intent === "freeze" && !session.ownerPlanner) {
        ctx.ui.notify(
          "Contract: another session owns planning in this project, and no frozen spec exists to build. Take planning over here with /c:plan, or finish in the owning session; then /c:build.",
          "warning",
        );
        return;
      }
      // Always freeze the plan as it stands now, then build: reusing a spec
      // frozen earlier (a finished contract, a manual early freeze) would
      // build stale terms. The snapshot stops the settle dispatch from
      // accepting that earlier freeze as this command's.
      pendingFreeze.set(key, {
        direction,
        here,
        frozenName: active?.name,
        frozenGeneration: change?.specGeneration ?? 0,
      });
      pi.sendUserMessage(freezeNowPrompt(direction));
    },
  });

  // The planner's role as a system-prompt section on every planning turn, so
  // it holds through a long discussion; Pi patches only a changed section.
  pi.on("before_agent_start", async (e, ctx) => {
    if (!planningSessions.has(sessionKey(ctx))) return;
    const sections = e.systemPromptOptions.sections as Record<string, string>;
    sections[PLANNER_SECTION] = plannerSection(readConfig(ctx.cwd).config.extra.plan, os.tmpdir());
  });

  // Planning compacts early, on Contract's instructions, rather than at Pi's
  // limit with a generic summary that drops the ledger first.
  pi.on("turn_end", (_e, ctx) => {
    const key = sessionKey(ctx);
    if (!planningSessions.has(key) || compactingSessions.has(key)) return;
    const usage = ctx.getContextUsage?.();
    if (!usage?.tokens || !usage.contextWindow) return;
    if (usage.tokens < Math.floor(0.55 * usage.contextWindow)) return;
    compactingSessions.add(key);
    // Both exits clear the guard: Pi routes failures/aborts to onError,
    // and an uncleared flag disabled Contract's ledger-preserving
    // compaction for the rest of the session after one transient error.
    const clear = (): void => {
      compactingSessions.delete(key);
    };
    try {
      ctx.compact({
        customInstructions: PLANNER_SUMMARY_INSTRUCTIONS,
        onComplete: clear,
        onError: clear,
      });
    } catch {
      clear();
    }
  });

  pi.on("tool_call", async (e, ctx) => {
    const key = sessionKey(ctx);
    if (!planningSessions.has(key)) return undefined;
    const ev = e as unknown as { toolName: string; toolCallId?: string; input: Record<string, unknown> };
    // The one credential rule, on every surface: shell judging and the
    // fresh sub-sessions already refuse credential files; the main
    // sessions' read tools must not be the unguarded way in.
    if (ev.toolName === "read" || ev.toolName === "grep" || ev.toolName === "find" || ev.toolName === "ls") {
      const target = String(ev.input.path ?? "");
      if ((target && namesCredentialFile(ctx.cwd, target)) || (ev.toolName === "grep" && globNamesCredential(ev.input.glob))) {
        return {
          block: true,
          reason: `${target} names a credential file. Answer without it — say the configuration lives there, not its values.`,
        };
      }
      return undefined;
    }
    if (ev.toolName === "write" || ev.toolName === "edit") {
      return {
        block: true,
        reason:
          "Planning changes no file. ct_spec freezes the contract once the human types /c:build; experiments belong in ct_try.",
      };
    }
    if (ev.toolName !== "bash") return undefined;
    defaultBashTimeout(ev.input);
    const command = String(ev.input.command ?? "");
    // An explicit contract.adapter.json project trusts the host: its
    // attended shell runs unjudged (no shell-dialog risk class, no env
    // scrub — Pi's own shell/tool permissions are the boundary), with only
    // private tool caches redirected. The adapter must be the one frozen
    // at the contract base: a planner/builder-written adapter cannot mint
    // that trust for its own shell. Legacy projects keep the risk table
    // and hygiene prefix.
    const activeNow = readActive(ctx.cwd);
    const repos = measuredRepos(ctx, activeNow);
    const writableRoots = repos.map((r) => r.root);
    // Snapshot before any dialog: an approved command is measured too.
    if (ev.toolCallId) treesBefore.set(ev.toolCallId, snapshotTrees(repos));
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
      const outcome = await askRunCommand(ctx, key, risk.reason, command, "While planning, Pi wants to run", risk.reasons, riskKindScope(risk), risk.simple === true);
      if (outcome === "refused") {
        return {
          block: true,
          reason: `The human refused ${risk.reason}. Planning looks and measures; say what you would run and why, or put it in a ct_try experiment.`,
        };
      }
      if (outcome === "dismissed") {
        return {
          block: true,
          reason: `The human dismissed the dialog for ${risk.reason}; don't retry it in this session. Say what you would run and why, or put it in a ct_try experiment.`,
        };
      }
    }
    ev.input.command = hygienic;
    return undefined;
  });

  pi.on("tool_result", (ev, ctx) => {
    if (!planningSessions.has(sessionKey(ctx))) return undefined;
    const before = treesBefore.get(ev.toolCallId);
    if (!before) return undefined;
    treesBefore.delete(ev.toolCallId);
    const roots = [...before.relOf.entries()].map(([root, rel]) => ({ root, rel }));
    const after = snapshotTrees(roots);
    const changedShown: string[] = [];
    for (const [key, value] of after.values) {
      if (before.values.get(key) !== value) changedShown.push(key.split("\0")[1]);
    }
    for (const key of before.values.keys()) {
      if (!after.values.has(key)) changedShown.push(key.split("\0")[1]);
    }
    if (changedShown.length === 0) return undefined;
    const names = changedShown.slice(0, 20);
    return {
      content: [
        ...ev.content,
        {
          type: "text" as const,
          text: `\n\n[contract] This command changed files in the workspace: ${names.join(", ")}${changedShown.length > 20 ? ` and ${changedShown.length - 20} more` : ""}. Planning leaves the workspace as it is: say so to the human; these stay out of the change.`,
        },
      ],
    };
  });

  // The human's /c:build is the go signal; once the freeze turn
  // settles, re-dispatch it as a command (whose context can open the fresh
  // build session) without another round-trip through the planner. The
  // dispatch arms only for a freeze this session authored (`frozenBy`)
  // that advanced the generation past the pending snapshot — a spec frozen
  // by another session never arms it here. An aborted turn drops the
  // pending build only when no such freeze landed: Esc on post-freeze
  // chatter still builds, because the freeze is already durable; Esc
  // before any freeze simply never advances the generation.
  pi.on("agent_settled", async (e, ctx) => {
    const key = sessionKey(ctx);
    const pending = pendingFreeze.get(key);
    if (!pending) {
      if (e.aborted) armedDispatch.delete(key);
      return;
    }
    const active = readActive(ctx.cwd);
    const change = active ? readChange(ctx.cwd, active.name) : undefined;
    const generation = change?.specGeneration ?? 0;
    const advanced = Boolean(
      active &&
        change?.specReady &&
        change.frozenBy === key &&
        (active.name !== pending.frozenName || generation > pending.frozenGeneration),
    );
    if (e.aborted && !advanced) {
      pendingFreeze.delete(key);
      armedDispatch.delete(key);
      // Never silent: the human Esc'd a pending freeze — say the build did
      // not dispatch, so they don't wait for a builder that isn't coming.
      try {
        ctx.ui.notify("Contract: the freeze turn was stopped before the spec froze, so no build was dispatched. Type /c:build when you're ready to freeze and build.", "warning");
      } catch {
        /* diagnostics must never break the settle path */
      }
      return;
    }
    if (!active) {
      // The contract this freeze was armed for is gone (committed or
      // abandoned): the pending build expires with it instead of firing
      // on whatever freezes next in this session. A pending armed before
      // any contract existed (the first freeze, still multi-turn) survives.
      if (pending.frozenName !== undefined) pendingFreeze.delete(key);
      return;
    }
    if (!advanced) return;
    pendingFreeze.delete(key);
    // The human's /c:build approved ending planning; the spec itself was
    // written after that approval. Show the Done-when lines and confirm
    // before dispatch, so a build never starts from terms nobody saw.
    // (An aborted settle that still landed the freeze dispatches as
    // before — Esc there stopped chatter, not the freeze.)
    if (!e.aborted && ctx.hasUI && typeof ctx.ui?.select === "function") {
      const items = doneWhenItems(readContract(ctx.cwd, active.name) ?? "");
      const shown = items.slice(0, 12).map((d) => `- ${d}`).join("\n");
      let choice: string | undefined;
      try {
        choice = await ctx.ui.select(
          `Contract "${active.name}" is frozen. Done when:\n${shown}${items.length > 12 ? `\n… and ${items.length - 12} more` : ""}\n\nBuild it now?`,
          ["Build it now", "Not yet — keep planning"],
        );
      } catch {
        choice = undefined;
      }
      if (choice !== "Build it now") {
        try {
          ctx.ui.notify(`Contract "${active.name}" is frozen but not built. Type /c:build when you're ready to start it (the frozen spec builds from any session).`, "info");
        } catch {
          /* diagnostics must never break the settle path */
        }
        return;
      }
    }
    armedDispatch.set(key, { name: active.name, generation, direction: pending.direction, here: pending.here });
    try {
      ctx.ui.notify(`Contract: "${active.name}" frozen — starting the build${e.aborted ? " (the freeze landed before the stop)" : ""}.`, "info");
    } catch {
      /* diagnostics must never break the settle path */
    }
    const args = [pending.here ? "--here" : "", pending.direction ?? ""].filter(Boolean).join(" ");
    pi.sendUserMessage(`/c:build ${args}`.trim(), { expandPromptTemplates: true });
  });

  pi.registerTool({
    name: "ct_spec",
    label: "Freeze contract",
    description:
      "Freeze the plan as the contract (the spec the builder builds from, in a fresh session). Only call this when Contract asks you to (the human typed /c:build). The contract's sections are in your planning instructions; 'Done when' lines must each be checkable from outside.",
    parameters: Type.Object({
      name: Type.String({ description: "the change's name: lowercase letters, digits and hyphens" }),
      title: Type.String({ description: "one line" }),
      contract: Type.String({ description: "the full contract markdown, sections as in the contract rules" }),
      repos: Type.Optional(
        Type.Array(
          Type.String({ description: "a sibling repository the change modifies, as ../name, relative to this project" }),
          { description: "sibling repositories the change modifies; the project itself is always included" },
        ),
      ),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const key = sessionKey(ctx);
      if (!planningSessions.has(key)) {
        return {
          content: [{ type: "text", text: "ct_spec is only available while planning in this conversation (/c:plan)." }],
          details: {},
        };
      }
      // One conversation owns planning: a freeze from any other session
      // would overwrite the active contract and snapshot bases underneath it.
      const owner = readPlanningOwner(ctx.cwd);
      if (owner && owner.session !== key) {
        return {
          content: [{ type: "text", text: "Another session owns planning in this project, so this freeze is refused and nothing was frozen. Tell the human: they can take over planning here with /c:plan, or finish in the other session." }],
          details: {},
        };
      }
      // Freezing over a contract that is building would orphan its builder
      // (ownership, bases and guards all follow the active pointer); over a
      // paused or done one it would strand its uncommitted files, which the
      // next freeze would snapshot as pre-existing work outside any contract.
      // Either way the active contract must be finished, committed, or
      // abandoned by the human first. Re-freezing the contract still in
      // planning (the /c:build dispatch) stays allowed.
      const running = readActive(ctx.cwd);
      if (running?.phase === "building") {
        return {
          content: [{ type: "text", text: `A build is already running for "${running.name}". Freezing over it would orphan that builder, so nothing was frozen. The build must finish (ct_done), be committed, or be abandoned (/c:abandon) first.` }],
          details: {},
        };
      }
      if (running?.phase === "paused" || running?.phase === "done") {
        return {
          content: [
            {
              type: "text",
              text: `Contract "${running.name}" is ${running.phase} and has not been committed or abandoned. Freezing over it would strand its files, so nothing was frozen. Tell the human: /c:commit lands it, /c:abandon closes it without committing — then plan the next change.`,
            },
          ],
          details: {},
        };
      }
      const entryGeneration = running ? (readChange(ctx.cwd, running.name)?.specGeneration ?? 0) : 0;
      const name = params.name.trim();
      const title = params.title.trim().slice(0, 200);
      const contract = params.contract;
      if (!title) return { content: [{ type: "text", text: "ct_spec needs a one-line title." }], details: {} };
      if (contract.trim().length < 80) {
        return { content: [{ type: "text", text: "That contract is too short to build from. Write the full sections (Goal, Decisions, Out of scope, Done when, Pointers, Facts)." }], details: {} };
      }
      const overflow = doneWhenOverflow(contract);
      if (overflow) {
        return { content: [{ type: "text", text: overflow }], details: {} };
      }
      const doneWhen = doneWhenItems(contract);
      if (doneWhen.length === 0) {
        return {
          content: [{ type: "text", text: "That contract has no ## Done when lines. Add at least one observable behaviour line (given X, doing Y produces Z) — with none, the gate has nothing to prove." }],
          details: {},
        };
      }
      try {
        changeDir(ctx.cwd, name);
      } catch (err) {
        return { content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }], details: {} };
      }
      // No directory is created yet: a refused freeze leaves nothing behind
      // (writeContract creates the change folder when the freeze lands).
      const siblings = [...new Set((params.repos ?? []).map((r) => r.trim()))];
      for (const rel of siblings) {
        if (!isSiblingRel(rel)) {
          return { content: [{ type: "text", text: `Repository "${rel}" must be a plain sibling as ../name, relative to this project.` }], details: {} };
        }
        const problem = await repoProblem(resolveRepos(ctx.cwd, [rel])[1].root);
        if (problem) {
          return { content: [{ type: "text", text: `Repository ${rel} cannot be a contract repository: ${problem}. Name only sibling repository roots the change will modify.` }], details: {} };
        }
      }
      const baseShas: Record<string, string | null> = {};
      const dirtyNotes: string[] = [];
      const dirtyAtFreeze: string[] = [];
      for (const repo of resolveRepos(ctx.cwd, siblings)) {
        let base: Awaited<ReturnType<typeof freezeBase>>;
        try {
          base = await freezeBase(repo.root);
        } catch (err) {
          return {
            content: [
              {
                type: "text",
                text: `Nothing was frozen: Contract could not snapshot ${repo.rel === "." ? "this repository" : repo.rel} as the contract base (${err instanceof Error ? err.message : String(err)}). Basing the contract on HEAD instead would count the human's uncommitted work as this contract's changes. Say so, fix the git problem, then freeze again.`,
              },
            ],
            details: {},
          };
        }
        baseShas[repo.rel] = base.sha;
        if (base.dirtyFiles.length > 0) {
          dirtyNotes.push(
            `${repo.rel}: ${base.dirtyFiles.slice(0, 10).join(", ")}${base.dirtyFiles.length > 10 ? ` and ${base.dirtyFiles.length - 10} more` : ""}`,
          );
          for (const file of base.dirtyFiles) dirtyAtFreeze.push(shownRepoPath(repo.rel, file));
        }
      }
      // The snapshot loop awaits per repository; ownership or the active
      // record may have moved underneath (a takeover plus a successor
      // freeze landing first). Re-prove both before writing anything —
      // the write block below is synchronous, so this closes the race.
      const ownerNow = readPlanningOwner(ctx.cwd);
      if (ownerNow && ownerNow.session !== key) {
        return {
          content: [{ type: "text", text: "Another session owns planning in this project now, so this freeze was refused and nothing was overwritten. Tell the human: they can take over planning here with /c:plan, or finish in the other session." }],
          details: {},
        };
      }
      const activeNow = readActive(ctx.cwd);
      const activeMoved =
        (running === undefined) !== (activeNow === undefined) ||
        (running !== undefined &&
          activeNow !== undefined &&
          (activeNow.name !== running.name ||
            activeNow.phase !== running.phase ||
            (readChange(ctx.cwd, activeNow.name)?.specGeneration ?? 0) !== entryGeneration));
      if (activeMoved) {
        return {
          content: [{ type: "text", text: "The active contract changed while Contract was snapshotting the bases (another freeze landed first), so this freeze was refused and nothing was overwritten. Tell the human what happened; re-freeze from the owning planning session." }],
          details: {},
        };
      }
      const baseSha = baseShas["."] ?? null;
      // The whole write block under the state lock, with the ownership
      // and active-record re-proofs *inside* it: the pre-lock re-proofs
      // above are only a fast path — a successor freeze completing
      // between them and lock entry must refuse this freeze, not be
      // overwritten by it.
      let refusedInside: string | undefined;
      let staleRefs: { root: string; shas: string[] }[] = [];
      withStateLockSync(ctx.cwd, () => {
      const ownerLocked = readPlanningOwner(ctx.cwd);
      if (ownerLocked && ownerLocked.session !== key) {
        refusedInside = "Another session owns planning in this project now, so this freeze was refused and nothing was overwritten. Tell the human: they can take over planning here with /c:plan, or finish in the other session.";
        return;
      }
      const activeLocked = readActive(ctx.cwd);
      const lockedMoved =
        (running === undefined) !== (activeLocked === undefined) ||
        (running !== undefined &&
          activeLocked !== undefined &&
          (activeLocked.name !== running.name ||
            activeLocked.phase !== running.phase ||
            (readChange(ctx.cwd, activeLocked.name)?.specGeneration ?? 0) !== entryGeneration));
      if (lockedMoved) {
        refusedInside = "The active contract changed while Contract was snapshotting the bases (another freeze landed first), so this freeze was refused and nothing was overwritten. Tell the human what happened; re-freeze from the owning planning session.";
        return;
      }
      const previous = readChange(ctx.cwd, name);
      // Base-anchor refs this freeze replaces: only the predecessor's own
      // SHAs are dropped, never every `refs/contract/base-*` in the repo.
      // A sibling shared with another project can carry that project's
      // live contract anchors; sweeping the namespace deleted them.
      const oldBases = new Map<string, Set<string>>();
      const collectOld = (state: { baseSha?: string | null; baseShas?: Record<string, string | null> } | undefined): void => {
        if (!state) return;
        const add = (rel: string, sha: string | null | undefined) => {
          if (typeof sha !== "string" || !/^[0-9a-f]{7,40}$/.test(sha)) return;
          const set = oldBases.get(rel) ?? new Set<string>();
          set.add(sha);
          oldBases.set(rel, set);
        };
        for (const [rel, sha] of Object.entries(state.baseShas ?? {})) add(rel, sha);
        add(".", state.baseSha);
      };
      collectOld(previous);
      collectOld(activeLocked);
      if (running && running.name !== name) collectOld(readChange(ctx.cwd, running.name));
      const oldRoots = new Map(resolveRepos(ctx.cwd, [...oldBases.keys()].filter((rel) => rel !== ".")).map((r) => [r.rel, r.root]));
      for (const [rel, shas] of oldBases) {
        const root = rel === "." ? ctx.cwd : oldRoots.get(rel);
        if (!root) continue;
        const keep = baseShas[rel] ?? null;
        const stale = [...shas].filter((sha) => sha !== keep);
        if (stale.length > 0) staleRefs.push({ root, shas: stale });
      }
      writeContract(ctx.cwd, name, contract);
      writeChange(ctx.cwd, {
        name,
        title,
        specReady: true,
        specGeneration: (previous?.specGeneration ?? 0) + 1,
        frozenBy: key,
        baseSha,
        baseShas,
        repos: siblings,
        // Fresh build evidence every freeze: a same-name predecessor's
        // attempts/tests/assumptions belong to a dead contract (phase
        // planning is unreachable after any build ran).
        attempts: 0,
        bestFailures: null,
        tests: [],
        assumptions: [],
        dirtyAtFreeze: dirtyAtFreeze.slice(0, 50),
        createdAt: previous?.createdAt ?? Date.now(),
      });
      writeActive(ctx.cwd, { name, phase: "planning", baseSha, baseShas, repos: siblings, createdAt: previous?.createdAt ?? Date.now() });
      // A fresh freeze starts with no verdict: the previous incarnation's
      // gate.json (same name, earlier terms) must not be read as this one's.
      removeGate(ctx.cwd, name);
      // Instrument approvals belong to the frozen terms too: a re-freeze
      // resets them, so no earlier approval rides new terms.
      try {
        fs.rmSync(instrumentsPath(ctx.cwd, name), { force: true });
      } catch {
        /* already gone */
      }
      });
      if (refusedInside) {
        return { content: [{ type: "text", text: refusedInside }], details: {} };
      }
      // Persist the cleared intent through the same entry writer restore
      // trusts — a memory-only clear resurrects on restart.
      planningNewTopic.delete(key);
      try {
        pi.appendEntry(PLANNING_ENTRY, { on: true, newTopic: false });
      } catch {
        /* in-memory only this session */
      }
      for (const stale of staleRefs) await deleteBaseRefs(stale.root, stale.shas);
      const wasPending = pendingFreeze.has(key);
      const text = `Contract "${name}" frozen (${doneWhen.length} done-when behaviours). ${
        wasPending
          ? "The human already gave the go signal; the build starts when this turn settles."
          : "The human ends planning by typing /c:build; say so in one line."
      }${
        dirtyNotes.length > 0
          ? `\n\nUncommitted changes already in the tree were snapshotted into the base (they are not part of this contract's changes): ${dirtyNotes.join("; ")}. Name them to the human.`
          : ""
      }`;
      return { content: [{ type: "text", text }], details: { name } };
    },
  });
}
