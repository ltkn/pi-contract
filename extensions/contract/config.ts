/**
 * `.pi/contract/config.json`: the few knobs Contract has. Unknown keys are
 * named back to the human through `notes`, never silently ignored.
 */
import fs from "node:fs";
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
  /** Run unattended execution (ct_try, gate scripts) without a proven OS sandbox. Off: refused by name instead of text-judged. */
  allowUnsandboxed: boolean;
  /** Let gate commands reach the network (loopback always allowed). Off: outbound network is denied in the sandbox. */
  gateNetwork: boolean;
  /** Extra environment variable names passed through to gate commands beyond the allowlist (e.g. a test database URL). */
  gateEnv: string[];
  /** Sibling repositories Contract may include (ct_try copies, planning measures). */
  workspace: string[];
  commands: CommandOverrides;
  extra: { plan?: string; build?: string };
}

export const DEFAULT_CONFIG: Config = {
  maxAttempts: 3,
  trySteps: 25,
  exploreSteps: 20,
  gateTimeoutSec: 1_800,
  gateDeadlineSec: 3_600,
  allowUnsandboxed: false,
  gateNetwork: false,
  gateEnv: [],
  workspace: [],
  commands: {},
  extra: {},
};

export function configPath(cwd: string): string {
  return path.join(stateRoot(cwd), "config.json");
}

export function readConfig(cwd: string): { config: Config; notes: string[] } {
  const notes: string[] = [];
  let text: string;
  try {
    text = fs.readFileSync(configPath(cwd), "utf8");
  } catch (err) {
    // No config file at all is the normal case; an unreadable one is named.
    if ((err as { code?: unknown }).code !== "ENOENT") {
      notes.push(`config could not be read (${err instanceof Error ? err.message : String(err)}); using defaults`);
    }
    return { config: { ...DEFAULT_CONFIG }, notes };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    notes.push(`config.json is not valid JSON (${err instanceof Error ? err.message : String(err)}); using defaults`);
    return { config: { ...DEFAULT_CONFIG }, notes };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    notes.push(`config.json must contain a JSON object; using defaults`);
    return { config: { ...DEFAULT_CONFIG }, notes };
  }
  const raw = parsed as Record<string, unknown>;
  const known = new Set(["maxAttempts", "trySteps", "exploreSteps", "gateTimeoutSec", "gateDeadlineSec", "allowUnsandboxed", "gateNetwork", "gateEnv", "workspace", "commands", "extra"]);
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
  const bool = (key: string, fallback: boolean): boolean => {
    const value = raw[key];
    if (value === undefined) return fallback;
    if (typeof value !== "boolean") {
      notes.push(`config "${key}" must be true or false; using ${fallback}`);
      return fallback;
    }
    return value;
  };
  const gateEnv: string[] = [];
  if (Array.isArray(raw.gateEnv)) {
    for (const entry of raw.gateEnv) {
      if (typeof entry === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(entry)) gateEnv.push(entry);
      else notes.push(`config gateEnv entry ${JSON.stringify(entry)} is not a plain environment variable name and is ignored`);
    }
  } else if (raw.gateEnv !== undefined) {
    notes.push(`config "gateEnv" must be a list of environment variable names`);
  }
  return {
    config: {
      maxAttempts: count("maxAttempts", 1, 10, DEFAULT_CONFIG.maxAttempts),
      allowUnsandboxed: bool("allowUnsandboxed", DEFAULT_CONFIG.allowUnsandboxed),
      gateNetwork: bool("gateNetwork", DEFAULT_CONFIG.gateNetwork),
      gateEnv,
      trySteps: count("trySteps", 1, 100, DEFAULT_CONFIG.trySteps),
      exploreSteps: count("exploreSteps", 1, 100, DEFAULT_CONFIG.exploreSteps),
      gateTimeoutSec: count("gateTimeoutSec", 0, 86_400, DEFAULT_CONFIG.gateTimeoutSec),
      gateDeadlineSec: count("gateDeadlineSec", 0, 86_400, DEFAULT_CONFIG.gateDeadlineSec),
      workspace,
      commands,
      extra,
    },
    notes,
  };
}
