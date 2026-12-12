/**
 * Contract's on-disk state: `.pi/contract/active.json` plus one folder per
 * change holding `contract.md` (the approved spec), `state.json`, and
 * `gate.json`. Names are validated before they ever become paths.
 */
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

export function changeDir(cwd: string, name: string): string {
  if (!KEBAB_NAME.test(name) || name.length > MAX_CHANGE_NAME) {
    throw new Error(`"${name}" is not a valid change name (lowercase letters, digits, hyphens).`);
  }
  return path.join(cwd, STATE_DIR, "changes", name);
}

export function stateRoot(cwd: string): string {
  return path.join(cwd, STATE_DIR);
}

function readJson<T>(file: string): T | undefined {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed as T;
  } catch {
    return undefined;
  }
}

/** Write whole, then move into place, so no reader sees half a file. */
export function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

export function readActive(cwd: string): Active | undefined {
  const active = readJson<Active>(path.join(stateRoot(cwd), "active.json"));
  if (!active || typeof active.name !== "string" || typeof active.phase !== "string") return undefined;
  try {
    changeDir(cwd, active.name);
  } catch {
    return undefined;
  }
  return active;
}

/**
 * Which session owns planning in this project, recorded when `/contract:plan`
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
  return owner && typeof owner.session === "string" && typeof owner.startedAt === "number" ? owner : undefined;
}

export function writePlanningOwner(cwd: string, owner: PlanningOwner): void {
  writeJson(planningOwnerPath(cwd), owner);
}

/** Clear the planning owner, but only if it is still this session's claim. */
export function clearPlanningOwner(cwd: string, session: string): void {
  if (readPlanningOwner(cwd)?.session !== session) return;
  try {
    fs.rmSync(planningOwnerPath(cwd), { force: true });
  } catch {
    /* already gone */
  }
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

export function readChange(cwd: string, name: string): ChangeState | undefined {
  const state = readJson<ChangeState>(path.join(changeDir(cwd, name), "state.json"));
  if (!state) return undefined;
  return { ...state, repos: Array.isArray(state.repos) ? state.repos.filter(isSiblingRel) : [] };
}

export function writeChange(cwd: string, state: ChangeState): void {
  writeJson(path.join(changeDir(cwd, state.name), "state.json"), state);
}

export function readContract(cwd: string, name: string): string | undefined {
  try {
    return fs.readFileSync(path.join(changeDir(cwd, name), "contract.md"), "utf8");
  } catch {
    return undefined;
  }
}

export function writeContract(cwd: string, name: string, markdown: string): void {
  const dir = changeDir(cwd, name);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `contract.md.${process.pid}.tmp`);
  fs.writeFileSync(tmp, markdown.endsWith("\n") ? markdown : `${markdown}\n`);
  fs.renameSync(tmp, path.join(dir, "contract.md"));
}

/** The most Done-when behaviours a contract may carry; past the caps the builder prompt and gate would silently drop lines, so freeze refuses instead. */
export const DONE_WHEN_MAX_ITEMS = 30;
export const DONE_WHEN_MAX_CHARS = 300;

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
  return `That contract has ${parts.join(" and ")}, and anything past the caps would silently never reach the builder or the gate. Merge behaviours into at most ${DONE_WHEN_MAX_ITEMS} lines of at most ${DONE_WHEN_MAX_CHARS} characters each, then freeze again.`;
}
