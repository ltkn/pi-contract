/**
 * Contract's on-disk state: `.pi/contract/active.json` plus one folder per
 * change holding `contract.md` (the approved spec), `state.json`, and
 * `gate.json`. Names are validated before they ever become paths.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const STATE_DIR = ".pi/contract";
const KEBAB_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_CHANGE_NAME = 48;

export type Phase = "planning" | "building" | "paused" | "done";

export interface Active {
  name: string;
  phase: Phase;
  builderSession?: string;
  baseSha: string | null;
  /** Per-repository base revisions, keyed by repo path ("." for the project). */
  baseShas?: Record<string, string | null>;
  /** Declared sibling repositories ("../platform-core"), relative to the project. */
  repos?: string[];
  createdAt: number;
}

export interface ChangeState {
  name: string;
  title: string;
  specReady: boolean;
  /** Bumped on every freeze of this contract; a build dispatch arms one exact generation. */
  specGeneration?: number;
  /** Session key of the planner whose freeze produced this generation; a settle dispatch arms only its own session's freeze. */
  frozenBy?: string;
  baseSha: string | null;
  baseShas?: Record<string, string | null>;
  repos: string[];
  attempts: number;
  bestFailures: number | null;
  tests: string[];
  assumptions: string[];
  /** Shown paths already uncommitted at freeze (snapshot base), for the builder's prompt. */
  dirtyAtFreeze?: string[];
  createdAt: number;
}

/** Repo-relative spelling for a sibling path: must be a plain `../name` — one segment, never dot-named. */
export function isSiblingRel(rel: string): boolean {
  if (!rel.startsWith("../")) return false;
  const segment = rel.slice(3);
  return segment.length > 0 && !segment.startsWith(".") && !segment.includes("/") && !/[\\\s]/.test(segment);
}

/** The contract's repositories: the project (".") plus each declared sibling, resolved. */
export function resolveRepos(cwd: string, siblings: readonly string[] = []): { rel: string; root: string }[] {
  const out = [{ rel: ".", root: cwd }];
  for (const rel of siblings) {
    if (isSiblingRel(rel)) out.push({ rel, root: path.resolve(cwd, rel) });
  }
  return out;
}

/** Display path for a file in a contract repo: plain for the project, `../sib/path` for a sibling. */
export function shownRepoPath(rel: string, file: string): string {
  return rel === "." ? file : `${rel}/${file}`;
}

function localReal(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * `.pi/contract` and everything under it must resolve inside the project.
 * A shipped `.pi -> ../victim/.pi` symlink, or `.pi/contract/changes`
 * (or `changes/<name>`) pointing out, would otherwise make this project
 * read and write another project's Contract state, lock and config — state
 * follows resolution, so containment is asserted at the one derivation
 * seam (`stateRoot`/`changeDir`) over every component of the path, not
 * only its first two.
 */
function assertStateContained(cwd: string, target: string = path.join(cwd, STATE_DIR)): void {
  const realCwd = localReal(cwd);
  const expected = path.join(realCwd, ".pi", "contract");
  const abs = path.resolve(target);
  const rel = path.relative(path.resolve(cwd), abs);
  const outsideProject = !rel || rel.startsWith("..") || path.isAbsolute(rel);
  let current = realCwd;
  const contained = (p: string): boolean =>
    p === expected || p.startsWith(`${expected}${path.sep}`) || expected === p || expected.startsWith(`${p}${path.sep}`);
  if (!outsideProject) {
    for (const part of rel.split(path.sep)) {
      const next = path.join(current, part);
      let stat: fs.Stats | undefined;
      try {
        stat = fs.lstatSync(next);
      } catch {
        stat = undefined;
      }
      let linked = false;
      if (!stat) {
        // Missing component: the rest is lexical; it can only be under
        // the existing prefix, never through a link.
        current = next;
      } else if (stat.isSymbolicLink()) {
        linked = true;
        const link = fs.readlinkSync(next);
        const resolved = path.resolve(path.dirname(next), link);
        try {
          current = fs.realpathSync(resolved);
        } catch {
          current = resolved;
        }
      } else {
        try {
          current = fs.realpathSync(next);
        } catch {
          current = next;
        }
      }
      // A real directory may be an ancestor of `.pi/contract` while the
      // path is being built; a symlink must land inside it, never on an
      // ancestor (`.pi/contract -> ..` would otherwise pass the ancestor
      // check and still escape).
      const inside = current === expected || current.startsWith(`${expected}${path.sep}`);
      if (!contained(current) || (linked && !inside)) {
        throw new Error(
          `Contract state escapes the project: ${abs} resolves to ${current}, outside ${realCwd} — refusing to read or write another project's Contract state (remove the symlink).`,
        );
      }
    }
    return;
  }
  throw new Error(
    `Contract state escapes the project: ${abs} resolves outside ${realCwd} — refusing to read or write another project's Contract state (remove the symlink).`,
  );
}

/** Assert a state file itself (not only its directory) is contained: a symlink at `state.json`, `gate.json`, `audit.jsonl` cannot read/write outside. */
export function assertStateFileContained(cwd: string, file: string): void {
  assertStateContained(cwd, file);
}

export function changeDir(cwd: string, name: string): string {
  if (!KEBAB_NAME.test(name)) {
    throw new Error(`"${name}" is not a valid change name (lowercase letters, digits and single hyphens, kebab-case).`);
  }
  if (name.length > MAX_CHANGE_NAME) {
    throw new Error(`"${name}" is too long for a change name (${name.length} characters; at most ${MAX_CHANGE_NAME}).`);
  }
  const dir = path.join(cwd, STATE_DIR, "changes", name);
  assertStateContained(cwd, dir);
  return dir;
}

export function stateRoot(cwd: string): string {
  assertStateContained(cwd);
  return path.join(cwd, STATE_DIR);
}

function assertStateFileContainedFromPath(file: string): void {
  const marker = `${path.sep}.pi${path.sep}contract${path.sep}`;
  const at = file.indexOf(marker);
  if (at < 0) return;
  assertStateContained(file.slice(0, at), file);
}

function readJson<T>(file: string): T | undefined {
  assertStateFileContainedFromPath(file);
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed as T;
  } catch {
    return undefined;
  }
}

/**
 * The one cross-process state lock: an O_EXCL link claim in the state
 * root (same mechanism as the gate lock). Every state write takes it
 * per-call, and compare-and-swap sections (builder claim, conditional
 * close, freeze) hold it across read+compare+write — previously a
 * non-atomic read-compare-rename two Pi processes could interleave.
 * Reentrant within one process (depth counter): locked sections' writes
 * do not re-acquire.
 */
let stateLockDepth = 0;

function statePidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: unknown }).code === "EPERM";
  }
}

/** The `.pi/contract` dir a state file belongs to (its lock lives there). */
function stateLockDirFor(file: string): string {
  const marker = `${path.sep}.pi${path.sep}contract${path.sep}`;
  const at = file.indexOf(marker);
  return at >= 0 ? file.slice(0, at + marker.length - 1) : path.dirname(file);
}

function acquireStateLock(lockDir: string): () => void {
  fs.mkdirSync(lockDir, { recursive: true });
  const file = path.join(lockDir, "state.lock");
  const token = `${process.pid}.${Math.random().toString(36).slice(2)}`;
  const claim = `${JSON.stringify({ pid: process.pid, token, at: Date.now() })}\n`;
  const deadline = Date.now() + 5_000;
  const waitBrief = (): void => {
    try {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    } catch {
      const end = Date.now() + 10;
      while (Date.now() < end) {
        /* brief spin while another process holds the lock */
      }
    }
  };
  for (;;) {
    const tmp = `${file}.${token}.tmp`;
    try {
      fs.writeFileSync(tmp, claim);
      fs.linkSync(tmp, file);
      fs.rmSync(tmp, { force: true });
      return () => {
        try {
          const current = JSON.parse(fs.readFileSync(file, "utf8")) as { token?: string };
          if (current.token === token) fs.rmSync(file, { force: true });
        } catch {
          /* already gone */
        }
      };
    } catch {
      fs.rmSync(tmp, { force: true });
      let holder: { pid?: number } | undefined;
      try {
        holder = JSON.parse(fs.readFileSync(file, "utf8")) as { pid?: number };
      } catch {
        holder = undefined;
      }
      if (holder && typeof holder.pid === "number" && statePidAlive(holder.pid)) {
        if (Date.now() > deadline) throw new Error(`Contract state is locked by another Contract process (pid ${holder.pid}); if no other session is active, remove ${file}`);
        waitBrief();
        continue;
      }
      // Dead or unreadable holder: stale claim. Steal by atomic rename —
      // exactly one contender's rename lands on the claim that was
      // there — then verify what was renamed. An unconditional delete
      // (the old steal) could remove a *live* claim linked in the
      // window between reading the dead holder and deleting, leaving
      // two holders inside CAS sections. If the renamed claim turns
      // out live, link it straight back (the link only lands if the
      // path is still free) and wait like any other contender.
      const stale = `${file}.stale.${token}`;
      try {
        fs.renameSync(file, stale);
        let stolenPid: number | undefined;
        try {
          stolenPid = (JSON.parse(fs.readFileSync(stale, "utf8")) as { pid?: number }).pid;
        } catch {
          stolenPid = undefined;
        }
        if (typeof stolenPid === "number" && statePidAlive(stolenPid)) {
          try {
            fs.linkSync(stale, file);
          } catch {
            /* path retaken meanwhile: the new holder holds legitimately */
          }
          fs.rmSync(stale, { force: true });
          if (Date.now() > deadline) throw new Error(`Contract state lock at ${file} could not be claimed`);
          waitBrief();
          continue;
        }
        fs.rmSync(stale, { force: true });
      } catch {
        /* another contender stole it first: retry the claim */
      }
      if (Date.now() > deadline) throw new Error(`Contract state lock at ${file} could not be claimed`);
    }
  }
}

/** Run `fn` holding the cross-process state lock (synchronous sections only). */
export function withStateLockSync<T>(cwd: string, fn: () => T): T {
  if (stateLockDepth > 0) return fn();
  const release = acquireStateLock(stateRoot(cwd));
  stateLockDepth++;
  try {
    return fn();
  } finally {
    stateLockDepth--;
    release();
  }
}

/** Write whole, then move into place, so no reader sees half a file. Serialised cross-process by the state lock. */
export function writeJson(file: string, value: unknown): void {
  const write = (): void => {
    assertStateFileContainedFromPath(file);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
    fs.renameSync(tmp, file);
  };
  if (stateLockDepth > 0) {
    write();
    return;
  }
  const release = acquireStateLock(stateLockDirFor(file));
  stateLockDepth++;
  try {
    write();
  } finally {
    stateLockDepth--;
    release();
  }
}

const PHASES: readonly string[] = ["planning", "building", "paused", "done"];

function sanitizeBaseShas(value: unknown): Record<string, string | null> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, string | null> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "string" && /^[0-9a-f]{7,40}$/.test(v)) out[k] = v;
    else if (v === null) out[k] = null;
  }
  return out;
}

export function readActive(cwd: string): Active | undefined {
  const active = readJson<Active>(path.join(stateRoot(cwd), "active.json"));
  // Schema-validated, not cast: an unknown phase or malformed record is
  // no contract (every routing branch then refuses by name) rather than
  // falling through all of them silently.
  if (!active || typeof active.name !== "string" || typeof active.phase !== "string" || !PHASES.includes(active.phase)) return undefined;
  try {
    changeDir(cwd, active.name);
  } catch {
    return undefined;
  }
  return {
    ...active,
    phase: active.phase as Phase,
    baseSha: typeof active.baseSha === "string" && /^[0-9a-f]{7,40}$/.test(active.baseSha) ? active.baseSha : null,
    baseShas: sanitizeBaseShas(active.baseShas),
    repos: Array.isArray(active.repos) ? active.repos.filter((r): r is string => typeof r === "string" && isSiblingRel(r)) : undefined,
    // An ephemeral key is per-process (plan.ts sessionKey fallback, counter
    // resetting every launch): a persisted one must never be honoured by a
    // later process whose first ephemeral session would mint the same key.
    builderSession:
      typeof active.builderSession === "string" && !active.builderSession.startsWith("ephemeral-") ? active.builderSession : undefined,
    createdAt: typeof active.createdAt === "number" && Number.isFinite(active.createdAt) ? active.createdAt : 0,
  };
}

/**
 * Which session owns planning in this project, recorded when `/c:plan`
 * turns planning on and cleared when it turns off. One active contract means
 * one planning conversation may freeze it: a second session taking over is
 * the human's explicit choice, never a silent overwrite of the first's
 * snapshot bases.
 */
export interface PlanningOwner {
  session: string;
  startedAt: number;
}

function planningOwnerPath(cwd: string): string {
  return path.join(stateRoot(cwd), "planning.json");
}

export function readPlanningOwner(cwd: string): PlanningOwner | undefined {
  const owner = readJson<PlanningOwner>(planningOwnerPath(cwd));
  // Ephemeral keys are never persisted identities (see readActive).
  return owner && typeof owner.session === "string" && !owner.session.startsWith("ephemeral-") && typeof owner.startedAt === "number"
    ? owner
    : undefined;
}

export function writePlanningOwner(cwd: string, owner: PlanningOwner): void {
  writeJson(planningOwnerPath(cwd), owner);
}

/** Clear the planning owner, but only if it is still this session's claim — compare and delete in one locked section, so a takeover landing in between is never deleted by the outgoing owner's stale read. */
export function clearPlanningOwner(cwd: string, session: string): void {
  withStateLockSync(cwd, () => {
    if (readPlanningOwner(cwd)?.session !== session) return;
    try {
      fs.rmSync(planningOwnerPath(cwd), { force: true });
    } catch {
      /* already gone */
    }
  });
}

/**
 * Close the active pointer only if it is still the contract the caller
 * set out to close (same name, same spec generation), re-read at the
 * moment of removal. Close paths await subprocesses and dialogs while
 * another session may legally freeze a successor; an unconditional
 * remove after those awaits would delete the successor's pointer.
 * Returns whether this call performed the close.
 */
export function clearActiveIf(cwd: string, name: string, generation: number): boolean {
  // The compare and the removal are one locked section: two processes
  // clearing/closing concurrently cannot both pass the comparison.
  return withStateLockSync(cwd, () => {
    const now = readActive(cwd);
    if (!now || now.name !== name) return false;
    if ((readChange(cwd, name)?.specGeneration ?? 0) !== generation) return false;
    writeActive(cwd, undefined);
    return true;
  });
}

export function writeActive(cwd: string, active: Active | undefined): void {
  const file = path.join(stateRoot(cwd), "active.json");
  if (!active) {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      /* already gone */
    }
    return;
  }
  writeJson(file, active);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

export function readChange(cwd: string, name: string): ChangeState | undefined {
  const state = readJson<ChangeState>(path.join(changeDir(cwd, name), "state.json"));
  if (!state) return undefined;
  return {
    ...state,
    title: typeof state.title === "string" ? state.title : name,
    specReady: state.specReady === true,
    specGeneration: typeof state.specGeneration === "number" && Number.isInteger(state.specGeneration) && state.specGeneration >= 0 ? state.specGeneration : undefined,
    frozenBy:
      typeof state.frozenBy === "string" && !state.frozenBy.startsWith("ephemeral-") ? state.frozenBy : undefined,
    baseSha: typeof state.baseSha === "string" && /^[0-9a-f]{7,40}$/.test(state.baseSha) ? state.baseSha : null,
    baseShas: sanitizeBaseShas(state.baseShas),
    repos: Array.isArray(state.repos) ? state.repos.filter((r): r is string => typeof r === "string" && isSiblingRel(r)) : [],
    attempts: typeof state.attempts === "number" && Number.isInteger(state.attempts) && state.attempts >= 0 ? state.attempts : 0,
    bestFailures: typeof state.bestFailures === "number" && Number.isFinite(state.bestFailures) ? state.bestFailures : null,
    tests: stringList(state.tests),
    assumptions: stringList(state.assumptions),
    dirtyAtFreeze: stringList(state.dirtyAtFreeze),
    createdAt: typeof state.createdAt === "number" && Number.isFinite(state.createdAt) ? state.createdAt : 0,
  };
}

export function writeChange(cwd: string, state: ChangeState): void {
  writeJson(path.join(changeDir(cwd, state.name), "state.json"), state);
}

export function readContract(cwd: string, name: string): string | undefined {
  try {
    const file = path.join(changeDir(cwd, name), "contract.md");
    assertStateFileContained(cwd, file);
    return fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

export function writeContract(cwd: string, name: string, markdown: string): void {
  const dir = changeDir(cwd, name);
  const target = path.join(dir, "contract.md");
  assertStateFileContained(cwd, target);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `contract.md.${process.pid}.tmp`);
  fs.writeFileSync(tmp, markdown.endsWith("\n") ? markdown : `${markdown}\n`);
  fs.renameSync(tmp, target);
}

/** How long spilled answers stay on disk before the one-shot startup sweep reclaims them. */
export const SPILL_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Write a large derived output (a subagent's full answer) under the private
 * `.pi/contract/spill/` directory and return its project-relative path for
 * the model to read. The directory is owner-only, each file is created
 * exclusively (a planted symlink cannot redirect it) with a random suffix and
 * owner-only mode; a failed write returns undefined so the caller keeps its
 * inline excerpt rather than failing.
 */
export function writeSpillFile(cwd: string, label: string, body: string): { file: string; rel: string } | undefined {
  try {
    const safe = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "output";
    const dir = path.join(stateRoot(cwd), "spill");
    assertStateFileContained(cwd, dir);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      /* platform without POSIX modes */
    }
    assertStateFileContained(cwd, dir);
    const content = body.endsWith("\n") ? body : `${body}\n`;
    for (let attempt = 0; attempt < 5; attempt++) {
      const file = path.join(dir, `${safe}-${crypto.randomBytes(6).toString("hex")}.txt`);
      assertStateFileContained(cwd, file);
      let fd: number | undefined;
      let created = false;
      try {
        fd = fs.openSync(file, "wx", 0o600);
        created = true;
        try {
          fs.fchmodSync(fd, 0o600);
        } catch {
          /* platform without POSIX modes */
        }
        fs.writeFileSync(fd, content);
        fs.closeSync(fd);
        fd = undefined;
        return { file, rel: path.relative(cwd, file).split(path.sep).join("/") };
      } catch (err) {
        if (fd !== undefined) {
          try {
            fs.closeSync(fd);
          } catch {
            /* already closed */
          }
        }
        if (created) {
          try {
            fs.rmSync(file, { force: true });
          } catch {
            /* best effort cleanup of our own partial file */
          }
        }
        if ((err as { code?: unknown }).code === "EEXIST") continue;
        throw err;
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * One-shot age sweep for spilled answers: removes regular `.txt` files
 * older than the retention cutoff from a safe owner-only spill directory,
 * never follows or deletes symlinks, and leaves subdirectories alone.
 * Returns how many files were removed; filesystem problems are contained.
 */
export function cleanupSpillFiles(cwd: string, options: { maxAgeMs?: number; now?: number } = {}): number {
  const maxAgeMs = options.maxAgeMs ?? SPILL_RETENTION_MS;
  const cutoff = (options.now ?? Date.now()) - maxAgeMs;
  const posix = process.platform !== "win32";
  let removed = 0;
  try {
    const dir = path.join(stateRoot(cwd), "spill");
    let dirStat: fs.Stats;
    try {
      dirStat = fs.lstatSync(dir);
    } catch {
      return 0;
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return 0;
    assertStateFileContained(cwd, dir);
    if (posix) {
      const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
      if (uid !== undefined && dirStat.uid !== uid) return 0;
      if ((dirStat.mode & 0o022) !== 0) return 0;
    }
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".txt")) continue;
      const file = path.join(dir, name);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(file);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      if (posix) {
        const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
        if (uid !== undefined && stat.uid !== uid) continue;
      }
      if (stat.mtimeMs >= cutoff) continue;
      try {
        fs.rmSync(file, { force: true });
        removed++;
      } catch {
        /* keep sweeping */
      }
    }
  } catch {
    /* cleanup must never fail the caller */
  }
  return removed;
}

/** The most Done-when behaviours a contract may carry (tracked for prompts, the freeze preview and the gate's behaviour count). */
export const DONE_WHEN_MAX_ITEMS = 60;
export const DONE_WHEN_MAX_CHARS = 500;

function parseDoneWhen(contract: string): string[] {
  const lines = contract.split("\n");
  const start = lines.findIndex((line) => /^## Done when\s*$/.test(line));
  if (start < 0) return [];
  const items: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^##\s/.test(line)) break;
    const item = line.replace(/^\s*(?:[-*]|\d+\.)\s+/, "").trim();
    if (item.length > 0) items.push(item);
  }
  return items;
}

/** One-line-per-behaviour checklist entries from a contract's `## Done when` section, capped for prompts and the gate floor. */
export function doneWhenItems(contract: string): string[] {
  return parseDoneWhen(contract)
    .filter((item) => item.length <= DONE_WHEN_MAX_CHARS)
    .slice(0, DONE_WHEN_MAX_ITEMS);
}

/** Why a contract's Done-when list would be silently truncated, or undefined when it fits whole. */
export function doneWhenOverflow(contract: string): string | undefined {
  const items = parseDoneWhen(contract);
  const overLong = items.filter((item) => item.length > DONE_WHEN_MAX_CHARS).length;
  if (items.length <= DONE_WHEN_MAX_ITEMS && overLong === 0) return undefined;
  const parts: string[] = [];
  if (items.length > DONE_WHEN_MAX_ITEMS) parts.push(`${items.length} Done-when lines (at most ${DONE_WHEN_MAX_ITEMS} are tracked)`);
  if (overLong > 0) parts.push(`${overLong} line(s) over ${DONE_WHEN_MAX_CHARS} characters`);
  return `That contract has ${parts.join(" and ")}. Contract tracks at most ${DONE_WHEN_MAX_ITEMS} Done-when lines of at most ${DONE_WHEN_MAX_CHARS} characters each (the builder reads the full contract; the freeze confirmation previews the first 12 lines). Merge or shorten the lines, then freeze again.`;
}
