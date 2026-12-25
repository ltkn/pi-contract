/**
 * `.pi/contract/config.json`: the few knobs Contract has. Unknown keys are
 * named back to the human through `notes`, never silently ignored.
 *
 * Trust split: execution/security keys (`gateEnv`, `commands`, `extra`,
 * `workspace`) decide what code runs, with which secrets, and what text
 * enters the prompts, and effort keys (`gateTimeoutSec`, `gateDeadlineSec`,
 * `subagentTimeoutSec`, `compactAt`, `subagentModel`, `subagentThinking`,
 * step budgets, `maxAttempts`) govern judge/subagent cost — so a
 * config file the *repository ships* (tracked in git, delivered by clone)
 * cannot grant them. Those keys are honored from the user-level
 * `~/.pi/contract/config.json` and from an untracked local config (the
 * normal gitignored user file); in a tracked config they are refused by
 * name. The judge's rules are never the judged repo's to write.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { repoRootProblem } from "./git.ts";
import { isSiblingRel, stateRoot } from "./state.ts";
import type { CommandOverrides } from "./stack.ts";

export interface Config {
  maxAttempts: number;
  trySteps: number;
  exploreSteps: number;
  gateTimeoutSec: number;
  /** Aggregate wall-clock budget for one whole gate run (0 = none). Per-command timeouts still apply within it. */
  gateDeadlineSec: number;
  /** Wall-clock budget for one ct_try/ct_explore run (0 = none, step budget only). A hung model call or shell otherwise holds the asking turn until Esc. */
  subagentTimeoutSec: number;
  /** Compact a long Contract session at this share of its context window (0.1–0.95). */
  compactAt: number;
  /** Model for ct_try/ct_explore, "provider/modelId"; empty uses the asking session's model. */
  subagentModel: string;
  /** Thinking level for ct_try/ct_explore. */
  subagentThinking: SubagentThinkingLevel;
  /** Extra environment variable names passed through to gate commands beyond the allowlist (e.g. a test database URL). */
  gateEnv: string[];
  /** Sibling repositories Contract may include (ct_try copies, planning measures). */
  workspace: string[];
  commands: CommandOverrides;
  extra: { plan?: string; build?: string };
}

export const SUBAGENT_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type SubagentThinkingLevel = (typeof SUBAGENT_THINKING_LEVELS)[number];

export const DEFAULT_CONFIG: Config = {
  maxAttempts: 3,
  trySteps: 25,
  exploreSteps: 20,
  gateTimeoutSec: 1_800,
  gateDeadlineSec: 3_600,
  subagentTimeoutSec: 600,
  compactAt: 0.7,
  subagentModel: "",
  subagentThinking: "off",
  gateEnv: [],
  workspace: [],
  commands: {},
  extra: {},
};

export function configPath(cwd: string): string {
  return path.join(stateRoot(cwd), "config.json");
}

/** The user-level config: the one place security keys are honored from any file's provenance. */
export function userConfigPath(): string {
  return path.join(os.homedir(), ".pi", "contract", "config.json");
}

// Execution/effort keys: a repo-shipped (tracked or submodule-delivered)
// config may not grant secrets/commands/prompts/siblings, and may not weaken
// the judge's bounds either (timeouts off, step budgets inflated) — a tracked
// config therefore moves nothing at all, and says so by name per key.
const SECURITY_KEYS = [
  "gateEnv",
  "commands",
  "extra",
  "workspace",
  "gateTimeoutSec",
  "gateDeadlineSec",
  "subagentTimeoutSec",
  "compactAt",
  "subagentModel",
  "subagentThinking",
  "trySteps",
  "exploreSteps",
  "maxAttempts",
] as const;

const trackedCache = new Map<string, { stamp: string; tracked: boolean }>();

/** Index stamp for cache invalidation: tracking changes when the index does (e.g. `git rm --cached`), without touching the config file. */
function gitIndexStamp(cwd: string): string {
  try {
    const dotgit = path.join(cwd, ".git");
    const st = fs.statSync(dotgit);
    let indexPath: string;
    if (st.isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotgit, "utf8"));
      if (!m) return "noidx";
      indexPath = path.join(path.resolve(cwd, m[1].trim()), "index");
    } else {
      indexPath = path.join(dotgit, "index");
    }
    const ist = fs.statSync(indexPath);
    return `${ist.mtimeMs}:${ist.size}`;
  } catch {
    return "noidx";
  }
}

/**
 * Whether the repo config's bytes were delivered by the repository (tracked,
 * or under a gitlink/symlink ancestor — the `.pi`-as-submodule shape, where
 * the superproject index never names the config path) rather than the
 * human's untracked local file. Fail-closed provenance: only a clean
 * "did not match" pathspec miss proves untracked; any git error (timeout,
 * dubious ownership, corrupt index) reads as shipped.
 */
function repoConfigTracked(cwd: string): boolean {
  const file = configPath(cwd);
  let stamp: string;
  try {
    const st = fs.statSync(file);
    stamp = `${st.mtimeMs}:${st.size}|${gitIndexStamp(cwd)}`;
  } catch {
    return false;
  }
  const hit = trackedCache.get(cwd);
  if (hit && hit.stamp === stamp) return hit.tracked;
  let tracked = false;
  try {
    // Ancestor provenance: a symlink or gitlink anywhere from the worktree
    // root down to the file means the repo delivered these bytes, whatever
    // the superproject index says about the leaf path.
    let cur = cwd;
    for (const part of [".pi", "contract", "config.json"]) {
      cur = path.join(cur, part);
      try {
        if (fs.lstatSync(cur).isSymbolicLink()) tracked = true;
      } catch {
        /* absent component: loop still judges the parent gitlink below */
      }
      if (tracked) break;
      const rel = path.relative(cwd, cur);
      const stage = spawnSync("git", ["-C", cwd, "ls-files", "--stage", "--", rel], {
        encoding: "utf8",
        timeout: 5_000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      if (stage.status !== 0) {
        // Not a git repository at all: nothing here was clone-delivered.
        if (/not a git repository/i.test(String(stage.stderr ?? ""))) break;
        tracked = true; // git could not answer: fail closed
        break;
      }
      const out = String(stage.stdout ?? "");
      if (/^160000\s/.test(out)) tracked = true; // gitlink ancestor (e.g. .pi submodule)
      else if (part === "config.json" && out.trim().length > 0) tracked = true; // the file itself is indexed
    }
  } catch {
    tracked = true;
  }
  trackedCache.set(cwd, { stamp, tracked });
  return tracked;
}

function parseConfigFile(file: string, label: string, notes: string[]): Record<string, unknown> | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    // No config file at all is the normal case; an unreadable one is named.
    if ((err as { code?: unknown }).code !== "ENOENT") {
      notes.push(`${label} could not be read (${err instanceof Error ? err.message : String(err)}); ignoring it`);
    }
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    notes.push(`${label} is not valid JSON (${err instanceof Error ? err.message : String(err)}); ignoring it`);
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    notes.push(`${label} must contain a JSON object; ignoring it`);
    return undefined;
  }
  return parsed as Record<string, unknown>;
}

export function readConfig(cwd: string): { config: Config; notes: string[] } {
  const notes: string[] = [];
  const userRaw = parseConfigFile(userConfigPath(), "user config (~/.pi/contract/config.json)", notes);
  const repoRaw = parseConfigFile(configPath(cwd), "config.json", notes);
  // Layering: user config is the base; the repo config overrides it —
  // except security keys in a *repo-delivered* (tracked/gitlink/symlink)
  // config, which are refused by name (see the trust split above).
  // Null-prototype merge target + explicit dangerous-key refusal: a
  // "__proto__" key assigned onto a plain object would replace its
  // prototype and smuggle every security key past the name checks below
  // (verified: tracked {"__proto__":{commands,…}} landed all three).
  const raw: Record<string, unknown> = Object.assign(Object.create(null), userRaw ?? {});
  if (repoRaw) {
    const tracked = repoConfigTracked(cwd);
    for (const [key, value] of Object.entries(repoRaw)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") {
        notes.push(`config key "${key}" in .pi/contract/config.json is refused — it is not a Contract setting`);
        continue;
      }
      if (tracked && (SECURITY_KEYS as readonly string[]).includes(key)) {
        notes.push(
          `config "${key}" in the tracked .pi/contract/config.json is ignored — a repo-shipped config cannot grant execution, secrets, network, or prompt text, or weaken gate bounds; put it in ~/.pi/contract/config.json or untrack the file (git rm --cached .pi/contract/config.json)`,
        );
        continue;
      }
      raw[key] = value;
    }
  }
  const known = new Set([
    "maxAttempts",
    "trySteps",
    "exploreSteps",
    "gateTimeoutSec",
    "gateDeadlineSec",
    "subagentTimeoutSec",
    "compactAt",
    "subagentModel",
    "subagentThinking",
    "gateEnv",
    "workspace",
    "commands",
    "extra",
  ]);
  for (const key of Object.keys(raw)) {
    if (!known.has(key)) notes.push(`config key "${key}" is not known to Contract and is ignored`);
  }
  const count = (key: string, min: number, max: number, fallback: number): number => {
    const value = raw[key];
    if (value === undefined) return fallback;
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
      notes.push(`config "${key}" must be a whole number between ${min} and ${max}; using ${fallback}`);
      return fallback;
    }
    return value;
  };
  const commands: CommandOverrides = {};
  if (raw.commands && typeof raw.commands === "object" && !Array.isArray(raw.commands)) {
    for (const [key, value] of Object.entries(raw.commands as Record<string, unknown>)) {
      if (key !== "format" && key !== "build" && key !== "test" && key !== "lint") {
        notes.push(`config commands key "${key}" is not known (format, build, test, lint)`);
      } else if (typeof value === "string" && value.length > 0) {
        commands[key] = value;
      } else if (value === null) {
        commands[key] = null;
      } else {
        notes.push(`config commands.${key} must be a command string or null`);
      }
    }
  } else if (raw.commands !== undefined) {
    notes.push(`config "commands" must be an object`);
  }
  const extra: Config["extra"] = {};
  if (raw.extra && typeof raw.extra === "object" && !Array.isArray(raw.extra)) {
    for (const key of Object.keys(raw.extra as Record<string, unknown>)) {
      if (key !== "plan" && key !== "build") notes.push(`config extra key "${key}" is not known (plan, build)`);
    }
    for (const key of ["plan", "build"] as const) {
      const value = (raw.extra as Record<string, unknown>)[key];
      if (typeof value === "string" && value.trim()) {
        const trimmed = value.trim();
        if (trimmed.length > 4_000) notes.push(`config extra.${key} is longer than 4000 characters; only the first 4000 are used — shorten it`);
        extra[key] = trimmed.slice(0, 4_000);
      } else if (value !== undefined) notes.push(`config extra.${key} must be a string`);
    }
  } else if (raw.extra !== undefined) {
    notes.push(`config "extra" must be an object`);
  }
  const workspace: string[] = [];
  if (Array.isArray(raw.workspace)) {
    for (const entry of raw.workspace) {
      if (typeof entry === "string" && isSiblingRel(entry)) {
        workspace.push(entry);
        // Name a sibling that cannot be copied/measured, at config-read
        // time (notes surface at session start and on refresh), not as a
        // raw copy error deep inside ct_try. The one root predicate.
        const root = path.resolve(cwd, entry);
        const problem = repoRootProblem(root);
        if (problem) notes.push(`config workspace entry "${entry}" (${problem}) — ct_try will refuse with this named until it is fixed`);
      } else notes.push(`config workspace entry ${JSON.stringify(entry)} is not a plain "../name" sibling and is ignored`);
    }
  } else if (raw.workspace !== undefined) {
    notes.push(`config "workspace" must be a list of "../name" siblings`);
  }
  const gateEnv: string[] = [];
  if (Array.isArray(raw.gateEnv)) {
    for (const entry of raw.gateEnv) {
      if (typeof entry === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(entry)) gateEnv.push(entry);
      else notes.push(`config gateEnv entry ${JSON.stringify(entry)} is not a plain environment variable name and is ignored`);
    }
  } else if (raw.gateEnv !== undefined) {
    notes.push(`config "gateEnv" must be a list of environment variable names`);
  }
  let compactAt = DEFAULT_CONFIG.compactAt;
  if (raw.compactAt !== undefined) {
    if (typeof raw.compactAt !== "number" || !Number.isFinite(raw.compactAt) || raw.compactAt < 0.1 || raw.compactAt > 0.95) {
      notes.push(`config "compactAt" must be a number between 0.1 and 0.95 (share of the context window); using ${DEFAULT_CONFIG.compactAt}`);
    } else compactAt = raw.compactAt;
  }
  let subagentModel = DEFAULT_CONFIG.subagentModel;
  if (raw.subagentModel !== undefined) {
    if (typeof raw.subagentModel === "string") {
      const trimmed = raw.subagentModel.trim();
      if (trimmed && !/^[^/\s]+\/.+$/.test(trimmed)) {
        notes.push(`config "subagentModel" must be "provider/model" (e.g. "anthropic/claude-haiku-4-5"); using the asking session's model`);
      } else subagentModel = trimmed;
    } else {
      notes.push(`config "subagentModel" must be a "provider/model" string; using the asking session's model`);
    }
  }
  let subagentThinking: SubagentThinkingLevel = DEFAULT_CONFIG.subagentThinking;
  if (raw.subagentThinking !== undefined) {
    if (typeof raw.subagentThinking === "string" && (SUBAGENT_THINKING_LEVELS as readonly string[]).includes(raw.subagentThinking)) {
      subagentThinking = raw.subagentThinking as SubagentThinkingLevel;
    } else {
      notes.push(`config "subagentThinking" must be one of ${SUBAGENT_THINKING_LEVELS.join(", ")}; using ${DEFAULT_CONFIG.subagentThinking}`);
    }
  }
  return {
    config: {
      maxAttempts: count("maxAttempts", 1, 10, DEFAULT_CONFIG.maxAttempts),
      gateEnv,
      trySteps: count("trySteps", 1, 100, DEFAULT_CONFIG.trySteps),
      exploreSteps: count("exploreSteps", 1, 100, DEFAULT_CONFIG.exploreSteps),
      gateTimeoutSec: count("gateTimeoutSec", 0, 86_400, DEFAULT_CONFIG.gateTimeoutSec),
      gateDeadlineSec: count("gateDeadlineSec", 0, 86_400, DEFAULT_CONFIG.gateDeadlineSec),
      subagentTimeoutSec: count("subagentTimeoutSec", 0, 86_400, DEFAULT_CONFIG.subagentTimeoutSec),
      compactAt,
      subagentModel,
      subagentThinking,
      workspace,
      commands,
      extra,
    },
    notes,
  };
}
