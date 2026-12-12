/**
 * `.pi/contract/config.json`: the few knobs Contract has. Unknown keys are
 * named back to the human through `notes`, never silently ignored.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isSiblingRel, stateRoot } from "./state.ts";
import type { CommandOverrides } from "./stack.ts";

export interface Config {
  maxAttempts: number;
  trySteps: number;
  exploreSteps: number;
  gateTimeoutSec: number;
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
  const known = new Set(["maxAttempts", "trySteps", "exploreSteps", "gateTimeoutSec", "workspace", "commands", "extra"]);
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
        // raw copy error deep inside ct_try.
        const root = path.resolve(cwd, entry);
        let problem: string | undefined;
        try {
          fs.statSync(root);
        } catch {
          problem = `${root} does not exist`;
        }
        if (!problem) {
          try {
            const inside = execFileSync("git", ["-C", root, "rev-parse", "--is-inside-work-tree"], {
              encoding: "utf8",
              timeout: 5_000,
              stdio: ["ignore", "pipe", "ignore"],
            });
            if (inside.trim() !== "true") problem = `${root} is not a git work tree`;
          } catch {
            problem = `${root} is not a git work tree`;
          }
        }
        if (problem) notes.push(`config workspace entry "${entry}" (${problem}) — ct_try will refuse with this named until it is fixed`);
      } else notes.push(`config workspace entry ${JSON.stringify(entry)} is not a plain "../name" sibling and is ignored`);
    }
  } else if (raw.workspace !== undefined) {
    notes.push(`config "workspace" must be a list of "../name" siblings`);
  }
  return {
    config: {
      maxAttempts: count("maxAttempts", 1, 10, DEFAULT_CONFIG.maxAttempts),
      trySteps: count("trySteps", 1, 100, DEFAULT_CONFIG.trySteps),
      exploreSteps: count("exploreSteps", 1, 100, DEFAULT_CONFIG.exploreSteps),
      gateTimeoutSec: count("gateTimeoutSec", 0, 86_400, DEFAULT_CONFIG.gateTimeoutSec),
      workspace,
      commands,
      extra,
    },
    notes,
  };
}
