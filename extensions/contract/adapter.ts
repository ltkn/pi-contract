/**
 * The project adapter: one explicit file, `contract.adapter.json` at a
 * repository root, declares what Contract would otherwise guess from
 * filenames and manifests — the stacks and their commands, which paths are
 * harness/support files, which are measurement instruments, and how each
 * stack emits a structured test report. Explicit beats heuristic: when an
 * adapter is present the gate uses exactly these declarations (no
 * auto-detection, no name patterns); without one the legacy starter
 * detection remains for compatibility.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readAt } from "./git.ts";
import type { StackCommands } from "./stack.ts";

export type AdapterReportFormat = "junit" | "json" | "vitest-json" | "jest-json";

export interface AdapterReport {
  format: AdapterReportFormat;
  /** Path relative to the repository root where the test command writes the report; also passed as CONTRACT_REPORT. */
  path: string;
}

export interface AdapterStack {
  kind: string;
  label: string;
  commands: StackCommands;
  /** Glob patterns (repo-relative) of test files owned by this stack. */
  tests?: string[];
  /** Structured report emitted by this stack's test command; absent means fail-before cannot prove this stack. */
  report?: AdapterReport;
}

export interface Adapter {
  stacks: AdapterStack[];
  /** Glob patterns of runner/harness/support files tested code loads. */
  harness: string[];
  /** Glob patterns of measurement instruments (runner/build configs, manifests, lockfiles). */
  instruments: string[];
}

export const ADAPTER_FILE = "contract.adapter.json";

export function adapterPath(root: string): string {
  return path.join(root, ADAPTER_FILE);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function validRelPath(value: string): boolean {
  if (!value || /[\0-\x1f]/.test(value) || value.startsWith("/") || value.startsWith("\\") || /^[A-Za-z]:/.test(value)) return false;
  const parts = value.split(/[\\/]/);
  return parts.every((p) => p !== ".." && p !== "") && value !== ".";
}

function parseCommands(value: unknown, where: string): { commands?: StackCommands; error?: string } {
  if (!isPlainObject(value)) return { error: `${where}.commands must be an object` };
  const commands: StackCommands = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key !== "format" && key !== "build" && key !== "test" && key !== "lint") {
      return { error: `${where}.commands key "${key}" is not known (format, build, test, lint)` };
    }
    if (typeof entry === "string" && entry.trim()) commands[key] = entry.trim();
    else return { error: `${where}.commands.${key} must be a non-empty string` };
  }
  return { commands };
}

function parseReport(value: unknown, where: string): { report?: AdapterReport; error?: string } {
  if (!isPlainObject(value)) return { error: `${where}.report must be an object` };
  const format = value.format;
  if (format !== "junit" && format !== "json" && format !== "vitest-json" && format !== "jest-json") {
    return { error: `${where}.report.format must be junit, json, vitest-json or jest-json` };
  }
  const reportPath = value.path;
  if (typeof reportPath !== "string" || !validRelPath(reportPath)) {
    return { error: `${where}.report.path must be a relative path inside the repository` };
  }
  return { report: { format, path: reportPath }, };
}

export interface LoadedAdapter {
  adapter?: Adapter;
  /** The adapter file's bytes hash, part of proof keys so changed declarations invalidate proofs. */
  hash?: string;
  error?: string;
}

export function loadAdapter(root: string): LoadedAdapter {
  let text: string;
  try {
    text = fs.readFileSync(adapterPath(root), "utf8");
  } catch (err) {
    if ((err as { code?: unknown }).code === "ENOENT") return {};
    return { error: `adapter file could not be read (${err instanceof Error ? err.message : String(err)})` };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return { error: `adapter file is not valid JSON (${err instanceof Error ? err.message : String(err)})` };
  }
  if (!isPlainObject(raw)) return { error: "adapter file must contain a JSON object" };
  const known = new Set(["stacks", "harness", "instruments"]);
  for (const key of Object.keys(raw)) {
    if (!known.has(key)) return { error: `adapter key "${key}" is not known (stacks, harness, instruments)` };
  }
  if (!Array.isArray(raw.stacks) || raw.stacks.length === 0) return { error: "adapter stacks must be a non-empty list" };
  const stacks: AdapterStack[] = [];
  for (let i = 0; i < raw.stacks.length; i++) {
    const entry = raw.stacks[i];
    if (!isPlainObject(entry)) return { error: `adapter stacks[${i}] must be an object` };
    const allowed = new Set(["kind", "label", "commands", "tests", "report"]);
    for (const key of Object.keys(entry)) {
      if (!allowed.has(key)) return { error: `adapter stacks[${i}] key "${key}" is not known (kind, label, commands, tests, report)` };
    }
    if (typeof entry.kind !== "string" || !entry.kind.trim()) return { error: `adapter stacks[${i}].kind must be a non-empty string` };
    const label = entry.label === undefined ? entry.kind.trim() : typeof entry.label === "string" && entry.label.trim() ? entry.label.trim() : undefined;
    if (!label) return { error: `adapter stacks[${i}].label must be a non-empty string` };
    const parsedCommands = parseCommands(entry.commands, `adapter stacks[${i}]`);
    if (parsedCommands.error) return { error: parsedCommands.error };
    const commands = parsedCommands.commands ?? {};
    if (!Object.values(commands).some(Boolean)) return { error: `adapter stacks[${i}].commands must declare at least one command` };
    let tests: string[] | undefined;
    if (entry.tests !== undefined) {
      if (!Array.isArray(entry.tests) || entry.tests.some((t) => typeof t !== "string" || !t.trim())) {
        return { error: `adapter stacks[${i}].tests must be a list of glob patterns` };
      }
      tests = entry.tests.map((t) => String(t).trim());
    }
    let report: AdapterReport | undefined;
    if (entry.report !== undefined) {
      const parsedReport = parseReport(entry.report, `adapter stacks[${i}]`);
      if (parsedReport.error) return { error: parsedReport.error };
      report = parsedReport.report;
    }
    stacks.push({ kind: entry.kind.trim(), label, commands, ...(tests ? { tests } : {}), ...(report ? { report } : {}) });
  }
  const list = (value: unknown, name: string): { list?: string[]; error?: string } => {
    if (value === undefined) return { list: [] };
    if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || !v.trim())) {
      return { error: `adapter ${name} must be a list of glob patterns` };
    }
    return { list: value.map((v) => String(v).trim()) };
  };
  const harness = list(raw.harness, "harness");
  if (harness.error) return { error: harness.error };
  const instruments = list(raw.instruments, "instruments");
  if (instruments.error) return { error: instruments.error };
  return {
    adapter: { stacks, harness: harness.list ?? [], instruments: instruments.list ?? [] },
    hash: crypto.createHash("sha256").update(text).digest("hex").slice(0, 16),
  };
}

const globCache = new Map<string, RegExp>();

function globRegExp(pattern: string): RegExp {
  const hit = globCache.get(pattern);
  if (hit) return hit;
  const normalized = pattern.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
  let source = "^";
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        i++;
        if (normalized[i + 1] === "/") {
          i++;
          source += "(?:.*/)?";
        } else {
          source += ".*";
        }
      } else {
        source += "[^/]*";
      }
    } else if (ch === "?") {
      source += "[^/]";
    } else if ("\\^$+?.()|{}[]".includes(ch)) {
      source += `\\${ch}`;
    } else {
      source += ch;
    }
  }
  source += "$";
  const re = new RegExp(source);
  globCache.set(pattern, re);
  return re;
}

export function adapterGlobMatches(pattern: string, rel: string): boolean {
  const normalized = rel.replace(/\\/g, "/").replace(/^\.\//, "");
  return globRegExp(pattern).test(normalized);
}

export function adapterMatchesAny(patterns: readonly string[], rel: string): boolean {
  return patterns.some((pattern) => adapterGlobMatches(pattern, rel));
}

export function adapterHarness(adapter: Adapter | undefined, rel: string): boolean {
  return adapter ? adapterMatchesAny(adapter.harness, rel) : false;
}

export function adapterInstrument(adapter: Adapter | undefined, rel: string): boolean {
  // The adapter file itself is a measurement instrument: it declares the
  // commands, test ownership and report format the gate trusts. Editing it
  // must fail the gate like any other changed runner config until the
  // human approves its bytes, never silently redefine measurement.
  if (rel === ADAPTER_FILE) return true;
  return adapter ? adapterMatchesAny(adapter.instruments, rel) : false;
}

/**
 * Whether the explicit adapter at `root` is trusted for the attended shell
 * guards at revision `rev`: it must match that revision's adapter
 * byte-for-byte and parse. The builder passes the contract base, so a
 * builder-written adapter cannot mint itself the shell trust (no risk
 * dialog, no env scrub) — only a committed adapter the contract froze
 * keeps it. Planning passes the contract base when one exists, else HEAD:
 * planning writes no files at all (its file tools are refused), so the
 * adapter on disk is the human's committed one and cannot be model-minted;
 * comparing with the base instead left adapter projects untrusted for the
 * whole planning conversation whenever no contract was active.
 */
export async function adapterTrustedAt(root: string, rev: string | null | undefined): Promise<boolean> {
  if (!rev || !/^[0-9a-f]{7,40}$/.test(rev)) return false;
  if (!fs.existsSync(adapterPath(root))) return false;
  try {
    const baseText = await readAt(root, rev, ADAPTER_FILE);
    if (baseText === null) return false;
    const current = fs.readFileSync(adapterPath(root), "utf8");
    if (current !== baseText) return false;
    return loadAdapter(root).adapter !== undefined;
  } catch {
    return false;
  }
}

/** Builder trust: the adapter must match the contract base. */
export function adapterTrustedAtBase(root: string, baseSha: string | null | undefined): Promise<boolean> {
  return adapterTrustedAt(root, baseSha);
}

export function adapterStackOwnsTest(stack: AdapterStack, rel: string): boolean {
  if (stack.tests && stack.tests.length > 0) return adapterMatchesAny(stack.tests, rel);
  return false;
}

export function adapterReportPath(copyRoot: string, report: AdapterReport): string {
  return path.resolve(copyRoot, report.path);
}
