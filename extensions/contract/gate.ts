/**
 * The gate: Contract's programmatic verdict on a build — the bouncer that
 * decides "done" so the builder's word doesn't have to. Formatting runs in
 * each real tree; build, tests and lint run in a private copy per repository
 * with installed dependencies linked in; changed files are checked for
 * secrets and conflict markers and for weakened tests; and every new test
 * must prove itself sensitive by failing against the code as it was before
 * the change (the fail-before proof, cached per test-file hash so a builder
 * fixing implementation code alone never re-pays for the base build). A base
 * run that cannot even load the tests — because they import a file this
 * change adds — proves nothing and fails the gate like a pass on the base.
 * Proof is a delta of failing test identities against a baseline run without
 * the test: a non-zero exit alone, a compile death, or a failure already
 * present at baseline proves nothing (`failBeforeVerdict`). Exit codes and
 * failure text are the evidence — never the builder's word.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Config } from "./config.ts";
import {
  MAX_COPY_BYTES,
  changedFiles,
  copyWorktree,
  filesAt,
  hashFileContent,
  headSha,
  initSnapshotRepo,
  linkInstalls,
  listedFiles,
  materialiseSubmodulesAt,
  readAt,
  realPathOrSelf,
  repoProblem,
  runShell,
  type ShellResult,
  worktreeBytes,
} from "./git.ts";
import { cacheRedirectPrefix, envNameAllowed, privateTempRoot, sandboxCommand, shellQuote, workingSandbox } from "./sandbox.ts";
import { parseJUnitReport } from "./report.ts";
export { parseJUnitReport };
export { parseTapReport } from "./report.ts";
import { detectStacks, detectStacksEx, type DetectedStack, type StackCommands } from "./stack.ts";
import { changeDir, doneWhenItems, readChange, readContract, resolveRepos, shownRepoPath, stateRoot, withStateLockSync, writeJson } from "./state.ts";

export interface CheckOutcome {
  check: "format" | "build" | "tests" | "lint" | "fail-before";
  repo: string;
  /** The stack that ran it, when a repository declares several. */
  stack?: string;
  status: "passed" | "failed" | "skipped" | "not configured";
  command?: string;
  detail?: string;
}

export interface GateResult {
  at: number;
  ok: boolean;
  checks: CheckOutcome[];
  failures: string[];
  changedFiles: string[];
  hygiene: string[];
  weakening: string[];
  failBefore: { test: string; proved: boolean; detail?: string; weak?: boolean }[];
  /** Manifest/runner files whose test/build definitions differ from the base: the PASS was earned under today's instruments, named so commit can downgrade it. */
  instrumentChanged?: string[];
  /** Per-file proof keys (`<repo>\0<path>` → hash of base + build/test commands + test and runner-config contents) whose fail-before proof was earned. */
  failBeforeProofKeys?: Record<string, string>;
  /** Hash of the changed files' contents this verdict judged; commit re-checks it so a PASS cannot silently go stale. */
  treeHash?: string;
  /** Files the format step changed in the real tree (named so scope creep by formatter is visible, not silent). */
  formatChanged?: string[];
}

export function gatePath(cwd: string, name: string): string {
  return path.join(changeDir(cwd, name), "gate.json");
}

export function readGate(cwd: string, name: string): GateResult | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(gatePath(cwd, name), "utf8")) as GateResult;
    // Schema-validated, not cast: a malformed verdict is no verdict
    // (commit then requires its commit-anyway dialog instead of trusting
    // a forged or corrupt PASS).
    if (!parsed || typeof parsed !== "object" || typeof parsed.ok !== "boolean" || typeof parsed.at !== "number") return undefined;
    if (!Array.isArray(parsed.checks) || !Array.isArray(parsed.failures) || !Array.isArray(parsed.changedFiles)) return undefined;
    if (parsed.treeHash !== undefined && typeof parsed.treeHash !== "string") return undefined;
    if (parsed.failBeforeProofKeys !== undefined) {
      if (!parsed.failBeforeProofKeys || typeof parsed.failBeforeProofKeys !== "object" || Array.isArray(parsed.failBeforeProofKeys)) return undefined;
      if (!Object.values(parsed.failBeforeProofKeys).every((v) => typeof v === "string")) return undefined;
    }
    if (parsed.instrumentChanged !== undefined && (!Array.isArray(parsed.instrumentChanged) || !parsed.instrumentChanged.every((v) => typeof v === "string"))) return undefined;
    return {
      ...parsed,
      hygiene: Array.isArray(parsed.hygiene) ? parsed.hygiene : [],
      weakening: Array.isArray(parsed.weakening) ? parsed.weakening : [],
      failBefore: Array.isArray(parsed.failBefore) ? parsed.failBefore : [],
    };
  } catch {
    return undefined;
  }
}

/**
 * How far a red gate is from green, for stall accounting: failed checks and
 * checks skipped behind a failure weigh far more than problem lines, so
 * breaking the build (one failure line, everything skipped behind it) can
 * never read as progress over a merely failing suite.
 */
export function gateProgressScore(gate: GateResult): number {
  let score = gate.failures.length;
  for (const c of gate.checks) {
    if (c.status === "failed") score += 10;
    else if (c.status === "skipped" && /build failed|copy refused/.test(c.detail ?? "")) score += 10;
  }
  return score;
}

/** One-block human/builder summary of a gate result; bounds keep prompts lean. */
export function gateSummary(gate: GateResult, opts: { maxFailures?: number; maxChars?: number } = {}): string {
  const multiStack = new Set(gate.checks.map((c) => c.stack).filter(Boolean)).size > 1;
  const checks = gate.checks.map((c) => `${c.check}${multiStack && c.stack ? ` (${c.stack})` : ""}: ${c.status}`).join(" · ");
  const lines = [`Gate ${gate.ok ? "PASS" : "FAIL"} (${checks})`, `Changed: ${gate.changedFiles.length} file(s)`];
  if (gate.formatChanged?.length) {
    lines.push(`Format changed: ${gate.formatChanged.slice(0, 20).join(", ")}${gate.formatChanged.length > 20 ? ` and ${gate.formatChanged.length - 20} more` : ""}`);
  }
  if (gate.instrumentChanged?.length) {
    lines.push(`Measurement changed vs base: ${gate.instrumentChanged.slice(0, 20).join(", ")}${gate.instrumentChanged.length > 20 ? ` and ${gate.instrumentChanged.length - 20} more` : ""} (test/build scripts or runner config differ from the contract base)`);
  }
  const weakProofs = gate.failBefore.filter((f) => f.weak).length;
  if (weakProofs > 0) {
    lines.push(`Proved by missing surface only (existence, not a failing assertion on the base): ${weakProofs} test file(s)`);
  }
  if (gate.failures.length > 0) {
    lines.push("", ...gate.failures.slice(0, opts.maxFailures ?? 12).map((f) => `- ${f}`));
  }
  return lines.join("\n").slice(0, opts.maxChars ?? 12_000);
}

export function writeGate(cwd: string, name: string, gate: GateResult): void {
  withStateLockSync(cwd, () => {
    fs.mkdirSync(path.dirname(gatePath(cwd, name)), { recursive: true });
    const tmp = `${gatePath(cwd, name)}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(gate, null, 2)}\n`);
    fs.renameSync(tmp, gatePath(cwd, name));
  });
}

/** Forget a change's last verdict (a re-freeze starts with none, never a stale PASS). */
export function removeGate(cwd: string, name: string): void {
  try {
    fs.rmSync(gatePath(cwd, name), { force: true });
  } catch {
    /* already gone */
  }
}

function hashTreeParts(parts: readonly string[]): string {
  return crypto.createHash("sha256").update([...parts].sort().join("\n")).digest("hex").slice(0, 24);
}

/**
 * The tree hash for a change as it stands now, derived exactly as the gate
 * derives the one in its verdict — changed files against the recorded bases,
 * contents hashed. Commit compares the two: equal means the PASS still
 * describes these bytes.
 */
export async function computeTreeHash(cwd: string, name: string): Promise<string | undefined> {
  const change = readChange(cwd, name);
  if (!change) return undefined;
  const parts: string[] = [];
  for (const repo of resolveRepos(cwd, change.repos ?? [])) {
    const recorded = change.baseShas?.[repo.rel] ?? (repo.rel === "." ? change.baseSha : null);
    const changed = await changedFiles(repo.root, validSha(recorded));
    for (const rel of changed) {
      parts.push(`${shownRepoPath(repo.rel, rel)}\0${await hashFileContent(path.join(repo.root, rel))}`);
    }
  }
  return hashTreeParts(parts);
}

const TEST_PATH =
  /(^|\/)(tests?|__tests__|spec|specs)\/|\.(test|spec)\.[a-z]+$|_(test|spec)\.[a-z]+$|^test_[^/]+\.py$|tests?\.py$|tests?\.java$|tests?\.cs$|_test\.go$|tests\.rs$/i;

export function isTestPath(rel: string): boolean {
  return TEST_PATH.test(rel) && !rel.startsWith("node_modules/");
}

/** Colocated Rust tests (`#[cfg(test)]` modules / `#[test]` fns) inside a non-test file. */
export function hasRustInlineTests(text: string): boolean {
  return /#\s*\[\s*(cfg\s*\(\s*test\s*\)|(?:[\w:]+\s*::\s*)?\w*test\w*)/.test(text);
}

/** End index (exclusive) of the brace-balanced block whose first `{` is at/after `from`, or -1. */
function braceBlockEnd(src: string, from: number): number {
  const open = src.indexOf("{", from);
  if (open < 0) return -1;
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) return i + 1;
  }
  return -1;
}

/**
 * Base file plus today's colocated Rust test regions: the fail-before overlay
 * for a mixed source/test file. Overlaying the whole current file would copy
 * the fixed implementation onto the base and prove nothing; transplanting
 * only the test regions keeps the base implementation under test.
 */
export function transplantRustTests(base: string, current: string): string {
  const regions: string[] = [];
  let coveredUntil = -1;
  for (const m of current.matchAll(/#\s*\[\s*(cfg\s*\(\s*test\s*\)|(?:[\w:]+\s*::\s*)?\w*test\w*)/g)) {
    const start = m.index;
    if (start < coveredUntil) continue;
    const head = current.slice(start, start + 400);
    const isCfg = /cfg\s*\(\s*test\s*\)/.test(head.slice(0, 40));
    const anchor = isCfg ? start : (() => { const f = head.search(/\bfn\b/); return f >= 0 ? start + f : -1; })();
    if (anchor < 0) continue;
    const end = braceBlockEnd(current, anchor);
    if (end < 0) continue;
    regions.push(current.slice(start, end));
    coveredUntil = end;
  }
  let out = base;
  for (const region of regions) {
    let r = region;
    // A transplanted `mod tests` must not collide with the base's own.
    const mod = /\bmod\s+([A-Za-z_]\w*)\s*\{/.exec(r);
    if (mod && new RegExp(`\\bmod\\s+${mod[1]}\\s*\\{`).test(base)) {
      r = r.replace(/\bmod\s+([A-Za-z_]\w*)\s*\{/, `mod ${mod[1]}_contract_overlay {`);
    }
    out += `\n${r}\n`;
  }
  return out;
}

/**
 * A mixed Rust file with today's test regions removed: the implementation
 * surface it provides, for missing-surface attribution. A colocated test
 * dying on base for a function defined in the same file's non-test region
 * is sensitivity to surface this change provides — excluding the whole
 * proved file from `providedNames` denied exactly that (the canonical
 * Rust layout), while including the test regions would credit test-only
 * identifiers. Same region scan as the transplant, inverted. Pure.
 */
export function stripRustTestRegions(text: string): string {
  const spans: [number, number][] = [];
  let coveredUntil = -1;
  for (const m of text.matchAll(/#\s*\[\s*(cfg\s*\(\s*test\s*\)|(?:[\w:]+\s*::\s*)?\w*test\w*)/g)) {
    const start = m.index;
    if (start < coveredUntil) continue;
    const head = text.slice(start, start + 400);
    const isCfg = /cfg\s*\(\s*test\s*\)/.test(head.slice(0, 40));
    const anchor = isCfg ? start : (() => { const f = head.search(/\bfn\b/); return f >= 0 ? start + f : -1; })();
    if (anchor < 0) continue;
    const end = braceBlockEnd(text, anchor);
    if (end < 0) continue;
    spans.push([start, end]);
    coveredUntil = end;
  }
  if (spans.length === 0) return text;
  let out = "";
  let at = 0;
  for (const [start, end] of spans) {
    out += text.slice(at, start);
    at = end;
  }
  return out + text.slice(at);
}

const SECRET_PATTERNS: { label: string; pattern: RegExp; testExempt?: boolean }[] = [
  { label: "a private key", pattern: /BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY/ },
  { label: "an AWS access key", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: "a GitHub token", pattern: /\bghp_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  // The assignment shape cannot tell a fixture's dummy credential from a
  // real one, and fake credentials are the idiom in tests — so it never
  // judges test files. The format-shaped patterns above (a real key's
  // shape) still do.
  { label: "an API key assignment", pattern: /\b(api[_-]?key|secret|password|passwd)\s*[:=]\s*['"][^'"\s]{8,}['"]/i, testExempt: true },
];

/** Secrets and conflict markers in changed files, named by file — never echoed. Pure over the given contents. */
export function hygieneIssues(files: { rel: string; content: string }[]): string[] {
  const issues: string[] = [];
  for (const { rel, content } of files) {
    if (content.includes("\0")) continue;
    if (/^<{7} /m.test(content) || /^>{7} /m.test(content) || /^={7}$/m.test(content)) {
      issues.push(`${rel}: merge conflict marker`);
    }
    for (const { label, pattern, testExempt } of SECRET_PATTERNS) {
      if (testExempt && isTestPath(rel)) continue;
      if (pattern.test(content)) issues.push(`${rel}: looks like ${label}`);
    }
  }
  return issues;
}

function countMatches(text: string, pattern: RegExp): number {
  return [...text.matchAll(pattern)].length;
}

/**
 * Comments carry no cases or assertions: block comments anywhere, and
 * whole-line `//`/`#` comments (the padding a weakened file hides behind).
 * Trailing comments stay — a `//` inside a string on a code line (a URL)
 * must not eat the rest of the line.
 */
function stripComments(text: string): string {
  // Whole-line `#` comments go, but `#[...]` attributes (Rust) are code.
  return text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^[ \t]*(?:\/\/|#(?!\s*\[)).*$/gm, "");
}

/** Index just after the bracket matching the one at `openIndex` (strings/comments aware). */
function balancedEnd(text: string, openIndex: number): number {
  const open = text[openIndex];
  const close = open === "(" ? ")" : open === "[" ? "]" : "}";
  let depth = 0;
  let quote: string | undefined;
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i);
      i = nl < 0 ? text.length : nl;
      continue;
    }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return text.length;
}

/** Top-level comma-separated parts of a bracketed list's inner text. */
function topLevelParts(inner: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | undefined;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") quote = ch;
    else if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    else if (ch === "," && depth === 0) {
      parts.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(inner.slice(start));
  return parts.filter((p) => p.trim() !== "");
}

/** JS/TS (and Ruby `it … do`) cases: `.skip` and `describe.skip` blocks excluded, `.only` filters the file, `.each` counts rows. */
function countJsCases(src: string): number {
  const disabled: [number, number][] = [];
  for (const m of src.matchAll(/\b(?:describe|context)\s*\.\s*skip\s*\(|\bxdescribe\s*\(/g)) {
    disabled.push([m.index, balancedEnd(src, m.index + m[0].length - 1)]);
  }
  const inDisabled = (i: number) => disabled.some(([a, b]) => i >= a && i < b);
  const decls: { only: boolean; rows: number }[] = [];
  for (const m of src.matchAll(/\b(?:test|it|specify)((?:\s*\.\s*\w+\s*)*)\s*\(/g)) {
    if (inDisabled(m.index)) continue;
    const mods = m[1];
    if (/\.skip\b/.test(mods)) continue;
    let rows = 1;
    if (/\.each\b/.test(mods)) {
      const open = m.index + m[0].length - 1;
      const args = src.slice(open + 1, balancedEnd(src, open) - 1).trim();
      if (args.startsWith("[")) rows = topLevelParts(args.slice(1, balancedEnd(args, 0) - 1)).length;
      else {
        // `.each(variable)`: resolve a same-file literal array bound before
        // the declaration — the idiomatic table shape must not count as 1.
        const ident = /^([A-Za-z_$][\w$]*)$/.exec(args)?.[1];
        if (ident) {
          let assign: RegExpExecArray | null = null;
          for (const m2 of src.slice(0, m.index).matchAll(new RegExp(`\\b(?:const|let|var)\\s+${ident}\\s*=\\s*\\[`, "g"))) assign = m2;
          if (assign) {
            const openAt = assign.index + assign[0].length - 1;
            rows = Math.max(1, topLevelParts(src.slice(openAt + 1, balancedEnd(src, openAt) - 1)).length);
          }
        }
      }
    }
    decls.push({ only: /\.only\b/.test(mods), rows });
  }
  for (const m of src.matchAll(/\b(?:test|it)((?:\s*\.\s*\w+\s*)*)\s*`([^`]*)`/g)) {
    if (!/\.each\b/.test(m[1]) || inDisabled(m.index)) continue;
    if (/\.skip\b/.test(m[1])) continue;
    const lines = m[2].split("\n").filter((l) => l.trim() !== "").length;
    decls.push({ only: /\.only\b/.test(m[1]), rows: Math.max(1, lines - 1) });
  }
  for (const m of src.matchAll(/\bit\s+(?:"[^"\n]*"|'[^'\n]*')\s+do\b/g)) {
    if (!inDisabled(m.index)) decls.push({ only: false, rows: 1 });
  }
  const only = decls.filter((d) => d.only);
  return (only.length > 0 ? only : decls).reduce((sum, d) => sum + d.rows, 0);
}

/** Python cases: `mark.skip` (function or class) excluded, each `parametrize` multiplies by its rows. */
function countPyCases(src: string): number {
  const lines = src.split("\n");
  const starts: number[] = [0];
  for (let i = 0; i < src.length; i++) if (src[i] === "\n") starts.push(i + 1);
  const lineOf = (idx: number) => {
    let lo = 0;
    while (lo + 1 < starts.length && starts[lo + 1] <= idx) lo++;
    return lo;
  };
  // Decorator spans by bracket balance, not contiguous `@` lines: a
  // formatter wraps a long parametrize/skip across lines, and the
  // one-line reading counted it as a single case (rows deleted inside
  // the wrap then netted zero in the weakening ledger).
  const spans: { start: number; end: number; text: string }[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*@/.test(lines[i])) continue;
    const lineStart = starts[i];
    const lineEnd = starts[i + 1] ?? src.length;
    const head = src.slice(lineStart, lineEnd);
    const at = head.indexOf("@");
    const openRel = head.slice(at).search(/[([]/);
    let end = i;
    if (openRel >= 0) end = lineOf(Math.max(lineStart, balancedEnd(src, lineStart + at + openRel) - 1));
    spans.push({ start: i, end, text: lines.slice(i, end + 1).join("\n") });
  }
  const decoratorBlock = (li: number): string => {
    const parts: string[] = [];
    let cursor = li - 1;
    for (;;) {
      const span = spans.find((s) => s.end === cursor);
      if (!span) break;
      parts.unshift(span.text);
      cursor = span.start - 1;
    }
    return parts.join("\n");
  };
  const skipped = (block: string) => /@\s*(?:pytest\.)?mark\.skip\b|@\s*(?:unittest\.)?skip(?:If|Unless)?\b/.test(block);
  let total = 0;
  for (const m of src.matchAll(/^\s*def\s+test_\w+\s*\(/gm)) {
    const li = lineOf(m.index);
    const block = decoratorBlock(li);
    if (skipped(block)) continue;
    // A skipped class skips its (indented) methods.
    let classSkipped = false;
    for (let i = li - 1; i >= 0 && !classSkipped; i--) {
      const cm = /^(\s*)class\s/.exec(lines[i]);
      if (cm && lines[li].length - lines[li].trimStart().length > cm[1].length) classSkipped = skipped(decoratorBlock(i));
      if (cm) break;
    }
    if (classSkipped) continue;
    let rows = 1;
    for (const pm of block.matchAll(/parametrize\s*\(/g)) {
      const open = pm.index + pm[0].length - 1;
      const args = topLevelParts(block.slice(open + 1, balancedEnd(block, open) - 1));
      const values = args[1]?.trim();
      if (values?.startsWith("[")) rows *= Math.max(1, topLevelParts(values.slice(1, balancedEnd(values, 0) - 1)).length);
      else if (values?.startsWith("(")) rows *= Math.max(1, topLevelParts(values.slice(1, balancedEnd(values, 0) - 1)).length);
      else {
        // `parametrize("x", CASES)`: a same-file literal bound above the test.
        const ident = /^([A-Za-z_][\w]*)$/.exec(values ?? "")?.[1];
        if (ident) {
          let found: RegExpExecArray | null = null;
          for (const am of src.slice(0, m.index).matchAll(new RegExp(`\\b${ident}\\s*=\\s*[[(]`, "g"))) found = am;
          if (found) {
            const openAt = found.index + found[0].length - 1;
            rows *= Math.max(1, topLevelParts(src.slice(openAt + 1, balancedEnd(src, openAt) - 1)).length);
          }
        }
      }
    }
    total += rows;
  }
  return total;
}

/** Element count of the composite literal starting at/after `from` (skipping a `struct{…}`/`map[…]` type's own braces). */
function goLiteralRows(src: string, from: number): number {
  let open = src.indexOf("{", from);
  if (open < 0) return 1;
  if (src.slice(from, open).includes("struct")) {
    const typeEnd = braceBlockEnd(src, open);
    if (typeEnd < 0) return 1;
    open = src.indexOf("{", typeEnd);
    if (open < 0) return 1;
  }
  const end = braceBlockEnd(src, open);
  if (end < 0) return 1;
  return topLevelParts(src.slice(open + 1, end - 1)).length;
}

/** Go cases: `func Test…` (an immediate `t.Skip(` disables it) plus each `t.Run`, expanded by the rows of any literal table its enclosing `range` iterates — the idiomatic Go test shape. */
function countGoCases(src: string): number {
  let total = 0;
  for (const m of src.matchAll(/^\s*func\s+Test\w+\s*\(/gm)) {
    if (!/t\.Skip\(/.test(src.slice(m.index, m.index + 400))) total++;
  }
  const ranges: { start: number; end: number; expr: string; exprAt: number }[] = [];
  for (const m of src.matchAll(/\bfor\s+([^;{}]*?)\brange\s+([^{]+)\{/g)) {
    const blockStart = m.index + m[0].length - 1;
    ranges.push({ start: blockStart, end: braceBlockEnd(src, blockStart), expr: m[2].trim(), exprAt: m.index + m[0].lastIndexOf(m[2]) });
  }
  const rowsForRun = (site: number): number => {
    let enclosing: (typeof ranges)[number] | undefined;
    for (const r of ranges) if (site > r.start && site < r.end && (!enclosing || r.start > enclosing.start)) enclosing = r;
    if (!enclosing) return 1;
    const ident = /^([A-Za-z_][\w]*)$/.exec(enclosing.expr)?.[1];
    if (ident) {
      let from = -1;
      for (const am of src.slice(0, enclosing.exprAt).matchAll(new RegExp(`\\b${ident}\\s*(?::=|=)\\s*`, "g"))) from = am.index + am[0].length;
      return from >= 0 ? goLiteralRows(src, from) : 1;
    }
    if (enclosing.expr.startsWith("[") || enclosing.expr.startsWith("map[")) return goLiteralRows(src, enclosing.exprAt);
    return 1;
  };
  for (const m of src.matchAll(/\bt\s*\.\s*Run\s*\(/g)) total += rowsForRun(m.index);
  return total;
}

/** The annotation/signature text around a match, back to the previous method boundary. */
function headerAround(src: string, index: number, forward: number): string {
  const back = src.slice(Math.max(0, index - 200), index);
  const cut = Math.max(back.lastIndexOf("}"), back.lastIndexOf(";"));
  return back.slice(cut + 1) + src.slice(index, index + forward).split("{")[0];
}

/** The annotation block around a Java annotation: preceding annotations plus everything up to the method body (annotation braces at paren depth >0 don't end it). */
function javaAnnotationSegment(src: string, index: number): string {
  const back = headerAround(src, index, 0);
  let depth = 0;
  let i = index;
  while (i < src.length && i < index + 1200) {
    const c = src[i];
    if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === "{" && depth === 0) break;
    i++;
  }
  return back + src.slice(index, i);
}

/** Executed rows of a `@ParameterizedTest`: `@CsvSource` rows, `@ValueSource` elements, or a same-file `@MethodSource` provider's literal elements. */
function javaParamRows(src: string, segment: string): number {
  const csv = /@CsvSource\s*\(/.exec(segment);
  if (csv) {
    const open = csv.index + csv[0].length - 1;
    const inner = segment.slice(open + 1, balancedEnd(segment, open) - 1);
    const brace = inner.indexOf("{");
    if (brace >= 0) {
      const body = inner.slice(brace + 1, balancedEnd(inner, brace) - 1);
      return Math.max(1, body.match(/"([^"\\]|\\.)*"/g)?.length ?? 1);
    }
    return 1;
  }
  const val = /@(?:ValueSource|EnumSource)\s*\(/.exec(segment);
  if (val) {
    const open = val.index + val[0].length - 1;
    const inner = segment.slice(open + 1, balancedEnd(segment, open) - 1);
    const brace = inner.indexOf("{");
    if (brace >= 0) return Math.max(1, topLevelParts(inner.slice(brace + 1, balancedEnd(inner, brace) - 1)).length);
    return 1;
  }
  const ms = /@MethodSource\s*\(\s*(?:value\s*=\s*)?(?:\{\s*)?"(\w+)"/.exec(segment);
  if (ms) {
    const name = ms[1];
    for (const mm of src.matchAll(new RegExp(`\\b${name}\\s*\\([^)]*\\)\\s*(?:throws[^{]*)?\\{`, "g"))) {
      const body = src.slice(mm.index, mm.index + 2000);
      const of = /\.(?:of|asList)\s*\(/.exec(body);
      if (of) {
        const open = of.index + of[0].length - 1;
        return Math.max(1, topLevelParts(body.slice(open + 1, balancedEnd(body, open) - 1)).length);
      }
      const arr = /\{\s*$/.exec(body.slice(0, body.indexOf(";") >= 0 ? body.indexOf(";") : body.length));
      if (arr) return Math.max(1, topLevelParts(body.slice(arr.index + 1, balancedEnd(body, arr.index) - 1)).length);
    }
  }
  return 1;
}

/** JUnit cases: `@Disabled`/`@Ignore` excluded, `@RepeatedTest(n)` counts n, `@ParameterizedTest` counts its rows. */
function countJavaCases(src: string): number {
  let total = 0;
  for (const m of src.matchAll(/@(?:Test|ParameterizedTest|RepeatedTest)\b\s*(\([^)]*\))?/g)) {
    // Swift Testing disables by trait (@Test(.disabled(...))), not annotation.
    if (/@(?:Disabled|Ignore)\b|\.disabled\s*\(/.test(headerAround(src, m.index, 400))) continue;
    if (m[0].startsWith("@RepeatedTest")) {
      const n = /(\d+)/.exec(m[1] ?? "");
      total += n ? Number.parseInt(n[1], 10) : 1;
    } else if (m[0].startsWith("@ParameterizedTest")) {
      total += javaParamRows(src, javaAnnotationSegment(src, m.index));
    } else total++;
  }
  return total;
}

/** Rust cases: any `#[…test…]` attribute (incl. `#[tokio::test]`), `#[ignore]` excluded. */
function countRustCases(src: string): number {
  let total = 0;
  for (const m of src.matchAll(/#\s*\[\s*(?:[\w:]+\s*::\s*)?\w*test\w*\s*(?:\([^\]]*\))?\]/g)) {
    const seg = src.slice(m.index, m.index + 300);
    const fnAt = seg.search(/\bfn\s+\w+\s*\(/);
    const header = headerAround(src, m.index, fnAt >= 0 ? fnAt : 300);
    if (/#\s*\[\s*ignore\b/.test(header)) continue;
    total++;
  }
  return total;
}

/**
 * Swift cases: XCTest `func test…()` (an `XCTSkip` in the body disables
 * it), plus Swift Testing `@Test` functions the Java counter already
 * counts — each `@Test` here is skipped so the sum never doubles.
 */
function countSwiftCases(src: string): number {
  let total = 0;
  // XCTest discovers only zero-argument `func test…()` methods — a
  // `func testHelper(x:)` is a helper the runner never executes.
  for (const m of src.matchAll(/\bfunc\s+test\w+\s*\(\s*\)/g)) {
    const before = src.slice(Math.max(0, m.index - 200), m.index);
    if (/@Test\b/.test(before.slice(before.lastIndexOf("}")))) continue;
    // Skip scoped to this function's own brace span: a following
    // test's XCTSkip must not bleed backwards over an enabled one.
    const end = braceBlockEnd(src, m.index);
    if (/XCTSkip/.test(src.slice(m.index, end > 0 ? end : m.index + 400))) continue;
    total++;
  }
  // `@Test(arguments: [..])` executes per literal row; the Java counter
  // counted the declaration once, so add the remaining rows (a `zip(...)`
  // or range form stays 1 — its rows are not literal in the text). The
  // attribute span is balanced-scanned: a trait before `arguments:`
  // (`@Test(.tags(.critical), arguments: [...])`) contains its own
  // parens, and a [^)]* span stops at the first one.
  for (const m of src.matchAll(/@Test\b/g)) {
    const open = src.indexOf("(", m.index);
    if (open < 0 || open - m.index > 40) continue;
    const attrEnd = balancedEnd(src, open);
    const attr = src.slice(m.index, attrEnd);
    if (attr.includes(".disabled")) continue;
    const am = /arguments\s*:\s*\[/.exec(attr);
    if (!am) continue;
    const bracket = m.index + am.index + am[0].length - 1;
    const rows = topLevelParts(src.slice(bracket + 1, balancedEnd(src, bracket) - 1)).length;
    if (rows > 1) total += rows - 1;
  }
  return total;
}

/** xUnit cases: `[Ignore]`/`Skip=` excluded, a `[Theory]` counts its `[InlineData]` rows (either side of the attribute). */
function countCSharpCases(src: string): number {
  let total = 0;
  for (const m of src.matchAll(/\[(Fact|Theory)\b([^\]]*)\]/g)) {
    const header = headerAround(src, m.index, 400).split(/\{|=>/)[0];
    const disabledCase = /\[Ignore\b/.test(header) || /Skip\s*=/.test(m[2]);
    if (disabledCase) continue;
    if (m[1] === "Theory") {
      const back = src.slice(src.lastIndexOf("}", m.index) + 1, m.index);
      const fwd = src.slice(m.index, m.index + 600).split(/\{|=>/)[0];
      total += Math.max(1, countMatches(back + fwd, /\[InlineData\b/g));
    } else total++;
  }
  return total;
}

/**
 * Enabled test cases in one test file's text, comments excluded: cases a
 * runner would skip (`.skip`, `.only` losers, `@Disabled`, `#[ignore]`,
 * `mark.skip`, an immediate `t.Skip`) do not count, and forms that execute
 * per row (`.each` tables, `parametrize`, `@RepeatedTest(n)`, `[Theory]`
 * rows) count their rows. Summed across stacks; a file is one stack. Pure.
 */
export function countTestCases(text: string): number {
  const src = stripComments(text);
  return countJsCases(src) + countPyCases(src) + countGoCases(src) + countJavaCases(src) + countRustCases(src) + countCSharpCases(src) + countSwiftCases(src);
}

/**
 * Cases for obligation/coverage purposes: a declaration-free plain assert
 * script executes its assertions as its cases, so where no framework
 * declaration counts, assertions are the floor. (Weakening keeps the two
 * counts separate, above.)
 */
/**
 * Whether the file parametrizes cases from an *imported* table
 * (`test.each(CASES)`, `parametrize(..., CASES)`): static counters see
 * one call site for N executed rows, so a case-count delta against such
 * a file (either side) is noise, not weakening. The weakening ledger
 * ignores the delta for those files; executed counts still govern.
 */
export function hasImportedCaseTable(text: string): boolean {
  return (
    /\.(?:only\s*\.\s*)?each\s*\(\s*[A-Za-z_$]/.test(text) ||
    /\bparametrize\s*\([^,]+,\s*[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\s*\)/.test(text)
  );
}

export function effectiveCaseCount(text: string): number {
  const cases = countTestCases(text);
  return cases > 0 ? cases : countAssertions(text);
}

const ASSERT_PATTERN = /\b(assert|expect|should)\b|assert(Array|Equals|True|False|That|Null|NotNull)\b|assert!\s*\(|assert_eq!\s*\(|\bAssert\.\w+|XCTAssert\w*|\#expect\b/g;

/** Assertions declared in one test file's text, comments excluded. Pure. */
export function countAssertions(text: string): number {
  return countMatches(stripComments(text), ASSERT_PATTERN);
}

const LOAD_FAILURE = /cannot find module|module not found|no module named|err_module_not_found|cannot find package|no required module provides package|failed to load|importerror|modulenotfounderror/i;

/**
 * The added file a fail-before run died trying to load, if any. A test that
 * imports code this change adds fails on the base tree at import time, before
 * a single assertion runs: that "failure" is sensitivity to the file's
 * existence, not to the behaviour, so it proves nothing. Only a load-failure
 * message naming one of the change's added files counts — spellings cover
 * the absolute path (Node), the extensionless specifier (Jest/TS) and the
 * dotted name (Python). Pure.
 */
export function missingAddedFile(output: string, addedFiles: readonly string[]): string | undefined {
  if (!LOAD_FAILURE.test(output)) return undefined;
  const pythonName = /no module named '([^']+)'/i.exec(output)?.[1];
  for (const rel of addedFiles) {
    const base = rel.split("/").pop() ?? rel;
    const stem = base.replace(/\.[^./]+$/, "") || base;
    const relNoExt = stem === base ? rel : `${rel.slice(0, rel.length - base.length)}${stem}`;
    if (output.includes(rel) || output.includes(relNoExt) || output.includes(base)) return rel;
    if (pythonName) {
      const dotted = relNoExt.split("/").join(".");
      if (pythonName === dotted || pythonName === dotted.slice(dotted.lastIndexOf(".") + 1)) return rel;
    }
  }
  return undefined;
}

const MISSING_EXPORT = /does not provide an export named|cannot import name/i;

/**
 * A base run that died structurally — never reaching an assertion — naming
 * the changed file it needed: a missing added module (`missingAddedFile`),
 * a missing export from a file this change modifies or a Python
 * cannot-import-name, or an ENOENT for a file this change adds. Any of
 * these is sensitivity to the change's shape, not to its behaviour, so it
 * proves nothing. Pure.
 */
export function loadFailureFile(output: string, addedFiles: readonly string[], changedFiles: readonly string[]): string | undefined {
  const added = missingAddedFile(output, addedFiles);
  if (added) return added;
  if (MISSING_EXPORT.test(output)) {
    const fromName = /from '([^']+)'/.exec(output)?.[1];
    for (const rel of changedFiles) {
      const base = rel.split("/").pop() ?? rel;
      const stem = base.replace(/\.[^./]+$/, "") || base;
      const relNoExt = stem === base ? rel : `${rel.slice(0, rel.length - base.length)}${stem}`;
      if (output.includes(rel) || output.includes(relNoExt) || output.includes(base)) return rel;
      if (fromName) {
        const dotted = relNoExt.split("/").join(".");
        if (fromName === dotted || fromName === dotted.slice(dotted.lastIndexOf(".") + 1)) return rel;
      }
    }
  }
  // Python attribute access on an existing module (`calc.new_func()`): the
  // test never reached an assertion — the attribute does not exist on the base.
  const noAttribute = /module '([^']+)' has no attribute/i.exec(output);
  if (noAttribute) {
    const leaf = noAttribute[1].split(".").pop();
    for (const rel of changedFiles) {
      const base = rel.split("/").pop() ?? rel;
      if (base.replace(/\.[^./]+$/, "") === leaf) return rel;
    }
  }
  if (/ENOENT|no such file or directory/i.test(output)) {
    for (const rel of addedFiles) {
      if (output.includes(rel)) return rel;
    }
  }
  // Go spells a missing package by import path, never by file:
  // `no required module provides package example.com/proj/internal/calc`
  // credits the added file in that package's directory.
  const pkg = /no required module provides package\s+([^\s;]+)/.exec(output)?.[1];
  if (pkg) {
    for (const rel of addedFiles) {
      const dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
      if (dir && (pkg === dir || pkg.endsWith(`/${dir}`))) return rel;
    }
  }
  return undefined;
}

const ANSI_ESCAPE = /\x1b\[[0-9;]*m/g;

/**
 * A run that died compiling or loading rather than failing an assertion, in
 * the spellings of the runners Contract detects: Rust `error[E…]:`, Go
 * `undefined:`, javac/Maven `cannot find symbol`, Python missing
 * attribute/name. Any of these in a fail-before run means no test executed —
 * the run proves nothing however it exited. Pure. Bare `error:` is
 * deliberately absent: cargo ends *every* failing test run with
 * `error: test failed, to rerun pass …`, which matched here and read each
 * genuine Rust failure as a compile death.
 */
const COMPILE_FAILURE =
  /^\s*error\[E\d+\]:|could not compile|COMPILATION ERROR|cannot find symbol|package [\w./-]+ does not exist|no required module provides package|\bundefined: [A-Za-z_]|has no attribute|is not defined|not found in this scope/im;

export function compileFailure(output: string): boolean {
  return COMPILE_FAILURE.test(output.replace(ANSI_ESCAPE, ""));
}

/** Identifiers today's changed sources declare — the surface this change provides. Pure over the given texts. */
export function providedIdentifiers(texts: Iterable<string>): Set<string> {
  const names = new Set<string>();
  const grab = (pattern: RegExp, group: number, text: string) => {
    for (const m of text.matchAll(pattern)) {
      const n = m[group]?.trim();
      if (n) names.add(n);
    }
  };
  for (const text of texts) {
    grab(/\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)/g, 1, text);
    grab(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g, 1, text);
    grab(/\bclass\s+([A-Za-z_$][\w$]*)/g, 1, text);
    grab(/\bfn\s+([A-Za-z_]\w*)/g, 1, text);
    grab(/\bfunc\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/g, 1, text);
    grab(/\bdef\s+([A-Za-z_]\w*)/g, 1, text);
    grab(/\bexport\s*\{([^}]*)\}/g, 1, text);
    // Any called/declared name: a Java/C# method declaration
    // (`public int add(`) is a call shape to every cheaper pattern.
    grab(/\b([A-Za-z_$][\w$]*)\s*\(/g, 1, text);
  }
  return names;
}

/**
 * The change-provided surface a base run died missing, if the death is
 * attributable to this change's own new API: a missing added file or
 * export (`loadFailureFile` — by construction provided today), or a
 * missing symbol the compiler names that today's changed sources
 * declare (`providedNames`). A symbol the change never provides (a
 * typo'd import, another module's attribute) is not this change's
 * sensitivity and stays unproved. Pure.
 */
export function missingSurface(
  output: string,
  addedFiles: readonly string[],
  changedFiles: readonly string[],
  providedNames?: ReadonlySet<string>,
): { file?: string; name?: string } | undefined {
  const loadFile = loadFailureFile(output, addedFiles, changedFiles);
  if (loadFile) return { file: loadFile };
  if (!providedNames) return undefined;
  const clean = output.replace(ANSI_ESCAPE, "");
  const candidates = new Set<string>();
  // Candidates normalize to the last segment across both `::` (Rust)
  // and `.` (Go-qualified `calc.Mul`, TS/C# qualified names) — the
  // canonical spellings for a new API in those stacks.
  const grabLast = (pattern: RegExp) => {
    for (const m of clean.matchAll(pattern)) {
      const raw = m[1];
      if (raw) candidates.add(raw.split(/::|\./).pop() ?? raw);
    }
  };
  grabLast(/\bundefined:\s*([A-Za-z_$][\w$.]*)/g);
  grabLast(/cannot find (?:function|value|name|trait|struct|enum|constant)?\s*`([\w:]+)`/g);
  grabLast(/unresolved import\s*`([\w:]+)`/g);
  grabLast(/symbol:\s*(?:method\s+|variable\s+|constructor\s+|class\s+)?([A-Za-z_$][\w$]*)/g);
  grabLast(/name '([^']+)' is not defined/g);
  grabLast(/\b([A-Za-z_$][\w$]*) is not defined/g);
  grabLast(/does not provide an export named '([^']+)'/g);
  // TS2305: `Module '"./calc"' has no exported member 'mul'`.
  grabLast(/has no exported member\s+['"]([\w$]+)['"]/g);
  // C# CS0117/CS1061: `'Calc' does not contain a definition for 'Mul'`.
  grabLast(/does not contain a definition for '([^']+)'/g);
  grabLast(/cannot import name '([^']+)'/g);
  // `module 'helpers' has no attribute 'mul'`: only this change's own
  // module counts — the attribute must belong to a changed file.
  const noAttr = /module '([^']+)' has no attribute '([^']+)'/i.exec(clean);
  if (noAttr) {
    const leaf = noAttr[1].split(".").pop() ?? noAttr[1];
    const stems = changedFiles.map((rel) => (rel.split("/").pop() ?? rel).replace(/\.[^./]+$/, ""));
    if (stems.includes(leaf)) candidates.add(noAttr[2]);
  }
  for (const name of candidates) {
    if (providedNames.has(name)) return { name };
  }
  return undefined;
}

/** One failing test identity parsed from runner output. Pure. */
export interface FailingTest {
  /** Test name as the runner printed it (`adds`, `TestAdds`, `tests::adds`, `AddTest.adds`, `test_calc.py::test_adds` …). */
  id: string;
  /** File the output itself attributed the failure to, when it named one. */
  file?: string;
}

/** The leaf name a baseline delta compares: `path::test_x` → `test_x`, `Class.method` → `method`, `mod::test` → `test`. */
function failingKey(id: string): string {
  const leaf = id.split("::").pop() ?? id;
  return leaf.includes(".") ? (leaf.split(".").pop() ?? leaf) : leaf;
}

function cleanTestName(raw: string): string {
  return raw
    .trim()
    .replace(/\s*\([\d.]+\s*(?:ms|s|sec|seconds?)\)\s*$/, "")
    .replace(/\s+[\d.]+\s*(?:ms|s|sec|seconds?)$/, "")
    .replace(/:$/, "")
    .trim();
}

function looksLikePath(s: string): boolean {
  return !/\s/.test(s) && s.includes("/") && /\.[a-zA-Z]+(?::\d+)*$/.test(s.replace(/:\d+:\d+$/, ""));
}

function outputFile(p: string): string {
  return p
    .trim()
    .replace(/^\.\//, "")
    .replace(/:\d+:\d+$/, "")
    .replace(/:\d+$/, "");
}

/**
 * The failing test identities in one runner's output — the structured
 * failure lines of the runners Contract detects (Node spec/TAP, Jest,
 * Vitest, pytest, Cargo, Go, Maven Surefire, Gradle, Mocha), never a
 * substring coincidence: a PASS line or an unrelated failure that merely
 * mentions a filename yields no identity for that file. A failure naming
 * only a file (a suite that died loading) yields none either — no named
 * test ran. Pure.
 */
export function failingTests(output: string, setParams?: ReadonlySet<string>): FailingTest[] {
  const byKey = new Map<string, FailingTest>();
  const add = (rawId: string, file?: string) => {
    const id = cleanTestName(rawId);
    if (!id || looksLikePath(id) || id.toLowerCase() === "failing tests") return;
    const cleanFile = file ? outputFile(file) : undefined;
    const key = `${cleanFile ?? ""}\0${failingKey(id)}`;
    if (!byKey.has(key)) byKey.set(key, cleanFile ? { id, file: cleanFile } : { id });
  };
  let currentFile: string | undefined;
  let tapFile: string | undefined;
  let cargoFailures = false;
  // Mocha's numbered failure list names the suite first and the test title
  // on the next, deeper-indented line — the identity is the pair, and its
  // leaf (failingKey) is the declared test name.
  let mochaSuite: string | undefined;
  for (const line of output.replace(ANSI_ESCAPE, "").split("\n")) {
    const t = line.trim();
    if (!t) continue;
    let m: RegExpExecArray | null;
    // Cargo's section header names the integration-test binary's source file.
    if ((m = /^Running\s+(\S+\.rs)\b/.exec(t))) {
      currentFile = m[1];
      cargoFailures = false;
      continue;
    }
    // Jest/Vitest suite headings: failures beneath inherit the file.
    if ((m = /^(FAIL|PASS)\s+(\S+)(?:\s+>\s+(.+))?$/.exec(t))) {
      currentFile = m[2];
      if (m[1] === "FAIL" && m[3]) add(m[3], currentFile);
      continue;
    }
    if ((m = /^●\s+(.+)$/.exec(t))) {
      if (!m[1].startsWith("Console")) add(m[1], currentFile);
      continue;
    }
    if ((m = /^[×✗✖]\s+(\S+)\s+>\s+(.+)$/.exec(t))) {
      add(m[2], m[1]);
      continue;
    }
    // Node's spec reporter locates each failing test before printing it.
    if ((m = /^test at\s+(.+?):\d+:\d+$/.exec(t))) {
      currentFile = m[1];
      continue;
    }
    // TAP (node --test on older Node): the file is the outer subtest.
    if ((m = /^# Subtest:\s+(.+)$/.exec(t))) {
      const indent = line.length - line.trimStart().length;
      if (indent === 0) tapFile = looksLikePath(m[1].trim()) ? m[1].trim() : undefined;
      continue;
    }
    if ((m = /^\s*not ok\s+\d+\s+-\s+(.+)$/.exec(line))) {
      add(m[1], tapFile ?? currentFile);
      continue;
    }
    // pytest's short summary: `FAILED <nodeid> - <reason>`.
    if ((m = /^FAILED\s+(\S+)\s+-/.exec(t))) {
      add(m[1], m[1].split("::")[0]);
      continue;
    }
    // unittest (Contract's own detected Python default): the summary
    // names `FAIL: test_x (module.Class.test_x)` — identity is
    // Class.method, whose leaf is the declared `def test_x` name.
    if ((m = /^(?:FAIL|ERROR):\s+(\S+)\s+\(([\w.]+)\)/.exec(t))) {
      // unittest prints the full dotted path incl. the method
      // (`test_calc.TestCalc.test_adds`); a bare class gets the method appended.
      add(m[2].endsWith(`.${m[1]}`) ? m[2] : `${m[2]}.${m[1]}`);
      continue;
    }
    // Go, and verbose/quiet Cargo.
    if ((m = /^--- FAIL:\s+(\S+)/.exec(t))) {
      add(m[1]);
      continue;
    }
    // XCTest: `Test Case '-[CalcTests testAdds]' failed (0.001 seconds)` —
    // identity Class.method, whose leaf is the declared `func testAdds`.
    if ((m = /Test Case '-\[([\w.]+)\s+(\w+)\]' failed/.exec(t))) {
      add(`${m[1]}.${m[2]}`);
      continue;
    }
    // Swift Testing: `✘ Test adds() recorded an issue at …` — real
    // runners print the name unquoted with `()` (captured from
    // `swift test`); a parameterized test prints its arguments
    // (`paramAdds(a:b:c:)`), kept in the identity so rows are fresh
    // (the declared-name match strips them). The ✘ glyph is outside
    // the Node-spec set below.
    if ((m = /^[✘✗×✖]\s+Test\s+"?(\w+)(\([^)]*\))?"?\s+(?:recorded|failed)\b/.exec(t))) {
      // Empty `()` is the plain spelling (identity is the bare name);
      // parameterized labels stay, and the row VALUES from
      // `with N arguments x → 3` join the identity after them —
      // label-only identities collapse every row into one, so a new
      // failing row on an already-red parent could never prove
      // (captured from real `swift test` output).
      const labels = m[2] && m[2] !== "()" ? m[2] : "";
      // Greedy to the FINAL `at file:line:col:` (a string argument can
      // itself contain a location-shaped substring), and canonicalized:
      // Dictionary/Set arguments print in per-process hash-seed order,
      // so verbatim values made one row's identity differ between the
      // baseline and today runs — a false proof (verified: same dict
      // row prints in different orders across two real swift runs).
      const rawValues = /arguments?\s+(.+)\s+at\s+\S+:\d+:\d+:/.exec(t)?.[1];
      // Canonicalize hash-ordered printings only: dictionary-shaped
      // brackets (top-level `k: v` pairs) and brackets whose owning
      // parameter is declared `Set<…>` (plumbed via setParams — output
      // alone cannot tell a Set from an Array, and sorting ordered
      // arrays collapses distinct rows). Applied to EVERY bracket
      // group in the part (a tuple's second dictionary counts too),
      // recursively, quote-aware so brackets inside string literals
      // are inert.
      const hasTopLevelColon = (e: string): boolean => {
        let quote: string | undefined;
        let depth = 0;
        for (let i = 0; i < e.length; i++) {
          const ch = e[i];
          if (quote) {
            if (ch === "\\") i++;
            else if (ch === quote) quote = undefined;
            continue;
          }
          if (ch === "'" || ch === '"') quote = ch;
          else if (ch === "(" || ch === "[" || ch === "{") depth++;
          else if (ch === ")" || ch === "]" || ch === "}") depth--;
          else if (ch === ":" && depth === 0) return true;
        }
        return false;
      };
      const canonPart = (part: string, forceSort = false): string => {
        let result = "";
        let rest = part;
        for (;;) {
          let quote: string | undefined;
          let bracket = -1;
          for (let i = 0; i < rest.length; i++) {
            const ch = rest[i];
            if (quote) {
              if (ch === "\\") i++;
              else if (ch === quote) quote = undefined;
              continue;
            }
            if (ch === "'" || ch === '"') quote = ch;
            else if (ch === "[") {
              bracket = i;
              break;
            }
          }
          if (bracket < 0) {
            result += rest;
            break;
          }
          const end = balancedEnd(rest, bracket);
          const elems = topLevelParts(rest.slice(bracket + 1, end - 1)).map((e) => canonPart(e.trim()));
          const ordered = forceSort || (elems.length > 0 && elems.every(hasTopLevelColon)) ? [...elems].sort() : elems;
          result += rest.slice(0, bracket) + `[${ordered.join(", ")}]`;
          rest = rest.slice(end);
        }
        return result;
      };
      const values = rawValues
        ? topLevelParts(rawValues)
            .map((p) => {
              const part = p.trim();
              const label = /^([A-Za-z_]\w*)\s*→/.exec(part)?.[1] ?? "";
              return canonPart(part, setParams?.has(label) ?? false);
            })
            .join(", ")
        : undefined;
      add(`${m[1]}${labels}${values ? `[${values}]` : ""}`);
      continue;
    }
    if ((m = /^test\s+(\S+)\s+\.\.\.\s+FAILED$/.exec(t))) {
      add(m[1], currentFile);
      continue;
    }
    if ((m = /^([\w:]+)\s+--- FAILED$/.exec(t))) {
      add(m[1], currentFile);
      continue;
    }
    if (t === "failures:") {
      cargoFailures = true;
      continue;
    }
    if (cargoFailures) {
      if (/^----\s/.test(t) || /^test result:/.test(t)) cargoFailures = false;
      else if (/^[\w:]+$/.test(t)) add(t, currentFile);
      continue;
    }
    // Maven Surefire: `[ERROR] method(Class) … <<< FAILURE!` — a
    // parameterized invocation inserts its row index: `adds[1](Class)`.
    // The row stays in the identity: freshness is by row, so a new
    // @CsvSource row in an existing method can prove (its leaf variant
    // still matches the declared method name for attribution).
    if ((m = /^\[ERROR\]\s+(\w+)(?:\[(\d+)\])?\(([\w.$]+)\)\s.*<<< (?:FAILURE|ERROR)/.exec(t))) {
      add(m[2] ? `${m[3]}.${m[1]}[${m[2]}]` : `${m[3]}.${m[1]}`);
      continue;
    }
    // Gradle: `Class > method FAILED`
    if ((m = /^([\w.$]+)\s+>\s+(.+?)\s+FAILED$/.exec(t))) {
      add(`${m[1]}.${m[2]}`);
      continue;
    }
    // Node spec / Vitest failure glyphs.
    if ((m = /^[✖×✗]\s+(.+)$/.exec(t))) {
      add(m[1], tapFile ?? currentFile);
      continue;
    }
    // Mocha's numbered failure list: suite line, then the indented title.
    if ((m = /^ {2}\d+\)\s+(.+)$/.exec(line))) {
      mochaSuite = cleanTestName(m[1]);
      continue;
    }
    if (mochaSuite) {
      const title = /^ {4,}(.+):\s*$/.exec(line)?.[1];
      if (title) add(`${mochaSuite}.${title.trim()}`, currentFile);
      mochaSuite = undefined;
      if (title) continue;
    }
    // VSTest: `  Failed TestName [1 ms]`; a theory row carries its
    // arguments (`Failed CalcTests.Adds(a: 1, b: 2) [2 ms]`) — kept in
    // the identity so row growth is fresh, stripped for declared-match.
    // The duration bracket is content-free (`[< 1 ms]` for fast rows —
    // a `[\d.]+` requirement made row proofs timing-flaky) and the verb
    // is the runner's localized per-test failure word (captured from
    // real dotnet test output per locale: Fehler, Con error,
    // Non superato, Com falha — not the summary words guessed first).
    // Arguments anchor to the trailing duration bracket, never the
    // first `)`: a string argument containing `)` (`s: "a)b"`) and
    // MSTest's space before args (`StrArg ("plain")`) both parse.
    if ((m = /^\s*(?:Failed|Échoué|Fehler|Con error|Non superato|Com falha|\u5931\u6557|\u5931\u8d25|실패)\s+([A-Za-z_][\w.]*.*)\s+\[[^\]]*\]\s*$/.exec(line))) {
      add(m[1].trim(), currentFile);
      continue;
    }
  }
  return [...byKey.values()];
}

/** Test names a test file declares, across the stacks Contract detects — the names its failures can be attributed by. Pure. */
export function declaredTestNames(text: string): Set<string> {
  const names = new Set<string>();
  const src = stripComments(text);
  const grab = (pattern: RegExp, group: number, from: string = src) => {
    for (const m of from.matchAll(pattern)) {
      const n = m[group]?.trim();
      if (n) names.add(n);
    }
  };
  grab(/\b(?:test|it|specify)\s*(?:\.\s*\w+\s*|\([^)]*\)\s*)*\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g, 2);
  grab(/\bdef\s+(test_\w+)\s*\(/g, 1);
  grab(/\bfunc\s+(Test\w+)\s*\(/g, 1);
  // XCTest's lowercase zero-argument `func test…()` (Go's capital-Test
  // grab above is a different convention in a different file kind; the
  // empty parens keep argument-taking helpers out, as the runner does).
  grab(/\bfunc\s+(test\w+)\s*\(\s*\)/g, 1);
  // Rust attributes start with `#`, which comment-stripping would eat; strip
  // only `//` whole-line comments for this pattern's source.
  const rustSrc = text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^[ \t]*\/\/.*$/gm, "");
  grab(/#\s*\[\s*(?:[\w:]+\s*::\s*)?\w*test\w*\s*\][\s\S]{0,240}?(?:pub\s+)?(?:async\s+)?fn\s+(\w+)\s*\(/g, 1, rustSrc);
  // Swift Testing's async forms (`@Test func x() async {`) declare
  // through the same grab: async/throws between `)` and the body.
  grab(/@(?:Test|ParameterizedTest|RepeatedTest|Theory|Fact)\b[\s\S]{0,300}?(?:void|[\w<>[\]]+)\s+(\w+)\s*\([^)]*\)\s*(?:async\s+)?(?:throws[^{]*)?(?:\{|=>)/g, 1);
  // xUnit's bracket form: `[Fact]`/`[Theory]` (possibly with [InlineData]
  // rows between attribute and method), whose methods the @-grab above
  // cannot see — without this, attribution fell back to filename stems.
  grab(/\[(?:Fact|Theory)\b[^\]]*\][\s\S]{0,300}?(?:void|Task|[\w<>[\],]+)\s+(\w+)\s*\([^)]*\)\s*(?:\{|=>)/g, 1);
  // Swift Testing declarations by balanced scan: the regex grabs'
  // [^)]* stops at the first inner paren — tuple-typed parameters
  // (`pair: (Int, Int)`), closures, and default-call arguments all
  // truncate there and the test was never declared at all.
  for (const m of src.matchAll(/@Test\b/g)) {
    const open = src.indexOf("(", m.index);
    const funcAt = src.indexOf("func", m.index);
    // Attribute parens only when they precede `func`; a bare `@Test`
    // followed by `func name(...)` must not balance-skip the signature.
    const from = open >= 0 && open - m.index <= 40 && (funcAt < 0 || open < funcAt) ? balancedEnd(src, open) : m.index + 5;
    const fm = /\bfunc\s+(\w+)\s*\(/.exec(src.slice(from, from + 300));
    if (fm) names.add(fm[1]);
  }
  return names;
}

/**
 * Argument labels whose declared Swift type is `Set<…>` in this text.
 * Set printings are hash-seed ordered per process exactly like
 * Dictionary printings, so their elements canonicalize in row
 * identities — but output alone cannot tell a Set from an Array, and
 * sorting arrays would collapse distinct ordered rows. The declared
 * type is the only sound distinguisher. Pure (balanced-paren scan).
 */
export function declaredSetParams(text: string): Set<string> {
  const labels = new Set<string>();
  const src = stripComments(text);
  for (const m of src.matchAll(/\bfunc\s+\w+\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    const end = balancedEnd(src, open);
    for (const p of topLevelParts(src.slice(open + 1, end - 1))) {
      const pm = /^\s*(?:([A-Za-z_]\w*)\s+)?([A-Za-z_]\w*)\s*:\s*(.+)$/s.exec(p.trim());
      if (!pm) continue;
      const label = pm[1] && pm[1] !== "_" ? pm[1] : pm[2];
      if (/^(Swift\.)?Set\s*</.test(pm[3].trim())) labels.add(label);
    }
  }
  return labels;
}

/**
 * Execution evidence from runner output — the participation half of the
 * verdict the static case count cannot supply. A test command that exits
 * 0 having executed nothing (`"test": "true"`, `--passWithNoTests`,
 * `Ran 0 tests`, make's "Nothing to be done") once counted as "tests ran"
 * and PASSed on deliberately broken code. Zero-exec outputs veto; known
 * runner summaries yield an executed count; anything else with output
 * counts as ran (a custom runner's output is its evidence).
 */
export function zeroExecOutput(output: string): boolean {
  if (/\bRan 0 tests\b/.test(output)) return true;
  if (/NO TESTS RAN/.test(output)) return true;
  if (/Nothing to be done/.test(output)) return true;
  if (/No test files? found/i.test(output)) return true;
  if (/\bno tests? (?:ran|executed|were executed|found)\b/i.test(output)) return true;
  if (/\[no test files\]/.test(output) && !/^ok\s/m.test(output)) return true;
  // Mocha: "0 passing" (its zero case) — with tests failing, "0 passing,
  // 2 failing" still executed, so only the no-failing shape is zero-exec.
  if (/^\s*0 passing\b/.test(output) && !/\b\d+ failing\b/.test(output)) return true;
  // AVA's zero case prints no "tests passed" line at all, but a literal
  // "0 tests passed" (custom reporters) executed nothing.
  if (/^0 tests? passed\b/m.test(output)) return true;
  return false;
}

/** Executed-test count parsed from a known runner's summary, or undefined when the output carries no recognisable count. */
export function executedTestCount(output: string): number | undefined {
  let m: RegExpExecArray | null;
  // Structured reports first: a JUnit XML document's testcase elements are
  // the executed set verbatim, whatever its human-readable text contains.
  const junit = parseJUnitReport(output);
  if (junit) return junit.executed;
  if ((m = /Ran (\d+) tests?/.exec(output))) return Number(m[1]);
  if ((m = /# tests (\d+)/.exec(output))) return Number(m[1]);
  if ((m = /ℹ tests (\d+)/.exec(output))) return Number(m[1]);
  // Mocha: "N passing" plus an optional "N failing" line.
  if ((m = /(\d+) passing\b/.exec(output))) return Number(m[1]) + Number(/(\d+) failing\b/.exec(output)?.[1] ?? 0);
  // AVA: "N tests passed" / "N tests failed" (also "N test passed").
  const avaPassed = /(\d+) tests? passed\b/.exec(output)?.[1];
  const avaFailed = /(\d+) tests? failed\b/.exec(output)?.[1];
  if (avaPassed !== undefined || avaFailed !== undefined) return Number(avaPassed ?? 0) + Number(avaFailed ?? 0);
  // Jest/Vitest summary lines: "Tests: 3 passed, 1 total" / "Tests  3 passed | 1 skipped (4)".
  const summaryLine = /(?:^|\n)\s*Tests?:?\s+([^\n]*(?:passed|failed)[^\n]*)/.exec(output);
  if (summaryLine) {
    const passed = Number(/(\d+) passed/.exec(summaryLine[1])?.[1] ?? 0);
    const failed = Number(/(\d+) failed/.exec(summaryLine[1])?.[1] ?? 0);
    return passed + failed;
  }
  // pytest's closing line carries per-outcome counts.
  let pytest = 0;
  let pytestSeen = false;
  for (const mm of output.matchAll(/(\d+) (passed|failed|errors?|xfailed)\b/g)) {
    pytest += Number(mm[1]);
    pytestSeen = true;
  }
  if (pytestSeen) return pytest;
  // Cargo prints one "test result:" line per crate; executed sums them.
  let cargo = 0;
  let cargoSeen = false;
  for (const mm of output.matchAll(/test result:.*?= (\d+) passed; (\d+) failed/g)) {
    cargo += Number(mm[1]) + Number(mm[2]);
    cargoSeen = true;
  }
  if (cargoSeen) return cargo;
  // Swift prints per-suite counts and a final total: the last is the run's.
  const swift = [...output.matchAll(/Executed (\d+) tests/g)];
  if (swift.length > 0) return Number(swift[swift.length - 1][1]);
  // VSTest summary: "Passed!  - Failed: 0, Passed: 3, Skipped: 0, Total: 3".
  if ((m = /Failed:\s+(\d+),\s+Passed:\s+(\d+)/.exec(output))) return Number(m[1]) + Number(m[2]);
  // `go test -v` names every test it runs.
  const goRuns = output.match(/^=== RUN\s+/gm);
  if (goRuns) return goRuns.length;
  return undefined;
}

/**
 * Executed count from runner-written JUnit report files inside the judged
 * copy (Gradle/Maven `test-results`/`surefire-reports` and kin) — the
 * structured alternative to stdout grammar: a runner that writes no
 * report (or writes one with zero executed cases) proves nothing by
 * banner text. Bounded walk; unreadable/oversize reports are ignored and
 * the caller falls back to output evidence.
 */
export function executedFromReportFiles(copyRoot: string): number | undefined {
  const REPORT_DIRS = new Set(["test-results", "surefire-reports", "failsafe-reports", "test-reports"]);
  let total = 0;
  let seen = false;
  let files = 0;
  const walk = (dir: string, rel: string, depth: number): void => {
    if (depth > 5 || files > 200) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (files > 200) return;
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (e.name === "node_modules" || e.name === ".git") continue;
        walk(path.join(dir, e.name), childRel, depth + 1);
      } else if (/\.xml$/i.test(e.name) && childRel.split("/").some((s) => REPORT_DIRS.has(s))) {
        files++;
        try {
          const at = path.join(dir, e.name);
          if (fs.statSync(at).size > 4 * 1024 * 1024) continue;
          const summary = parseJUnitReport(fs.readFileSync(at, "utf8"));
          if (summary) {
            seen = true;
            total += summary.executed;
          }
        } catch {
          /* unreadable report: output evidence decides */
        }
      }
    }
  };
  walk(copyRoot, "", 0);
  return seen ? total : undefined;
}

export function testsRanEvidence(output: string): boolean {
  if (zeroExecOutput(output)) return false;
  const count = executedTestCount(output);
  if (count !== undefined) return count > 0;
  // Unrecognised runner: its own output is the evidence — but npm's
  // banner (the `> pkg test` / `> true` echo lines and notices) is not
  // output, it is npm announcing a silent script. Strip it before
  // judging emptiness, or `"test": "true"` reads as a suite that ran.
  const own = output
    .split("\n")
    .filter((line) => line.trim() !== "" && !/^npm (?:notice|warn|error)/.test(line) && !/^> /.test(line))
    .join("\n");
  return own.trim().length > 0;
}

/**
 * A test file's normalised assertion corpus: every assertion call
 * (balanced-paren slice, whitespace collapsed, quotes unified) plus
 * Python bare `assert` statements, sorted. A formatter's rewrapping or
 * quote flip leaves the corpus identical (exempt, as a refactor must
 * be); rewriting `assert.equal(x, 3)` to `assert.ok(x > 0)` changes it —
 * same case/assert counts, so the weakening ledger saw no delta and the
 * file owed no fail-before proof. Corpus-changed files owe proof now.
 */
export function assertionCorpus(text: string): string[] {
  const unified = stripComments(text).replace(/'([^'\n]*)'/g, '"$1"');
  // Whitespace-presence-insensitive outside string literals: a
  // formatter inserting the space after a comma (`add(1,2)` →
  // `add(1, 2)`) must not read as an assertion change, while spacing
  // inside a string literal is content and stays.
  const squash = (s: string): string => {
    let out = "";
    let quote: string | undefined;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (quote) {
        out += ch;
        if (ch === "\\") out += s[++i] ?? "";
        else if (ch === quote) quote = undefined;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === "`") quote = ch;
      else if (/\s/.test(ch)) continue;
      out += ch;
    }
    return out;
  };
  // Simple literal bindings (`const expected = 2`) substituted into
  // assertion slices (outside string literals): tampering the expected
  // constant to match buggy output then changes the corpus — the classic
  // weaken-in-place the call text alone cannot see — while renaming the
  // constant (same literal) leaves the corpus identical.
  const literals = new Map<string, string>();
  for (const lm of unified.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(-?(?:0x[\da-fA-F]+|\d+(?:\.\d+)?)|"(?:[^"\\]|\\.)*"|true|false)\s*(?:;|\n)/gm)) {
    literals.set(lm[1], lm[2]);
  }
  const substituteLiterals = (slice: string): string => {
    if (literals.size === 0) return slice;
    let outText = "";
    let quote: string | undefined;
    for (let i = 0; i < slice.length; i++) {
      const ch = slice[i];
      if (quote) {
        outText += ch;
        if (ch === "\\") outText += slice[++i] ?? "";
        else if (ch === quote) quote = undefined;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === "`") {
        quote = ch;
        outText += ch;
        continue;
      }
      if (/[A-Za-z_$]/.test(ch)) {
        let j = i + 1;
        while (j < slice.length && /[\w$]/.test(slice[j])) j++;
        const word = slice.slice(i, j);
        outText += literals.get(word) ?? word;
        i = j - 1;
        continue;
      }
      outText += ch;
    }
    return outText;
  };
  const out: string[] = [];
  const re = /(?:\bassert(?:\.\w+|\w)*|\bexpect|#expect\b|\bAssert\.\w+|\brequire\.\w+|\bverify)\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(unified))) {
    const open = unified.indexOf("(", m.index);
    const end = balancedEnd(unified, open);
    if (end < 0) continue;
    out.push(squash(substituteLiterals(unified.slice(m.index, end))));
  }
  for (const line of unified.split("\n")) {
    const mm = /^\s*assert\s+(.+)$/.exec(line);
    if (mm && !/^\s*assert\s*\(/.test(line)) out.push(`assert${squash(mm[1])}`);
  }
  return out.sort();
}

/** Whether the assertion corpus differs in either direction (multiset): additions, removals, or rewrites at equal counts. */
export function corpusChanged(curText: string, baseText: string): boolean {
  const a = assertionCorpus(curText);
  const b = assertionCorpus(baseText);
  if (a.length !== b.length) return true;
  return a.some((c, i) => c !== b[i]);
}

/** Whether today's corpus adds an assertion expression the base corpus lacks (multiset difference). Pure removals/moves are the ledger's business, not new proof obligations. */
export function corpusAddsAssertion(curText: string, baseText: string): boolean {
  const counts = new Map<string, number>();
  for (const c of assertionCorpus(baseText)) counts.set(c, (counts.get(c) ?? 0) + 1);
  for (const c of assertionCorpus(curText)) {
    const n = counts.get(c) ?? 0;
    if (n === 0) return true;
    counts.set(c, n - 1);
  }
  return false;
}

/**
 * Harness classification beyond name patterns: a changed file that
 * existed at the base, carries a support name (a test/mock/fake/stub
 * token — `src/testClient.mjs`, `src/mockServer.mjs`), and whose
 * importers today are only tests (or already-classified harness) is
 * harness: such stubs defeated both the base overlay (today's harness
 * is overlaid so the proof runs under it) and the proof cache (a stub
 * turned canned between gates rode a cached proof earned under the
 * delegating helper). The support-name requirement is load-bearing:
 * importers-only-tests alone would classify the module under test
 * itself, whose only importers are usually its tests. Textual import
 * scan over the listed tree, resolved the way the importers spell it
 * (relative specs against the importer, Python dotted modules). Pure
 * given `readText`.
 */
export function classifyHarnessRels(args: {
  changed: readonly string[];
  baseFiles: ReadonlySet<string>;
  listed: readonly string[];
  readText: (rel: string) => string | undefined;
}): Set<string> {
  const harness = new Set(args.changed.filter((rel) => isHarnessLike(rel)));
  const relOf = (rel: string): string => rel.replace(/\.[^./]+$/, "");
  const moduleOf = (rel: string): string => relOf(rel).replace(/\//g, ".");
  const importersOf = new Map<string, Set<string>>();
  const link = (cand: string, importer: string): void => {
    if (!importersOf.has(cand)) importersOf.set(cand, new Set());
    importersOf.get(cand)?.add(importer);
  };
  for (const imp of args.listed) {
    const text = args.readText(imp);
    if (text === undefined) continue;
    const targets = new Set<string>();
    for (const m of text.matchAll(/(?:from\s+|import\s+|require\s*\(|import\s*\(|export\s+(?:\*|\w+\s*,\s*\w+|\w+)\s+from\s+)['"]([^'"]+)['"]/g)) {
      const spec = m[1];
      targets.add(
        spec.startsWith(".") ? path.posix.normalize(path.posix.join(path.posix.dirname(imp), spec)) : spec,
      );
    }
    for (const m of text.matchAll(/^\s*(?:from|import)\s+([\w.]+)/gm)) targets.add(m[1]);
    for (const cand of args.changed) {
      if (cand === imp) continue;
      if (targets.has(cand) || targets.has(relOf(cand)) || targets.has(moduleOf(cand))) link(cand, imp);
    }
  }
  // Importers-only-tests alone would classify the implementation under
  // test itself: a leaf module's only importers are its tests, and
  // overlaying today's implementation onto the base destroys the proof.
  // Classification additionally requires a support *name* — a
  // test/mock/fake/stub/… token in the basename or a path segment
  // (`src/testClient.mjs`, `src/mockServer.mjs`) — the shape of the
  // stubbing helpers this exists to catch, and never a module-under-
  // test name.
  const SUPPORT_TOKENS = new Set([
    "test", "tests", "mock", "mocks", "fake", "fakes", "stub", "stubs", "spy", "dummy", "fixture", "fixtures", "double", "doubles", "helper", "helpers", "support",
  ]);
  const supportNamed = (rel: string): boolean => {
    const tokens = rel
      .split("/")
      .flatMap((seg) => seg.replace(/\.[^./]+$/, "").split(/[^A-Za-z]+|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/))
      .map((t) => t.toLowerCase())
      .filter(Boolean);
    return tokens.some((t) => SUPPORT_TOKENS.has(t));
  };
  let grew = true;
  while (grew) {
    grew = false;
    for (const cand of args.changed) {
      if (harness.has(cand) || isTestPath(cand) || !args.baseFiles.has(cand)) continue;
      if (!supportNamed(cand)) continue;
      const imps = importersOf.get(cand);
      if (!imps || imps.size === 0) continue;
      if ([...imps].every((i) => isTestPath(i) || harness.has(i))) {
        harness.add(cand);
        grew = true;
      }
    }
  }
  return harness;
}

/**
 * The parsed failures belonging to one test file: named by the output itself
 * (path or basename), by a test name the file declares, or by the class its
 * filename names (JUnit). When the output *does* attribute a failure to a
 * file, that attribution is authoritative — a failure named for another
 * file is never re-attributed by a coincidentally shared test name. Pure.
 */
export function failingForFile(
  failures: readonly FailingTest[],
  rel: string,
  declaredNames: ReadonlySet<string>,
): FailingTest[] {
  const base = rel.split("/").pop() ?? rel;
  const stem = base.replace(/\.[^./]+$/, "") || base;
  const fileMatches = (file: string): boolean => {
    const clean = file.replace(/^\.\//, "");
    return clean === rel || clean.endsWith(`/${rel}`) || clean.endsWith(`/${base}`);
  };
  // Row-aware declared-match: a subcase/row identity (`TestAdds/new_row`,
  // `CalcTest.adds[2]`, `CalcTests.Adds(a: 1)`) belongs to the declared
  // parent test — attribution by parent, freshness by the full identity
  // (in failBeforeVerdict), so row growth in an existing declaration proves.
  const declaredMatch = (f: FailingTest): boolean => {
    const leaf = failingKey(f.id);
    const variants = [f.id, leaf, leaf.replace(/\[\d+\]$/, ""), leaf.replace(/\s*\(.*$/, ""), f.id.split("/")[0] ?? ""];
    return variants.some((v) => declaredNames.has(v));
  };
  return failures.filter((f) => {
    if (f.file) return fileMatches(f.file);
    if (declaredMatch(f)) return true;
    return f.id.split(/[^A-Za-z0-9_$]+/).includes(stem);
  });
}

/**
 * Output that says an assertion actually failed (the fallback proof when
 * a runner prints no attributable identity). One signature for the run
 * and the baseline alike — XCTest (`XCTAssertEqual failed`) and Swift
 * Testing (`Expectation failed`, `recorded an issue`) spell it their own
 * ways, and a signature missing a runner made its baseline read clean.
 */
const ASSERT_SIGNATURE = /AssertionError|ERR_ASSERTION|panicked at|Assertion failed|XCTAssert\w* failed|Expectation failed|recorded an issue|Assert\.\w+\(\)\s+Failure/i;

export type FailBeforeReason =
  | "proved"
  | "missing-surface"
  | "timeout"
  | "aborted"
  | "baseline-interrupted"
  | "load"
  | "compile"
  | "passes-on-base"
  | "unattributed";

/** Whether `current` is its base text with lines only removed (a move/consolidation edit). Pure. */
export function onlyRemovals(base: string, current: string): boolean {
  const counts = new Map<string, number>();
  for (const line of base.split("\n")) {
    const t = line.trim();
    if (t) counts.set(t, (counts.get(t) ?? 0) + 1);
  }
  for (const line of current.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    const n = counts.get(t) ?? 0;
    if (n === 0) return false;
    counts.set(t, n - 1);
  }
  return true;
}

/**
 * The one fail-before proof rule, for every runner: the overlaid run must
 * carry a failing test identity attributable to this file whose name this
 * file did not already declare at the base — a delta against the file's own
 * base, so a suite already red at baseline cannot lend its failures to a
 * vacuous test (which produces no identity at all). A compile/load death
 * (no executed test) proves nothing either — with one attribution: when
 * the death is missing surface this change itself provides (a file,
 * export or symbol today's changed sources declare, `missingSurface`),
 * the death is sensitivity to the change's new API, the only proof a
 * new-entry-point behaviour can offer on the base code; a death on
 * surface the change never provides proves nothing. Either way the
 * baseline must not itself be compile/load-dead, or the base suite —
 * not this test — is the broken thing. A file edited by removals only
 * (a case moved to a sibling file, which proves there) needs no new name.
 * The sole fallback: a clean baseline plus a hard assertion signature and
 * no parsed identities at all (a plain-script runner Contract has no line
 * grammar for) — with a red baseline that fallback is exactly the hole this
 * rule exists to close. Pure.
 */
export function failBeforeVerdict(args: {
  run: ShellResult;
  baseline: ShellResult;
  rel: string;
  declaredNames: ReadonlySet<string>;
  /** Names this same file declared at the base revision (empty for a new file). */
  baseDeclaredNames?: ReadonlySet<string>;
  /** The change to this file only removed lines from its base text. */
  onlyRemovals?: boolean;
  /** Failing identities of the no-overlay baseline run; derived from `baseline.output` when omitted. */
  baselineFailures?: readonly FailingTest[];
  addedFiles: readonly string[];
  changedFiles: readonly string[];
  /** Identifiers today's changed sources declare (the surface this change provides), for missing-surface attribution. */
  providedNames?: ReadonlySet<string>;
  /** Swift argument labels declared `Set<…>` in the proved file: their bracket printings canonicalize like dictionaries. */
  setParams?: ReadonlySet<string>;
}): { proved: boolean; reason: FailBeforeReason; loadFile?: string; surfaceName?: string } {
  const { run, baseline } = args;
  if (run.timedOut) return { proved: false, reason: "timeout" };
  if (run.aborted) return { proved: false, reason: "aborted" };
  if (baseline.timedOut || baseline.aborted) return { proved: false, reason: "baseline-interrupted" };
  if (run.exitCode === 0) return { proved: false, reason: "passes-on-base" };
  // Missing-surface attribution (see the rule above): the base run died
  // on surface this change provides, and the baseline itself was not
  // compile/load-dead — sensitivity to the new API is the proof.
  const baselineDead =
    compileFailure(baseline.output) || loadFailureFile(baseline.output, args.addedFiles, args.changedFiles) !== undefined;
  const surface = missingSurface(run.output, args.addedFiles, args.changedFiles, args.providedNames);
  if (surface && !baselineDead) {
    return { proved: true, reason: "missing-surface", loadFile: surface.file, surfaceName: surface.name };
  }
  const loadFile =
    run.exitCode !== 0 ? loadFailureFile(run.output, args.addedFiles, args.changedFiles) : undefined;
  if (loadFile) return { proved: false, reason: "load", loadFile };
  if (compileFailure(run.output)) return { proved: false, reason: "compile" };
  const mine = failingForFile(failingTests(run.output, args.setParams), args.rel, args.declaredNames);
  // Baseline delta: an identity already failing in the no-overlay baseline
  // (same leaf, file-compatible — attributed to the same file or to
  // neither) lends no proof, whatever name this file declares. A failure
  // the baseline attributes to a *different* file is a different identity
  // and stays a delta when this file's run attributes it here.
  const baselineFailures = args.baselineFailures ?? failingTests(baseline.output, args.setParams);
  const beyondBaseline = (f: FailingTest): boolean =>
    !baselineFailures.some((b) => {
      if (failingKey(b.id) !== failingKey(f.id)) return false;
      // Both unattributed, or attributed to the same file: the same
      // identity. Mixed attribution is a different representation of a
      // failure (runners print some failures twice, once bare) — the
      // file-attributed copy is the precise one and stays a delta.
      if (b.file === undefined || f.file === undefined) return b.file === undefined && f.file === undefined;
      return b.file.replace(/^\.\//, "") === f.file.replace(/^\.\//, "");
    });
  const delta = mine.filter(beyondBaseline);
  const baseNames = args.baseDeclaredNames ?? new Set<string>();
  const fresh = delta.some((f) => !baseNames.has(f.id) && !baseNames.has(failingKey(f.id)));
  const subset = args.onlyRemovals === true && delta.length > 0;
  const assertionSignature = ASSERT_SIGNATURE.test(run.output);
  // A clean baseline need not exit 0: empty suites exit 5 under both
  // pytest and unittest ("NO TESTS RAN") — clean means no failing
  // identity and no assertion/compile signature in its output.
  const baselineClean =
    baseline.exitCode === 0 ||
    (baselineFailures.length === 0 &&
      !ASSERT_SIGNATURE.test(baseline.output) &&
      !compileFailure(baseline.output));
  const fallback = baselineClean && failingTests(run.output, args.setParams).length === 0 && assertionSignature;
  return fresh || subset || fallback
    ? { proved: true, reason: "proved" }
    : { proved: false, reason: "unattributed" };
}

/** Whether `current` carries fewer test cases or assertions than the `base`. Pure. */
export function weakeningIssue(rel: string, base: string, current: string): string | undefined {
  const baseCases = countTestCases(base);
  const curCases = countTestCases(current);
  const baseAsserts = countAssertions(base);
  const curAsserts = countAssertions(current);
  if (curCases < baseCases) return `${rel}: fewer test cases than before (${curCases} < ${baseCases})`;
  if (curAsserts < baseAsserts) return `${rel}: fewer assertions than before (${curAsserts} < ${baseAsserts})`;
  return undefined;
}

function tail(text: string, chars = 1_500): string {
  const trimmed = text.trim();
  return trimmed.length <= chars ? trimmed : `…\n${trimmed.slice(-chars)}`;
}

const MAX_FILE_BYTES = 256 * 1024;

function readTextFile(root: string, rel: string): string | undefined {
  try {
    const file = path.join(root, rel);
    if (fs.statSync(file).size > MAX_FILE_BYTES) return undefined;
    return fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/** Saved state of one path in the fail-before base copy, so a per-file test overlay can be undone exactly. */
type PathState = { kind: "absent" } | { kind: "file"; content: Buffer } | { kind: "link"; target: string } | { kind: "other" };

function savePathState(target: string): PathState {
  try {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink()) return { kind: "link", target: fs.readlinkSync(target) };
    if (stat.isFile()) return { kind: "file", content: fs.readFileSync(target) };
    return { kind: "other" };
  } catch {
    return { kind: "absent" };
  }
}

/**
 * Apply formatted bytes from a gate mirror back to the real tree, one
 * listed path at a time (deletions included). A submodule root in the
 * real tree is never replaced wholesale — its working files arrive as
 * individual paths; a gitlink path itself cannot be applied and is
 * named instead. Returns an error string, or undefined on success.
 */
function applyFormattedFiles(copyRoot: string, realRoot: string, rels: readonly string[]): string | undefined {
  for (const rel of rels) {
    const src = path.join(copyRoot, rel);
    const dst = path.join(realRoot, rel);
    let srcStat: fs.Stats;
    try {
      srcStat = fs.lstatSync(src);
    } catch {
      // Deleted by the formatter: delete in the real tree too.
      try {
        fs.rmSync(dst, { recursive: true, force: true });
      } catch (err) {
        return `${rel}: ${err instanceof Error ? err.message : String(err)}`;
      }
      continue;
    }
    try {
      let dstStat: fs.Stats | undefined;
      try {
        dstStat = fs.lstatSync(dst);
      } catch {
        dstStat = undefined;
      }
      if (dstStat?.isDirectory() && fs.existsSync(path.join(dst, ".git"))) {
        return `formatter touched submodule ${rel}, which Contract cannot apply back safely — format it inside the submodule`;
      }
      if (srcStat.isDirectory()) {
        fs.mkdirSync(dst, { recursive: true });
        continue;
      }
      fs.rmSync(dst, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      if (srcStat.isSymbolicLink()) {
        fs.symlinkSync(fs.readlinkSync(src), dst);
      } else if (srcStat.isFile()) {
        fs.copyFileSync(src, dst);
        fs.chmodSync(dst, srcStat.mode & 0o777);
      }
    } catch (err) {
      return `${rel}: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  return undefined;
}

function restorePathState(target: string, saved: PathState): void {
  try {
    if (saved.kind === "absent") {
      fs.rmSync(target, { force: true });
    } else if (saved.kind === "file") {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, saved.content);
    } else if (saved.kind === "link") {
      fs.rmSync(target, { force: true });
      fs.symlinkSync(saved.target, target);
    }
  } catch {
    /* the base copy is throwaway; a failed restore only weakens later proofs in this run */
  }
}

/**
 * Extra environment for gate commands in this repo. Rust builds keep their
 * artifacts in a per-repo target directory under the temp dir, so dependency
 * crates compile once per machine instead of once per gate run; the copies
 * themselves stay fresh. The fail-before base gets a *separate* target keyed
 * by the base revision: sharing one target between the (fixed) gate copy
 * and the base copy lets cargo's mtime fingerprint reuse the fixed test
 * binary in the base — archive-extracted sources carry commit-time mtimes
 * older than that binary, so cargo reads it as fresh and the proof
 * "passes on base" (verified). Main copies are safe under sharing: copied
 * files always carry fresh mtimes.
 */
function repoEnv(root: string, keySuffix = "", targetBase?: string): NodeJS.ProcessEnv {
  if (!fs.existsSync(path.join(root, "Cargo.toml"))) return process.env;
  const key = crypto.createHash("sha256").update(`${fs.realpathSync(root)}\0${keySuffix}`).digest("hex").slice(0, 16);
  // Under the caller's per-run cache root (gate/fail-before pass their
  // disposable cache dir): cargo artifacts are build output from judged
  // code and must not persist in a shared per-process target either.
  const targetDir = path.join(targetBase ?? path.join(privateTempRoot(), "contract-cargo-target"), key);
  fs.mkdirSync(targetDir, { recursive: true });
  return { ...process.env, CARGO_TARGET_DIR: targetDir };
}

/** The one env allowlist lives in sandbox.ts (`envNameAllowed`): gate commands inherit toolchain/locale plumbing only, plus config `gateEnv` names. */

/**
 * The environment gate commands run with: an allowlist (above) plus any
 * names config `gateEnv` passes through. Gate commands are project (and
 * builder-edited) scripts running unattended; a suite that needs a
 * credential should carry a fixture, not inherit the human's.
 */
export function gateCommandEnv(base: NodeJS.ProcessEnv = process.env, extraAllow: readonly string[] = []): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of Object.keys(base)) {
    if (envNameAllowed(key, extraAllow)) env[key] = base[key];
  }
  // One-shot runners: gate commands are unattended and must terminate.
  // CI=true is the switch Vitest/Jest et al. honour to run once instead of
  // watching; a user's own config overrides still win for their runners.
  env.CI = "true";
  return env;
}

const CONFIG_MANIFESTS = new Set([
  "package.json",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "settings.gradle",
  "settings.gradle.kts",
  "Cargo.toml",
  "pyproject.toml",
  "Pipfile",
  "setup.cfg",
  "pytest.ini",
  "go.mod",
  "go.work",
  "Makefile",
  "CMakeLists.txt",
  "meson.build",
]);

const LOCKFILES = new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "npm-shrinkwrap.json",
  "bun.lockb",
  "bun.lock",
  "Cargo.lock",
  "go.sum",
  "poetry.lock",
  "uv.lock",
  "Pipfile.lock",
  "composer.lock",
  "Gemfile.lock",
  "flake.lock",
]);

/**
 * Whether a changed file can decide which tests run or which dependency
 * bytes execute: a manifest, a `*config*` file, a `.toml`/`.ini`, a lockfile,
 * or a canonical runner hook (`conftest.py`, `.mocharc.*`, dot-rc files).
 * Their contents belong in the fail-before proof key beside the tests
 * themselves, and today's versions overlay the base run — otherwise
 * excluding the proved test through runner configuration would ride a
 * cached proof, and lockfile changes would swap the executed dependencies
 * under an old proof.
 */
/**
 * The measurement surface of a manifest file: for `package.json` its
 * scripts object (dependency edits are not instrument changes), for a
 * Makefile its recipe lines, for everything else the whole text.
 */
function instrumentSurfaceOf(rel: string, text: string): string {
  const base = rel.split("/").pop() ?? rel;
  if (base === "package.json") {
    try {
      const parsed = JSON.parse(text) as { scripts?: unknown };
      return JSON.stringify(parsed.scripts ?? {});
    } catch {
      return text;
    }
  }
  if (/^(makefile|gnumakefile)$/i.test(base)) {
    return text
      .split("\n")
      .filter((l) => l.startsWith("\t"))
      .join("\n");
  }
  return text;
}

/**
 * Whether a changed manifest's test/build definitions differ from the
 * base revision's. The gate's instruments are builder-editable text;
 * a PASS earned under rewritten scripts must be named, never silent —
 * commit downgrades it to an explicit commit-anyway.
 */
const INSTRUMENT_EXTRA_NAMES = new Set(["angular.json", "deno.json", "deno.jsonc", "composer.json", "Gemfile", "flake.nix"]);

/**
 * Whether a changed file can decide which tests run or which dependency
 * bytes execute — the gate's *instruments*. Deliberately the broad
 * config-like set (every `*config*`, tsconfig included via that rule,
 * manifests, lockfiles, runner rc files), not the narrow manifest list:
 * a changed vitest/jest/tsconfig deciding the suite escaped naming
 * entirely under the narrow set. Unapproved instrument changes fail
 * the gate (see runGateInner); approved ones are pinned by hash.
 */
export function isInstrument(rel: string): boolean {
  const base = rel.split("/").pop() ?? rel;
  return isConfigLike(rel) || INSTRUMENT_EXTRA_NAMES.has(base) || /\.csproj$/i.test(base) || /\.sln$/i.test(base);
}

export function instrumentDiffers(rel: string, baseText: string | null, curText: string | undefined): boolean {
  if (!isInstrument(rel)) return false;
  if (curText === undefined) return baseText !== null;
  if (baseText === null) return true;
  return instrumentSurfaceOf(rel, baseText) !== instrumentSurfaceOf(rel, curText);
}

export function isConfigLike(rel: string): boolean {
  const base = rel.split("/").pop() ?? rel;
  const lower = base.toLowerCase();
  return (
    CONFIG_MANIFESTS.has(base) ||
    base.includes("config") ||
    /\.(toml|ini)$/.test(lower) ||
    lower === "conftest.py" ||
    // requirements files pin the executed dependency bytes exactly like
    // a lockfile does (the venv is linked into copies), so they belong
    // in the proof key beside poetry.lock/uv.lock.
    /^requirements.*\.txt$/.test(lower) ||
    lower.startsWith(".mocharc") ||
    lower === "mocha.opts" ||
    lower === "setup.py" ||
    lower.startsWith("karma.conf") ||
    lower === "gradle.properties" ||
    lower === ".npmrc" ||
    LOCKFILES.has(base) ||
    /^\.[a-z0-9]*rc(\..*)?$/.test(lower)
  );
}

/** Generated dependency lockfiles: byte-hashed and byte-copied, never text-inspected or size-failed. */
export function isLockfile(rel: string): boolean {
  return LOCKFILES.has(rel.split("/").pop() ?? "");
}

/* ====================== frozen instruments (approvals) ====================== */

/** Where a contract's approved-instrument hashes live (change dir, beside gate.json). */
export function instrumentsPath(cwd: string, name: string): string {
  return path.join(changeDir(cwd, name), "instruments.json");
}

/** Approved instrument hashes (`shown path → content hash`) for a contract; {} when none approved yet. */
export function readApprovedInstruments(cwd: string, name: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(instrumentsPath(cwd, name), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

/** Content hashes of the contract's instrument files as they stand now (changed vs base only). */
export async function currentInstrumentHashes(cwd: string, name: string): Promise<Record<string, string>> {
  const change = readChange(cwd, name);
  if (!change) return {};
  const out: Record<string, string> = {};
  for (const repo of resolveRepos(cwd, change.repos ?? [])) {
    const recorded = change.baseShas?.[repo.rel] ?? (repo.rel === "." ? change.baseSha : null);
    for (const rel of await changedFiles(repo.root, validSha(recorded))) {
      if (isInstrument(rel)) out[shownRepoPath(repo.rel, rel)] = await hashFileContent(path.join(repo.root, rel));
    }
  }
  return out;
}

/** Pin the current instrument bytes as human-approved (via /c:approve-instruments). Returns the approved paths. */
export async function approveCurrentInstruments(cwd: string, name: string): Promise<string[]> {
  const hashes = await currentInstrumentHashes(cwd, name);
  writeJson(instrumentsPath(cwd, name), hashes);
  return Object.keys(hashes).sort();
}

const TEST_SUPPORT_SEGMENTS = new Set([
  "fixtures",
  "fixture",
  "__fixtures__",
  "mocks",
  "mock",
  "__mocks__",
  "support",
  "helpers",
  "test-support",
  "test_support",
  "testdata",
  "test-data",
  "testing",
  "testutils",
  "test-utils",
  "testutil",
  "test-util",
]);

/**
 * Whether a changed file can change what the suite *executes* beyond its own
 * assertions: runner config, a test file, or harness/support code (setup
 * files, mocks, fixtures, helpers) that tests import or the runner loads
 * first. This one predicate feeds the oversize naming, the proof key, and
 * the base overlay — today's harness is what a fail-before run must
 * execute, or a setup file mocking the module under test rides a cached
 * proof earned under the old setup. Pure.
 */
export function isHarnessLike(rel: string): boolean {
  if (isConfigLike(rel) || isTestPath(rel)) return true;
  const segments = rel.split("/").map((s) => s.toLowerCase());
  if (segments.some((s) => TEST_SUPPORT_SEGMENTS.has(s))) return true;
  const base = segments[segments.length - 1] ?? "";
  return (
    /^conftest\./.test(base) ||
    /^(setuptests|setup-tests?|test-?setup)\./.test(base) ||
    /\.setup\./.test(base) ||
    /^setup\./.test(base) ||
    /(^|[-_.])mocks?(\.|[-_]|$)/.test(base) ||
    /^fixtures?\./.test(base) ||
    /\.fixtures?\./.test(base) ||
    /(^|[-_.])test[-_]?util(s)?(\.|[-_]|$)/.test(base) ||
    /^testing\./.test(base) ||
    // The shapes the earlier list missed: a test-imported stub/proxy
    // under a helper name is harness, never missing-surface credit —
    // `src/test-helpers.mjs`, `testsupport.py`, `testing-library.owned`,
    // `global-setup.ts`. A root-level `helpers.*` only (deeper ones are
    // app code until a test-segment says otherwise).
    /(^|[-_.])test[-_]?helpers?(\.|[-_]|$)/.test(base) ||
    /^testsupport\./.test(base) ||
    /(^|[-_.])testing[-_]?library(\.|[-_]|$)/.test(base) ||
    /^global[-_]?setup\./.test(base) ||
    (segments.length === 1 && /^helpers?\./.test(base))
  );
}

/** Whether a test file belongs to a stack kind (fail-before grouping); `make` owns nothing specifically and only ever runs as fallback. */
export function stackOwnsTest(kind: string, rel: string): boolean {
  if (kind === "python") return /\.py$/i.test(rel);
  if (kind === "cargo") return /\.rs$/i.test(rel);
  if (kind === "go") return /_test\.go$/i.test(rel);
  if (kind === "maven" || kind === "gradle") return /\.(java|kt|kts|scala|groovy)$/i.test(rel);
  if (kind === "dotnet") return /\.cs$/i.test(rel);
  if (kind === "swift") return /\.swift$/i.test(rel);
  // By extension only: the generic test-path predicate would claim other
  // stacks' files (tests/test_calc.py is a "test path" to everyone).
  if (kind === "node" || kind === "override") return /\.(?:[cm]?js|tsx?|mts|cts|jsx)$/i.test(rel);
  return false;
}

/**
 * The stack that proves a test file: ownership by path, not kind alone.
 * A subpackage/module stack's label is its directory; the longest label
 * prefixing the file wins, so a second Go module's (or Node
 * subpackage's) test is proved by its own stack — never by the first
 * stack whose kind merely matches its extension. Falls back to the
 * first kind-match, then the first stack with a test command.
 */
export function owningStackIndex(stacks: readonly DetectedStack[], rel: string): number {
  let best = -1;
  let bestLen = -1;
  let firstKind = -1;
  for (let i = 0; i < stacks.length; i++) {
    const s = stacks[i];
    if (!s.commands.test || !stackOwnsTest(s.kind, rel)) continue;
    if (firstKind < 0) firstKind = i;
    const prefix = s.label !== s.kind ? s.label : "";
    if (prefix && (rel === prefix || rel.startsWith(`${prefix}/`)) && prefix.length > bestLen) {
      best = i;
      bestLen = prefix.length;
    }
  }
  if (best >= 0) return best;
  if (firstKind >= 0) return firstKind;
  return stacks.findIndex((s) => s.commands.test);
}

interface StateFile {
  baseSha?: string | null;
  baseShas?: Record<string, string | null>;
  repos?: string[];
}

/** A recorded base revision is only ever a plain hex object id; anything else is a forged state file. */
function validSha(recorded: string | null | undefined): string | null {
  return recorded !== null && recorded !== undefined && /^[0-9a-f]{7,40}$/.test(recorded) ? recorded : null;
}

export interface RunGateOptions {
  signal?: AbortSignal;
  reportedTests?: string[];
  repos?: string[];
  maxCopyBytes?: number;
  /** Explicit base instead of the change's recorded one (ad-hoc checks). */
  baseSha?: string | null;
  /** Ad-hoc run: write no gate.json and claim no contract proof. */
  ephemeral?: boolean;
  /** Phase-boundary narration for long gates (format/copy/build/tests/fail-before); callers surface it in a tool update or the status line. */
  onProgress?: (message: string) => void;
}

function gateLockPath(cwd: string): string {
  return path.join(stateRoot(cwd), "gate.lock");
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: unknown }).code === "EPERM";
  }
}

/**
 * Claim the one gate run at a time (whole-file claim, written whole and moved
 * into place by exclusive create, so no run reads half a claim). A live
 * holder refuses — two gates formatting the same real tree and racing one
 * `gate.json` produce a verdict nobody can trust; a dead or unreadable
 * holder is stale and cleared. Release only ever removes its own claim.
 */
export function acquireGateLock(cwd: string, name: string): () => void {
  const file = gateLockPath(cwd);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const token = crypto.randomBytes(8).toString("hex");
  const claim = `${JSON.stringify({ pid: process.pid, token, name, at: Date.now() })}\n`;
  for (let attempt = 0; attempt < 2; attempt++) {
    // Write the claim whole beside the lock and link it into place:
    // exclusive-create by link, so no reader ever sees a half-written
    // claim and mistakes it for a stale one to steal.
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
      let holder: { pid?: number; name?: string } | undefined;
      try {
        holder = JSON.parse(fs.readFileSync(file, "utf8")) as { pid?: number; name?: string };
      } catch {
        holder = undefined;
      }
      if (holder && typeof holder.pid === "number" && pidAlive(holder.pid)) {
        throw new Error(
          `Contract gate is already running${holder.name ? ` for "${holder.name}"` : ""} (pid ${holder.pid}); wait for it to finish — if no gate is running (stale claim), remove ${file}`,
        );
      }
      // Stale claim: steal by atomic rename (exactly one contender
      // lands on the claim that was there), verify what was renamed,
      // and link a live claim straight back — an unconditional delete
      // could remove a live claim linked in the window, leaving two
      // gates formatting one tree.
      const stale = `${file}.stale.${token}`;
      try {
        fs.renameSync(file, stale);
        let stolenPid: number | undefined;
        try {
          stolenPid = (JSON.parse(fs.readFileSync(stale, "utf8")) as { pid?: number }).pid;
        } catch {
          stolenPid = undefined;
        }
        if (typeof stolenPid === "number" && pidAlive(stolenPid)) {
          try {
            fs.linkSync(stale, file);
          } catch {
            /* path retaken meanwhile */
          }
        }
        fs.rmSync(stale, { force: true });
      } catch {
        /* raced steal: the retry above re-reads the holder */
      }
    }
  }
  throw new Error(`Contract gate is already running; wait for it to finish — if no gate is running (stale claim), remove ${file}`);
}

export async function runGate(cwd: string, name: string, config: Config, options: RunGateOptions = {}): Promise<GateResult> {
  const release = acquireGateLock(cwd, name);
  try {
    return await runGateInner(cwd, name, config, options);
  } finally {
    release();
  }
}

async function runGateInner(
  cwd: string,
  name: string,
  config: Config,
  options: RunGateOptions = {},
): Promise<GateResult> {
  let state: StateFile = {};
  if (options.baseSha !== undefined) {
    state = { baseSha: options.baseSha, baseShas: { ".": options.baseSha }, repos: [] };
  } else {
    try {
      state = JSON.parse(fs.readFileSync(path.join(changeDir(cwd, name), "state.json"), "utf8")) as StateFile;
    } catch {
      /* no state: bases are HEAD-less, fail-before cannot run */
    }
  }
  const siblings = options.repos ?? state.repos ?? [];
  const repos = resolveRepos(cwd, siblings);
  const baseFor = (rel: string): string | null => state.baseShas?.[rel] ?? (rel === "." ? (state.baseSha ?? null) : null);
  const timeoutSec = config.gateTimeoutSec > 0 ? config.gateTimeoutSec : undefined;
  // A timeout is a fact about the run, narrated as one: without the note
  // a killed suite reads as a plain failure and the knob that governs it
  // (gateTimeoutSec) is undiscoverable from the verdict.
  const timedOutNote = (timedOut?: boolean): string =>
    timedOut ? `\n(timed out after ${timeoutSec ?? "?"}s — raise gateTimeoutSec in .pi/contract/config.json if this command legitimately takes longer)` : "";
  const signal = options.signal;
  const progress = options.onProgress;
  // Ephemeral runs read the proof cache too (reading writes nothing —
  // the ephemeral promise is no verdict persisted, kept at the end);
  // discarding it re-paid full base proofs on every planning check.
  const previous = readGate(cwd, name);
  const proofKeys: Record<string, string> = { ...(previous?.failBeforeProofKeys ?? {}) };

  const checks: CheckOutcome[] = [];
  const failures: string[] = [];
  const hygiene: string[] = [];
  const weakening: string[] = [];
  const failBefore: GateResult["failBefore"] = [];
  const changedShown: string[] = [];
  const formatChanged: string[] = [];
  const instrumentChanged: string[] = [];
  const treeParts: string[] = [];
  const label = (rel: string) => (rel === "." ? "" : `${rel}: `);
  const contractText = readContract(cwd, name);
  const behaviourCount = contractText === undefined ? null : doneWhenItems(contractText).length;
  // A missing contract must fail the gate, not switch the proof floors off:
  // null is the ad-hoc shape (no contract claimed), never a frozen one's.
  if (!options.ephemeral && contractText === undefined) {
    failures.push("contract file is missing or unreadable; there is no spec to prove this build against");
  }
  // Fail closed without a proven OS sandbox: gate scripts are unattended
  // project text, and text-judging cannot see code in files. The escape
  // hatch is explicit config, so the degradation is the human's named choice.
  if (!config.allowUnsandboxed && workingSandbox() === undefined) {
    failures.push(
      "no working OS sandbox on this machine (the sandbox-exec/bwrap probe failed), so gate/build/test scripts cannot run confined — refusing to execute them unconfined. Install bwrap (Linux) or set allowUnsandboxed: true in .pi/contract/config.json to accept text-judged execution",
    );
    return {
      at: Date.now(),
      ok: false,
      checks: [{ check: "build", repo: ".", status: "skipped", detail: "no OS sandbox" }],
      failures,
      changedFiles: [],
      hygiene,
      weakening,
      failBefore,
      failBeforeProofKeys: proofKeys,
      treeHash: hashTreeParts([]),
    };
  }
  let totalTestCases = 0;
  // Execution evidence: at least one repo's test command actually ran —
  // pass OR fail (a failed suite ran; reporting it as never-executed
  // double-reports one cause and misdirects the builder to detection).
  // Static case counts alone prove nothing about the tree judged.
  let anyTestsRan = false;
  // Parsed execution evidence, summed over every stack/repo whose runner
  // summary carries a count: behaviours must be at least covered by
  // tests that demonstrably executed, not merely by files that exist.
  let executedKnown = false;
  let totalExecuted = 0;
  // The judged-bytes record for the end-of-gate re-hash (P1-9): hashing
  // the real tree before the copy and never rechecking let a save landing
  // mid-gate leave a PASS bound to bytes it never judged.
  const treeCheck: { root: string; rel: string; shown: string; hash: string }[] = [];
  // Tests were skipped for a cause the verdict already names (the build
  // failed, the copy was refused): the never-executed line must not
  // also blame detection/config for those.
  let testsBlocked = false;
  // Case counting actually happened for every repository: a refused or
  // aborted-away repository leaves totalTestCases partial, and the
  // coverage floor must not report its own skipped counting as missing
  // tests.
  let countingComplete = true;

  // Aggregate deadline: per-command timeouts alone let fail-before burn
  // one full timeout per proved file (a test deadlocking on the base code
  // is the canonical fail-before shape). The whole gate gets one budget;
  // every budgeted run takes min(per-command, remaining), and past the
  // deadline runs are refused synthetically (timed out, named once).
  const deadlineAt = config.gateDeadlineSec > 0 ? Date.now() + config.gateDeadlineSec * 1000 : undefined;
  let deadlineNoted = false;
  const effectiveTimeout = (perCommand?: number): number | undefined => {
    if (!deadlineAt) return perCommand;
    const remain = Math.ceil((deadlineAt - Date.now()) / 1000);
    if (remain <= 0) {
      if (!deadlineNoted) {
        deadlineNoted = true;
        failures.push(`gate deadline exceeded (${config.gateDeadlineSec}s for the whole gate) — raise gateDeadlineSec in .pi/contract/config.json if this project legitimately needs longer`);
      }
      return 0;
    }
    return perCommand ? Math.min(perCommand, remain) : remain;
  };
  const runBudgeted = (command: string, cwd: string, opts: Parameters<typeof runShell>[2] = {}): Promise<Awaited<ReturnType<typeof runShell>>> => {
    const t = effectiveTimeout(opts.timeoutSec);
    if (t === 0) return Promise.resolve({ exitCode: 130, output: "gate deadline exceeded", timedOut: true });
    return runShell(command, cwd, { ...opts, timeoutSec: t });
  };

  // Measure every copy before anything runs: a refused copy settles here, so
  // format never mutates a tree whose copy is refused (and the listing below
  // is the one the copy is made from).
  const copyCap = options.maxCopyBytes ?? MAX_COPY_BYTES;
  const listedByRepo = new Map<string, { listed: string[]; bytes: number }>();
  // A repo that vanished or stopped being a work tree refuses the gate
  // BY NAME here (a failure entry, not a raw git throw): ct_done's caller
  // would otherwise retry forever against a cause retrying cannot fix.
  const badRepos = new Set<string>();
  for (const repo of repos) {
    const problem = await repoProblem(repo.root);
    if (problem) {
      badRepos.add(repo.rel);
      testsBlocked = true;
      countingComplete = false;
      failures.push(`${label(repo.rel)}${problem} — restore the repository or fix the contract's repositories; the gate cannot run without it`);
      continue;
    }
    const listed = await listedFiles(repo.root);
    listedByRepo.set(repo.rel, { listed, bytes: await worktreeBytes(repo.root, listed, copyCap) });
  }

  // Format first, so copies judge (and ship) formatted bytes — but in
  // each repo's gate mirror, never the real tree: the format script is
  // unattended builder-edited project text, and the real tree holds the
  // human's uncommitted work. Formatted bytes are applied back and
  // named. Sandboxed like every other gate command, installs denied,
  // credential-scrubbed env. An ephemeral check formats nothing: it
  // must not mutate the tree it only came to measure.
  // Builder-reported tests as repo-relative paths for one repo (spellings
  // normalised so a file is never counted/proved twice under two names).
  const reportedFor = (repoRel: string): string[] =>
    (options.reportedTests ?? [])
      .map((t) => {
        let rel: string | undefined;
        if (repoRel !== "." && t.startsWith(`${repoRel}/`)) rel = t.slice(repoRel.length + 1);
        else if (repoRel === "." && !t.startsWith("../")) rel = t;
        return rel ? path.posix.normalize(rel) : undefined;
      })
      .filter((t): t is string => Boolean(t));
  const changedHashes = async (root: string, sha: string | null): Promise<Map<string, string>> => {
    const map = new Map<string, string>();
    for (const rel of await changedFiles(root, sha)) map.set(rel, await hashFileContent(path.join(root, rel)));
    return map;
  };
  // Sibling-mirror infrastructure, created up front so the format step
  // can run in a repo's mirror copy (never the real tree — see below)
  // and the mirror loop further down reuses it.
  const gateParent = fs.mkdtempSync(path.join(os.tmpdir(), "contract-gate-"));
  // Per-run private build-tool caches for every judged command in this
  // gate: unattended repo code must never write the developer's real
  // ~/.m2/.gradle/.npm caches (a poisoned artifact there outlives the
  // copy and infects future real builds). ct_try/attended shells already
  // redirected caches; the gate was the missed surface. Deleted with
  // gateParent at the end of the run.
  const gateCacheRoot = path.join(gateParent, ".contract-caches");
  fs.mkdirSync(gateCacheRoot, { recursive: true });
  const gateCachePrefix = cacheRedirectPrefix(gateCacheRoot);
  const mirrorDestByRoot = new Map<string, string>();
  const usedMirrorNames = new Set<string>();
  const mirrorDestFor = (root: string): string => {
    const real = realPathOrSelf(root);
    const hit = mirrorDestByRoot.get(real);
    if (hit) return hit;
    const base = path.basename(real) || "proj";
    let name = base;
    for (let n = 2; usedMirrorNames.has(name); n++) name = `${base}-${n}`;
    usedMirrorNames.add(name);
    const dest = path.join(gateParent, name);
    mirrorDestByRoot.set(real, dest);
    return dest;
  };
  const mirrorSpecs: { root: string; rel: string }[] = [];
  const declaredRealRoots = new Set(repos.map((r) => realPathOrSelf(r.root)));
  for (const repo of repos) if (!badRepos.has(repo.rel)) mirrorSpecs.push({ root: repo.root, rel: repo.rel });
  for (const rel of config.workspace ?? []) {
    const root = path.resolve(cwd, rel);
    if (!declaredRealRoots.has(realPathOrSelf(root))) mirrorSpecs.push({ root, rel });
  }
  const gateRemap = new Map<string, string>();
  for (const m of mirrorSpecs) gateRemap.set(realPathOrSelf(m.root), mirrorDestFor(m.root));
  /** Realpaths whose mirror copy (plus snapshot) already landed. */
  const copiedMirrors = new Set<string>();
  /** Judged-bytes hashes, taken from the snapshot below after formatting. */
  const preCopyHashes = new Map<string, string>();
  for (const repo of repos) {
    if (signal?.aborted) break;
    if (badRepos.has(repo.rel)) {
      checks.push({ check: "format", repo: repo.rel, status: "skipped", detail: "repository unavailable" });
      continue;
    }
    if (options.ephemeral) {
      checks.push({ check: "format", repo: repo.rel, status: "skipped", detail: "an ephemeral check does not format the tree" });
      continue;
    }
    if ((listedByRepo.get(repo.rel)?.bytes ?? 0) > copyCap) {
      checks.push({ check: "format", repo: repo.rel, status: "skipped", detail: "copy refused: worktree too large" });
      continue;
    }
    // Detection is change-aware (a monorepo root runs the touched
    // subpackage's suite), here against the pre-format tree. Every stack's
    // formatter runs in the repo's gate mirror below; the formatted bytes
    // are then applied back to the real tree and named.
    const preChanged = await changedFiles(repo.root, validSha(baseFor(repo.rel)));
    // Overrides describe the project repository (config lives there);
    // siblings always auto-detect from their own manifests.
    const stacks = detectStacks(repo.root, repo.rel === "." ? config.commands : {}, [...preChanged, ...reportedFor(repo.rel)]);
    const formatStacks = stacks.filter((s) => s.commands.format);
    if (formatStacks.length > 0) {
      const beforeHashes = await changedHashes(repo.root, validSha(baseFor(repo.rel)));
      // Format in this repo's gate mirror, never the real tree: the
      // format script is builder-edited project text executing
      // unattended, and the real tree holds the human's uncommitted
      // work (and the installs the gate links into its copy). Formatted
      // bytes are applied back below, then named.
      const mirrorRoot = mirrorDestFor(repo.root);
      let formatCopyOk = copiedMirrors.has(realPathOrSelf(repo.root));
      if (!formatCopyOk && !signal?.aborted) {
        try {
          await copyWorktree(repo.root, mirrorRoot, listedByRepo.get(repo.rel)?.listed ?? [], 0, { signal, remap: gateRemap });
          await initSnapshotRepo(mirrorRoot, signal);
          copiedMirrors.add(realPathOrSelf(repo.root));
          formatCopyOk = true;
        } catch {
          formatCopyOk = false;
        }
      }
      const uniqueFormats = [...new Map(formatStacks.map((s) => [s.commands.format!, s])).values()];
      let formatAborted = false;
      if (!formatCopyOk) {
        if (!signal?.aborted) {
          failures.push(`${label(repo.rel)}format copy unavailable: Contract could not copy the tree to format it in — formatter scripts never run against the real tree`);
          for (const stack of uniqueFormats) {
            checks.push({
              check: "format",
              repo: repo.rel,
              ...(stacks.length > 1 ? { stack: stack.label } : {}),
              status: "failed",
              command: stack.commands.format,
              detail: "gate copy unavailable for formatting",
            });
          }
        }
      } else {
        for (const stack of uniqueFormats) {
          const cmd = stack.commands.format!;
          progress?.(`gate: formatting ${repo.rel === "." ? "the project" : repo.rel}…`);
          // A formatter is builder-authored text: its temp grant is a
          // private per-run dir, never the shared scratch beside other
          // runs' copies; installs stay read-only (the mirror links the
          // real ones, and a formatter must never patch what ships).
          const fmtTmp = fs.mkdtempSync(path.join(os.tmpdir(), "contract-fmt-"));
          let r: Awaited<ReturnType<typeof runShell>>;
          try {
            r = await runBudgeted(
              sandboxCommand(`${cacheRedirectPrefix(fmtTmp)}${cmd}`, mirrorRoot, [mirrorRoot], undefined, {
                caches: false,
                tempRoot: fmtTmp,
                denyCredentialReads: true,
                denyNetwork: !config.gateNetwork,
                denyInstalls: true,
                restrictReads: true,
                readableRoots: [gateParent],
              }),
              mirrorRoot,
              {
                timeoutSec,
                signal,
                env: gateCommandEnv(process.env, config.gateEnv),
              },
            );
          } finally {
            fs.rmSync(fmtTmp, { recursive: true, force: true });
          }
          if (r.aborted) formatAborted = true;
          const ok = r.exitCode === 0;
          const detail = tail(r.output) + timedOutNote(r.timedOut);
          // An aborted command is not a failed format: record the abort,
          // let the single "gate aborted" line at the end carry the cause.
          checks.push({
            check: "format",
            repo: repo.rel,
            ...(stacks.length > 1 ? { stack: stack.label } : {}),
            status: r.aborted ? "skipped" : ok ? "passed" : "failed",
            command: cmd,
            ...(ok || r.aborted ? {} : { detail }),
            ...(r.aborted ? { detail: "aborted" } : {}),
          });
          if (!ok && !r.aborted) failures.push(`${label(repo.rel)}format${stacks.length > 1 ? ` [${stack.label}]` : ""} (${cmd}) failed:\n${detail}`);
        }
        // Apply the formatted bytes back to the real tree: the touched
        // set is everything already changed vs base plus everything the
        // mirror snapshot now differs on (formatter-created files).
        if (!formatAborted && !signal?.aborted) {
          const mirrorHead = await headSha(mirrorRoot);
          const touchedByFormatter = mirrorHead ? await changedFiles(mirrorRoot, mirrorHead).catch(() => [] as string[]) : [];
          const touched = new Set([...beforeHashes.keys(), ...touchedByFormatter]);
          const applyError = applyFormattedFiles(mirrorRoot, repo.root, [...touched]);
          if (applyError) failures.push(`${label(repo.rel)}formatter changes could not be applied back to the real tree: ${applyError}`);
        }
      }
      // The copy must judge the formatted tree: re-list and re-measure after
      // format (a formatter can create files and can blow the cap that the
      // pre-format measurement settled), and name what it changed.
      const afterList = await listedFiles(repo.root);
      listedByRepo.set(repo.rel, { listed: afterList, bytes: await worktreeBytes(repo.root, afterList, copyCap) });
      const afterHashes = await changedHashes(repo.root, validSha(baseFor(repo.rel)));
      for (const [rel, hash] of afterHashes) {
        if (beforeHashes.get(rel) !== hash) formatChanged.push(shownRepoPath(repo.rel, rel));
      }
      for (const rel of beforeHashes.keys()) {
        if (!afterHashes.has(rel)) formatChanged.push(shownRepoPath(repo.rel, rel));
      }
    } else {
      checks.push({ check: "format", repo: repo.rel, status: "not configured" });
    }
  }

  // Judged-bytes snapshot (snapshot-once): hashes of the real tree as
  // formatted, taken now — before the remaining mirror copies — from
  // which the verdict's treeParts and the end-of-gate re-hash both
  // derive. A changed file with no entry here appeared after the
  // snapshot: "tree moved", never bound by a live fallback hash.
  if (!signal?.aborted) {
    for (const repo of repos) {
      if (badRepos.has(repo.rel)) continue;
      if ((listedByRepo.get(repo.rel)?.bytes ?? 0) > copyCap) continue;
      for (const rel of await changedFiles(repo.root, validSha(baseFor(repo.rel)))) {
        preCopyHashes.set(`${repo.root}\0${rel}`, await hashFileContent(path.join(repo.root, rel)));
      }
    }
  }

  // Sibling mirrors: every repo is copied under one temp parent (the
  // ct_try layout, infrastructure above) so `../sib` path deps and
  // relative cross-repo imports resolve inside the gate exactly as they
  // do at home — a lone mkdtemp per repo made them fail (or, when temp
  // depth coincided, silently resolve to the real sibling and judge the
  // wrong tree). Declared repos and config.workspace siblings mirror;
  // the remap spans all roots so absolute install links repoint at the
  // mirrors. Mirrors are read-only to the judged commands (only the
  // primary copy root is a writable root below). A repo whose mirror
  // already landed for formatting is not copied twice.
  for (const m of mirrorSpecs) {
    if (signal?.aborted) break;
    if (copiedMirrors.has(realPathOrSelf(m.root))) continue;
    try {
      let files: string[];
      let bytes: number;
      const measured = declaredRealRoots.has(realPathOrSelf(m.root)) ? listedByRepo.get(m.rel) : undefined;
      if (measured) {
        files = measured.listed;
        bytes = measured.bytes;
      } else {
        if (await repoProblem(m.root)) continue;
        files = await listedFiles(m.root);
        bytes = await worktreeBytes(m.root, files, copyCap);
      }
      if (bytes > copyCap) continue;
      const dest = mirrorDestFor(m.root);
      await copyWorktree(m.root, dest, files, 0, { signal, remap: gateRemap });
      await initSnapshotRepo(dest, signal);
      copiedMirrors.add(realPathOrSelf(m.root));
    } catch (err) {
      if ((err as { name?: string }).name === "AbortError") break;
      /* mirror failed: a primary repo falls back to its own copy below;
         sibling imports then fail named by the runner, never silently */
    }
  }
  try {
  for (const repo of repos) {
    if (signal?.aborted) break;
    if (badRepos.has(repo.rel)) {
      checks.push({ check: "build", repo: repo.rel, status: "skipped", detail: "repository unavailable" });
      checks.push({ check: "tests", repo: repo.rel, status: "skipped", detail: "repository unavailable" });
      checks.push({ check: "lint", repo: repo.rel, status: "skipped", detail: "repository unavailable" });
      checks.push({ check: "fail-before", repo: repo.rel, status: "skipped", detail: "repository unavailable" });
      continue;
    }
    const recordedBase = baseFor(repo.rel);
    // The recorded base goes into a shell string below (git archive); anything
    // but a plain hex object id is a forged state file, never executed.
    const baseSha = validSha(recordedBase);
    if (recordedBase !== null && baseSha === null) {
      failures.push(`${label(repo.rel)}invalid base revision recorded in state; fail-before proof and change detection have no base`);
    }
    const changed = await changedFiles(repo.root, baseSha);
    const detected = detectStacksEx(repo.root, repo.rel === "." ? config.commands : {}, [...changed, ...reportedFor(repo.rel)]);
    const stacks = detected.stacks;
    // A bounded discovery walk that hit its cap may have missed the very
    // subpackage this change touches: its tests then never run while its
    // files still count — name it as a failure instead of passing silently.
    if (detected.truncated) {
      failures.push(`${label(repo.rel)}stack discovery hit its bounded-walk limit, so a subpackage may be undiscovered and its tests never ran — narrow the repository (ignore bulk/generated directories) or split the change, then rerun the gate`);
    }
    const env = gateCommandEnv(repoEnv(repo.root, "", path.join(gateCacheRoot, "cargo-targets")), config.gateEnv);
    for (const file of changed) changedShown.push(shownRepoPath(repo.rel, file));
    // Measurement-vs-base: manifests whose scripts/runner definitions
    // changed since the freeze (added, edited, deleted). Recorded on the
    // verdict and named at commit — never a silent instrument swap.
    if (baseSha) {
      const instrumentPairs: { shown: string; hash: string }[] = [];
      for (const rel of changed) {
        const baseText = await readAt(repo.root, baseSha, rel);
        if (instrumentDiffers(rel, baseText, readTextFile(repo.root, rel))) {
          instrumentPairs.push({ shown: shownRepoPath(repo.rel, rel), hash: await hashFileContent(path.join(repo.root, rel)) });
        }
      }
      // Frozen instruments: a recorded verdict never PASSes under
      // measurement the human has not approved. Instrument changes are
      // pinned by hash once approved (/c:approve-instruments); a later
      // edit changes the hash and fails again. Ephemeral/ad-hoc checks
      // only name them — no verdict is recorded from those runs.
      const approved = options.ephemeral ? null : readApprovedInstruments(cwd, name);
      const unapproved = approved ? instrumentPairs.filter((p) => approved[p.shown] !== p.hash) : instrumentPairs;
      for (const p of unapproved) instrumentChanged.push(p.shown);
      if (approved && unapproved.length > 0) {
        failures.push(
          `${label(repo.rel)}measurement changed vs the contract base without approval: ${unapproved.map((p) => p.shown).join(", ")} — the gate will not PASS under test/build instruments changed by the build. Review them, then run /c:approve-instruments to approve exactly these files (or revert them).`,
        );
      }
    }
    for (const rel of changed) {
      const snapHash = preCopyHashes.get(`${repo.root}\0${rel}`);
      if (snapHash === undefined) {
        // Appeared (or the snapshot was refused) after the judged-bytes
        // snapshot: binding it by a live hash would let the verdict and
        // commit agree on bytes the copy never contained.
        failures.push(`${label(repo.rel)}tree moved during gate: ${shownRepoPath(repo.rel, rel)} was not in the judged-bytes snapshot taken before copying, so this verdict does not describe the current tree — rerun the gate`);
        continue;
      }
      treeParts.push(`${shownRepoPath(repo.rel, rel)}\0${snapHash}`);
      treeCheck.push({ root: repo.root, rel, shown: shownRepoPath(repo.rel, rel), hash: snapHash });
    }

    const contents: { rel: string; content: string }[] = [];
    for (const rel of changed) {
      const content = readTextFile(repo.root, rel);
      if (content !== undefined) contents.push({ rel: shownRepoPath(repo.rel, rel), content });
    }
    for (const issue of hygieneIssues(contents.map((c) => ({ rel: c.rel, content: c.content })))) {
      hygiene.push(issue);
      failures.push(`hygiene: ${issue}`);
    }
    // Oversize test/config files cannot be verified at all — say so once,
    // centrally, instead of each check quietly skipping them (fail-open
    // for weakening, fail-closed confusion for coverage and proof).
    // Lockfiles and snapshot/golden artifacts are exempt: they are
    // generated, routinely exceed the cap, and cannot be "split" — they
    // enter proof keys and base overlays by bytes (below), so nothing
    // needs their text. Only code/config text must be verifiable.
    const isSnapshotLike = (rel: string): boolean =>
      /(^|\/)__snapshots__(\/|$)/.test(rel) || /(^|\/)snapshots?(\/|$)/.test(rel) || /\.(snap|golden)$/i.test(rel) || /\.snap\./.test(rel);
    for (const rel of changed) {
      if (!isHarnessLike(rel) || isLockfile(rel) || isSnapshotLike(rel)) continue;
      try {
        if (fs.statSync(path.join(repo.root, rel)).size > MAX_FILE_BYTES) {
          failures.push(
            `${label(repo.rel)}${shownRepoPath(repo.rel, rel)} is over ${MAX_FILE_BYTES} bytes — too large for Contract to verify (weakening, hygiene and proof need its text); split it`,
          );
        }
      } catch {
        /* deleted: the ledger below judges it */
      }
    }
    // Test-bearing files: test paths, plus non-test files carrying colocated
    // tests today or at the base (Rust `#[cfg(test)]` in src/lib.rs is the
    // canonical shape — path classification alone deadlocks those contracts:
    // reported, they owe a whole-file overlay of the fix; unreported, they
    // count nothing).
    const testBearingRels: string[] = changed.filter(isTestPath);
    {
      const byRelAll = new Map(contents.map((c) => [c.rel, c.content]));
      for (const rel of changed) {
        if (isTestPath(rel) || !/\.rs$/i.test(rel)) continue;
        const cur = byRelAll.get(shownRepoPath(repo.rel, rel)) ?? "";
        const atBase = baseSha ? await readAt(repo.root, baseSha, rel) : null;
        if (hasRustInlineTests(cur) || hasRustInlineTests(atBase ?? "")) testBearingRels.push(rel);
      }
    }
    if (baseSha) {
      const byRel = new Map(contents.map((c) => [c.rel, c.content]));
      // One ledger across all changed test files: cases/assertions moved
      // between files (consolidation, split, rename) net out, deletions
      // enter as negative deltas, and only a net loss is weakening.
      let dCases = 0;
      let dAsserts = 0;
      const shrank: string[] = [];
      const deletedNames: string[] = [];
      // Set-based assertion loss: distinct assertion expressions present
      // at the base but nowhere today. A pure deletion (no added
      // expressions anywhere) is weakening even when the raw count drops
      // by one of many; folding asserts into a loop/row adds an
      // expression, and deleting a duplicate changes no set member.
      const baseCorpusSet = new Set<string>();
      const curCorpusSet = new Set<string>();
      let anyCorpusAdds = false;
      for (const rel of testBearingRels) {
        const base = await readAt(repo.root, baseSha, rel);
        const shown = shownRepoPath(repo.rel, rel);
        const current = byRel.get(shown);
        const exists = fs.existsSync(path.join(repo.root, rel));
        if (base === null) {
          if (current !== undefined) {
            dCases += countTestCases(current);
            dAsserts += countAssertions(current);
            for (const expr of assertionCorpus(current)) curCorpusSet.add(expr);
          }
          continue;
        }
        if (current === undefined) {
          // Absent on disk is a deletion; present but unreadable (oversize)
          // is already named above and contributes no delta.
          if (!exists) {
            dCases -= countTestCases(base);
            dAsserts -= countAssertions(base);
            for (const expr of assertionCorpus(base)) baseCorpusSet.add(expr);
            deletedNames.push(shown);
            shrank.push(shown);
          }
          continue;
        }
        for (const expr of assertionCorpus(base)) baseCorpusSet.add(expr);
        for (const expr of assertionCorpus(current)) curCorpusSet.add(expr);
        if (corpusAddsAssertion(current, base)) anyCorpusAdds = true;
        let dc = countTestCases(current) - countTestCases(base);
        const da = countAssertions(current) - countAssertions(base);
        // Imported case tables: the counter sees one call site either
        // way, so a negative delta against such a file is not evidence.
        if (dc < 0 && (hasImportedCaseTable(current) || hasImportedCaseTable(base))) dc = 0;
        dCases += dc;
        dAsserts += da;
        if (dc < 0 || da < 0) shrank.push(shown);
      }
      // Hard-fail on case loss, or on distinct assertions deleted with
      // no added expression and no net case growth (pure gutting in
      // place). Consolidation shapes — asserts folded into a proving
      // sibling file while cases grow, or a surviving assert inside a
      // row/loop body — stay advisory here; the fail-before delta and
      // the prompt carry the rest.
      const lostAssertions = [...baseCorpusSet].filter((expr) => !curCorpusSet.has(expr));
      if (dCases < 0 || (lostAssertions.length > 0 && dAsserts < 0 && !anyCorpusAdds && dCases === 0)) {
        const issue = `test cases/assertions fell across changed test files (${deletedNames.length ? `deleted: ${deletedNames.join(", ")}; ` : ""}net ${dCases} case(s), ${dAsserts} assertion(s)${lostAssertions.length ? `, ${lostAssertions.length} distinct assertion(s) deleted` : ""}; shrank: ${[...new Set(shrank)].join(", ")})`;
        weakening.push(issue);
        failures.push(`weakened test: ${issue}`);
      }
    }

    const { listed, bytes: copyBytes } = listedByRepo.get(repo.rel) ?? { listed: [] as string[], bytes: 0 };
    if (copyBytes > copyCap) {
      failures.push(
        `${label(repo.rel)}copy refused: listed worktree is ${copyBytes} bytes (cap ${copyCap}); narrow workspace or .gitignore the bulk`,
      );
      testsBlocked = true;
      countingComplete = false;
      checks.push({ check: "build", repo: repo.rel, status: "skipped", detail: "copy refused: worktree too large" });
      checks.push({ check: "tests", repo: repo.rel, status: "skipped", detail: "copy refused: worktree too large" });
      checks.push({ check: "lint", repo: repo.rel, status: "skipped", detail: "copy refused: worktree too large" });
      checks.push({ check: "fail-before", repo: repo.rel, status: "skipped", detail: "copy refused: worktree too large" });
      continue;
    }

    progress?.(`gate: copying ${repo.rel === "." ? "the project" : repo.rel} and running checks…`);
    // The upfront mirror is this repo's copy when it landed; only a
    // mirror that never copied falls back to a lone per-repo copy.
    const mirroredRoot = gateRemap.get(realPathOrSelf(repo.root));
    const copyRoot = mirroredRoot ?? fs.mkdtempSync(path.join(os.tmpdir(), "contract-gate-"));
    const ownCopy = mirroredRoot === undefined;
    try {
      if (ownCopy) {
        try {
          await copyWorktree(repo.root, copyRoot, listed, 0, { signal, remap: gateRemap });
        } catch (err) {
          if ((err as { name?: string }).name !== "AbortError") throw err;
          failures.push(`${label(repo.rel)}gate aborted during copy`);
          checks.push({ check: "build", repo: repo.rel, status: "skipped", detail: "aborted" });
          checks.push({ check: "tests", repo: repo.rel, status: "skipped", detail: "aborted" });
          checks.push({ check: "lint", repo: repo.rel, status: "skipped", detail: "aborted" });
          checks.push({ check: "fail-before", repo: repo.rel, status: "skipped", detail: "aborted" });
          continue;
        }
        await initSnapshotRepo(copyRoot, signal);
      }
      // Facts, derived once: ok (skip logic), ran (evidenced or not),
      // timedOut (narrated, with the knob). Conflating them made a
      // ran-and-failed suite also claim it never executed.
      const runInCopy = async (check: CheckOutcome["check"], stackLabel: string, command: string | undefined) => {
        const stackBit = stacks.length > 1 ? { stack: stackLabel } : {};
        if (!command) {
          checks.push({ check, repo: repo.rel, ...stackBit, status: "not configured" });
          return { ok: true, ran: false, timedOut: false, aborted: false, executed: undefined as number | undefined };
        }
        progress?.(`gate: ${check} in ${repo.rel === "." ? "the project" : repo.rel}${stacks.length > 1 ? ` (${stackLabel})` : ""}…`);
        const r = await runBudgeted(
          sandboxCommand(`${gateCachePrefix}${command}`, copyRoot, [copyRoot], undefined, {
            caches: false,
            tempRoot: gateCacheRoot,
            denyInstalls: true,
            denyCredentialReads: true,
            denyNetwork: !config.gateNetwork,
            restrictReads: true,
            readableRoots: [path.dirname(copyRoot)],
          }),
          copyRoot,
          { timeoutSec, signal, env },
        );
        const ok = r.exitCode === 0;
        const detail = tail(r.output) + timedOutNote(r.timedOut);
        checks.push({
          check,
          repo: repo.rel,
          ...stackBit,
          status: r.aborted ? "skipped" : ok ? "passed" : "failed",
          command,
          ...(ok || r.aborted ? {} : { detail }),
          ...(r.aborted ? { detail: "aborted" } : {}),
        });
        if (!ok && !r.aborted) failures.push(`${label(repo.rel)}${check}${stacks.length > 1 ? ` [${stackLabel}]` : ""} (${command}) failed:\n${detail}`);
        // "Ran" is execution evidence, not exit status: a zero-exec
        // summary (or silent `true`) ran nothing whatever its exit code.
        // A timed-out/aborted run did execute — it was killed, not absent.
        // Runner-written report files in the copy outrank stdout grammar.
        const fileExecuted = check === "tests" ? executedFromReportFiles(copyRoot) : undefined;
        const executed = check === "tests" ? (fileExecuted ?? executedTestCount(r.output)) : undefined;
        const ran =
          check === "tests"
            ? (executed !== undefined ? executed > 0 : testsRanEvidence(r.output)) || r.timedOut === true || r.aborted === true
            : true;
        return { ok, ran, timedOut: r.timedOut ?? false, aborted: r.aborted ?? false, executed };
      };
      // Every detected stack builds/tests/lints on its own account; a repo
      // with no detected stack at all keeps the single not-configured pass.
      const effectiveStacks = stacks.length > 0 ? stacks : [{ kind: "none", label: "", commands: {} as StackCommands }];
      for (const stack of effectiveStacks) {
        const built = await runInCopy("build", stack.label, stack.commands.build);
        if (built.ok) {
          if (stack.commands.test) {
            const tested = await runInCopy("tests", stack.label, stack.commands.test);
            if (tested.ran) anyTestsRan = true;
            if (tested.executed !== undefined) {
              executedKnown = true;
              totalExecuted += tested.executed;
            }
            // Per-stack participation: the floors below are aggregate, so
            // one green stack used to satisfy them while a second stack's
            // suite never ran (undetected-by-name scripts, silent
            // runners). Each detected stack with a test command must
            // produce its own execution evidence.
            if (!tested.ran && !tested.aborted) {
              failures.push(
                `${label(repo.rel)}${stacks.length > 1 ? `[${stack.label}] ` : ""}test command (${stack.commands.test}) produced no evidence that any test executed — this stack's suite may not have run at all`,
              );
            }
          }
          await runInCopy("lint", stack.label, stack.commands.lint);
        } else {
          testsBlocked = true;
          const blockedDetail = built.aborted ? "aborted" : "the build failed";
          checks.push({ check: "tests", repo: repo.rel, ...(stacks.length > 1 ? { stack: stack.label } : {}), status: "skipped", detail: blockedDetail });
          checks.push({ check: "lint", repo: repo.rel, ...(stacks.length > 1 ? { stack: stack.label } : {}), status: "skipped", detail: blockedDetail });
        }
      }

      // Fail-before proof for this repo's new tests, per file (below). The
      // per-file proof key covers the base revision, the build and test
      // commands, the file's content, and every runner-config/lockfile
      // content, so an unchanged test reuses its proof instead of
      // rebuilding the base.
      const reportedHere = reportedFor(repo.rel);
      // Coverage counts cases in every changed/reported test file. The
      // fail-before obligation is delta-based: a file owes proof only when
      // it carries *new* cases — absent at the base, or more cases than it
      // had there. A pre-existing file the change (or this gate's format
      // step) merely touched, renamed byte-identically, or refactored under
      // owes nothing: preservation cases pass on the base by definition, so
      // obligating them loops forever (the suite staying green is their
      // proof, and the weakening ledger above judges the delta). Deleted
      // files are not provable (absent).
      const baseFiles = baseSha ? await filesAt(repo.root, baseSha) : new Set<string>();
      // Participation: counted/proved ⊆ the copy's listed set. A
      // gitignored reported test was counted (it exists on disk) and
      // even fail-before-proved (the overlay writes it straight into the
      // base copy) while the main run — built from the listed set —
      // never executed it: coverage rested on a file the judged tree
      // did not contain. Listed membership also sees through a
      // submodule gitlink entry to the files its copy carries.
      const inListedSet = (rel: string): boolean =>
        listed.includes(rel) || listed.some((f) => rel.startsWith(`${f}/`));
      for (const rel of reportedHere) {
        if (fs.existsSync(path.join(repo.root, rel)) && !inListedSet(rel)) {
          failures.push(
            `${label(repo.rel)}reported test ${shownRepoPath(repo.rel, rel)} is not in the gate copy (gitignored or otherwise unlisted), so the suite never executes it — coverage and fail-before proof must rest on tests the copy actually runs`,
          );
        }
      }
      const counted = [...new Set([...testBearingRels, ...reportedHere])]
        .filter((rel) => fs.existsSync(path.join(repo.root, rel)) && inListedSet(rel))
        .sort();
      for (const rel of counted) totalTestCases += effectiveCaseCount(readTextFile(repo.root, rel) ?? "");
      const deletedBaseTexts = new Set<string>();
      if (baseSha) {
        for (const rel of testBearingRels) {
          if (!fs.existsSync(path.join(repo.root, rel))) {
            const gone = await readAt(repo.root, baseSha, rel);
            if (gone !== null) deletedBaseTexts.add(gone);
          }
        }
      }
      const toProve: string[] = [];
      // Files obligated only by a corpus-shape change (no case growth):
      // if they pass on the base they are preservation-shaped, not
      // unprovable — see the conversion at the verdict below.
      const corpusOnlyRels = new Set<string>();
      for (const rel of counted) {
        if (!baseFiles.has(rel)) {
          const text = readTextFile(repo.root, rel);
          if (text !== undefined && deletedBaseTexts.has(text)) continue; // a move, not new behaviour
          // Only a file carrying cases owes proof: a new helper/support
          // file under a test path is harness (overlaid for every proof),
          // not a behaviour to prove.
          if (text !== undefined && effectiveCaseCount(text) > 0) toProve.push(rel);
          continue;
        }
        if (!baseSha) {
          toProve.push(rel);
          continue;
        }
        const baseText = await readAt(repo.root, baseSha, rel);
        const curText = readTextFile(repo.root, rel) ?? "";
        // Case growth owes proof (the delta rule). So does weaken-in-place
        // at equal counts via an *added* assertion expression:
        // assert.equal→assert.ok, or a tampered expected constant — corpus
        // literals are substituted, so `expected = 2 → 3` makes the
        // substituted expression an addition the base corpus lacks.
        // Pure corpus subtractions stay ledger-judged: assertions folded
        // into a proving sibling file are consolidation, and obligating
        // the source file made every consolidation unprovable (its
        // remaining cases pass on the base by construction).
        const grew = effectiveCaseCount(curText) > effectiveCaseCount(baseText ?? "");
        if (grew || corpusAddsAssertion(curText, baseText ?? "")) {
          toProve.push(rel);
          // Preservation conversion (below) applies only to pure
          // additions: no distinct base assertion expression lost. A
          // substitution (`assert.equal` → `assert.ok`) loses one and
          // gains one — that is weaken-in-place's shape, and its
          // obligation stays hard.
          if (!grew) {
            const curCorpus = new Set(assertionCorpus(curText));
            const lostAny = assertionCorpus(baseText ?? "").some((expr) => !curCorpus.has(expr));
            if (!lostAny) corpusOnlyRels.add(rel);
          }
        }
      }
      // Fail-before proof, grouped by the stack that owns each file. Every
      // group proves on its own base copy: today's harness (config, setup,
      // mocks, fixtures, helpers, lockfiles — never a proved test file) is
      // overlaid, the baseline runs with no proved file present, and each
      // proved file is then overlaid *alone* and must fail there on its own
      // account beyond the baseline's failures. One run for the whole set
      // would let a single genuine failure prove vacuous siblings, and a
      // base run that never builds would die loading build output. Keys are
      // per file: base + build/test commands + this file's and every
      // harness file's contents today.
      // Harness = name patterns ∪ base-existing changed files only
      // tests import (classifyHarnessRels): an unclassified stub helper
      // (`src/testClient.mjs`) otherwise escapes both overlay and proof
      // key, and a stubbing turn between gates rides a cached proof.
      const harnessSet = classifyHarnessRels({
        changed,
        baseFiles,
        listed,
        readText: (rel) => readTextFile(repo.root, rel),
      });
      const harnessRels = changed.filter((rel) => harnessSet.has(rel) && !toProve.includes(rel)).sort();
      // Missing-surface credit excludes harness files: today's harness is
      // overlaid on the base below, so a base run dying on a missing
      // *remaining* file dies on real provided surface — crediting the
      // harness file itself let a stubbing helper prove by load death.
      const addedFilesAll = changed.filter((rel) => !baseFiles.has(rel) && !toProve.includes(rel) && !harnessSet.has(rel));
      // Proof-key inputs beyond this repo: workspace-sibling mirrors are
      // copied at their *current* contents (no recorded base), and
      // gateEnv/gateNetwork change what the base suite sees — all belong
      // in the key, or a cached proof rides a sibling that has moved.
      // A sibling's digest is its HEAD plus the content of whatever
      // `git status` reports dirty (clean tracked content is HEAD's).
      const proofExtraParts: string[] = [`env:${[...config.gateEnv].sort().join(",")}`, `net:${config.gateNetwork ? "1" : "0"}`];
      for (const m of mirrorSpecs) {
        if (declaredRealRoots.has(realPathOrSelf(m.root))) continue;
        const head = (await headSha(m.root)) ?? "<none>";
        const st = await runShell("git status --porcelain -z", m.root, { timeoutSec: 30 });
        const dirtyRels: string[] = [];
        const tokens = st.output.split("\0");
        for (let i = 0; i < tokens.length; i++) {
          const t = tokens[i];
          if (!/^[ MARCUDT?!]{2} /.test(t)) continue;
          if (/[RC]/.test(t.slice(0, 2))) i++;
          if (t.slice(3)) dirtyRels.push(t.slice(3));
        }
        const parts = [head];
        for (const rel of dirtyRels.sort()) parts.push(`${rel}\0${await hashFileContent(path.join(m.root, rel))}`);
        proofExtraParts.push(`${m.rel}:${crypto.createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 16)}`);
      }
      const proofExtra = proofExtraParts.join("|");
      if (toProve.length === 0) {
        const detail = !stacks.some((s) => s.commands.test) ? "no test command configured" : "no new tests to prove";
        checks.push({ check: "fail-before", repo: repo.rel, status: "skipped", detail });
      } else {
      const groups = new Map<number, { stack?: DetectedStack; files: string[] }>();
      for (const rel of toProve) {
        const owner = owningStackIndex(stacks, rel);
        const group = groups.get(owner) ?? { stack: owner >= 0 ? stacks[owner] : undefined, files: [] as string[] };
        group.files.push(rel);
        groups.set(owner, group);
      }
      for (const { stack, files: groupFiles } of groups.values()) {
        if (!baseSha || !stack?.commands.test) {
          const detail = !stack?.commands.test ? "no test command configured" : "no base revision recorded";
          checks.push({ check: "fail-before", repo: repo.rel, ...(stacks.length > 1 && stack ? { stack: stack.label } : {}), status: "skipped", detail });
          // A contract with behaviours is not proved by a proof that never ran.
          if ((behaviourCount ?? 0) > 0) failures.push(`${label(repo.rel)}unproven: fail-before proof did not run (${detail}${baseSha ? "" : "; re-freeze the contract so its bases are recorded, then build again"})`);
          continue;
        }
        const testCommand = stack.commands.test;
        const buildCommand = stack.commands.build;
        const stackLabel = stack.label;
        const configRels = harnessRels;
        // Base proofs run against their own cargo target (see repoEnv).
        // baseEnv is derived inside the uncached-proof block below, next
        // to the per-proof cache root it points Cargo at.
        // Proof keys hash bytes, not text: lockfiles routinely exceed the
        // text cap, and an oversize harness file contributing "" would let
        // a changed lockfile ride a proof earned under the old dependencies.
        const proofKeyFor = async (rel: string): Promise<string> => {
          const hash = crypto.createHash("sha256");
          // Versioned: aggregate keys proved whole sets at once and are
          // never reused under this per-file rule; v2 keys were earned under
          // loose text attribution and are never reused under the delta rule;
          // v3 keys predate the harness predicate and are never reused under it;
          // v5 keys hash oversize files by bytes instead of as empty text;
          // v6 keys exclude other proved files (isolated runs) and are never
          // reused under the scoped-attribution rule; v7 keys cover the
          // classified harness set (test-only importers overlay and key
          // beside name-pattern harness) and are never reused under it;
          // v8 keys also cover workspace-sibling contents and the
          // gateEnv/gateNetwork flags the base runs execute under.
          hash.update("fail-before-per-file-v8\n");
          hash.update(proofExtra);
          hash.update(baseSha);
          hash.update(buildCommand ?? "");
          hash.update(testCommand);
          hash.update(rel);
          hash.update(await hashFileContent(path.join(repo.root, rel)));
          for (const cfg of configRels) {
            hash.update(`config:${cfg}`);
            hash.update(await hashFileContent(path.join(repo.root, cfg)));
          }
          return hash.digest("hex").slice(0, 24);
        };
        const keyOf = (rel: string) => `${repo.rel}\0${rel}`;
        const results = new Map<string, { proved: boolean; detail?: string; weak?: boolean }>();
        const uncached: string[] = [];
        for (const rel of groupFiles) {
          const key = await proofKeyFor(rel);
          const stored = previous?.failBeforeProofKeys?.[keyOf(rel)];
          if (stored === key || stored === `${key}:weak`) {
            results.set(rel, {
              proved: true,
              detail: "cached proof: this exact test failed on the base before",
              ...(stored.endsWith(":weak") ? { weak: true } : {}),
            });
          } else {
            uncached.push(rel);
          }
        }
        if (uncached.length === 0 && groupFiles.length > 0) progress?.(`gate: fail-before proof cached for ${groupFiles.length} file(s)…`);
        if (uncached.length > 0) {
          // One temp parent for the base tree and its sibling mirrors
          // (the same layout defect as the main copy: a base run's
          // `../sib` import failed or resolved to the real sibling).
          const baseParent = fs.mkdtempSync(path.join(os.tmpdir(), "contract-base-"));
          // Private per-proof caches (see gateCacheRoot): judged code on
          // the base tree gets the same no-real-caches treatment.
          const baseCacheRoot = path.join(baseParent, ".contract-caches");
          fs.mkdirSync(baseCacheRoot, { recursive: true });
          const baseCachePrefix = cacheRedirectPrefix(baseCacheRoot);
          const baseEnv = gateCommandEnv(repoEnv(repo.root, `base-${baseSha}`, path.join(baseCacheRoot, "cargo-targets")), config.gateEnv);
          const usedBaseNames = new Set<string>();
          const baseDestFor = (root: string): string => {
            const base = path.basename(realPathOrSelf(root)) || "proj";
            let name = base;
            for (let n = 2; usedBaseNames.has(name); n++) name = `${base}-${n}`;
            usedBaseNames.add(name);
            return path.join(baseParent, name);
          };
          const baseRoot = baseDestFor(repo.root);
          const baseRemap = new Map<string, string>([[realPathOrSelf(repo.root), baseRoot]]);
          try {
            fs.mkdirSync(baseRoot, { recursive: true });
            const extract = await runShell(
              `set -o pipefail; git archive ${shellQuote(baseSha)} | tar -x -C ${shellQuote(baseRoot)}`,
              repo.root,
              { timeoutSec: 120, signal },
            );
            if (extract.exitCode !== 0) {
              for (const rel of uncached) {
                results.set(rel, { proved: false, detail: `could not materialise the base revision: ${tail(extract.output, 400)}` });
              }
            } else {
              let baseBroken = "";
              try {
                await materialiseSubmodulesAt(repo.root, baseRoot, baseSha, 0, { signal });
              } catch (err) {
                // An empty submodule posing as the base would credit vacuous
                // proofs: mark every unproved run unproved, named.
                baseBroken = err instanceof Error ? err.message : String(err);
                for (const rel of uncached) results.set(rel, { proved: false, detail: `could not materialise the base tree: ${baseBroken}` });
              }
              if (!baseBroken) {
              // Sibling base mirrors under the same parent, at their
              // recorded base commits (workspace siblings with no
              // recorded base copy current): `../sib` resolves in base
              // runs exactly as in the main copy.
              for (const m of mirrorSpecs) {
                if (realPathOrSelf(m.root) === realPathOrSelf(repo.root)) continue;
                const dest = baseDestFor(m.root);
                baseRemap.set(realPathOrSelf(m.root), dest);
                try {
                  const sibSha = validSha(baseFor(m.rel));
                  if (sibSha) {
                    fs.mkdirSync(dest, { recursive: true });
                    const sibExtract = await runShell(
                      `set -o pipefail; git archive ${shellQuote(sibSha)} | tar -x -C ${shellQuote(dest)}`,
                      m.root,
                      { timeoutSec: 120, signal },
                    );
                    if (sibExtract.exitCode === 0) await materialiseSubmodulesAt(m.root, dest, sibSha, 0, { signal });
                  } else if (!(await repoProblem(m.root))) {
                    await copyWorktree(m.root, dest, await listedFiles(m.root), 0, { signal, remap: baseRemap });
                  }
                } catch {
                  /* sibling mirror failed: the primary proof runs and
                     any sibling import fails named by its runner */
                }
              }
              // The base runs use today's harness (runner config, setup,
              // mocks, fixtures, helpers — never a proved test file), not
              // the base's: the harness decides which tests run and against
              // what doubles, and a proof earned under yesterday's harness
              // says nothing about today's suite. Proved files stay at
              // their base state until their own run overlays them alone.
              // Deleted harness files are deleted here too.
              for (const rel of configRels) {
                const target = path.join(baseRoot, rel);
                if (!fs.existsSync(path.join(repo.root, rel))) {
                  fs.rmSync(target, { force: true });
                  continue;
                }
                // Always by bytes: a text round-trip corrupts binary
                // fixtures (U+FFFD replacements) into false proofs, and
                // text harness copies identically by bytes anyway.
                fs.mkdirSync(path.dirname(target), { recursive: true });
                fs.copyFileSync(path.join(repo.root, rel), target);
              }
              linkInstalls(repo.root, baseRoot, baseRemap);
              await initSnapshotRepo(baseRoot, signal);
              // Files this change adds (not present at the base, and not
              // themselves overlaid as proved tests): a base run that dies
              // loading one of them never executed an assertion.
              const addedFiles = addedFilesAll;
              // Today's provided surface: identifiers changed sources
              // declare — every non-proved file, plus a proved file's
              // non-test regions (a colocated Rust test dying on the
              // function beside it is sensitivity to this change).
              const providedNames = providedIdentifiers([
                ...changed
                  .filter((r) => !toProve.includes(r))
                  .map((r) => readTextFile(repo.root, r))
                  .filter((t): t is string => t !== undefined),
                ...toProve
                  .filter((r) => /\.rs$/i.test(r))
                  .map((r) => {
                    const t = readTextFile(repo.root, r);
                    return t === undefined ? undefined : stripRustTestRegions(t);
                  })
                  .filter((t): t is string => t !== undefined),
              ]);
              const runBuild = async (): Promise<{ ok: boolean; output: string }> => {
                if (!buildCommand) return { ok: true, output: "" };
                const r = await runBudgeted(
                  sandboxCommand(`${baseCachePrefix}${buildCommand}`, baseRoot, [baseRoot], undefined, {
                    caches: false,
                    tempRoot: baseCacheRoot,
                    denyInstalls: true,
                    denyCredentialReads: true,
                    denyNetwork: !config.gateNetwork,
                    restrictReads: true,
                    readableRoots: [path.dirname(baseRoot)],
                  }),
                  baseRoot,
                  { timeoutSec, signal, env: baseEnv },
                );
                return { ok: r.exitCode === 0 && !r.timedOut && !r.aborted, output: r.output };
              };
              const runSuite = () =>
                runBudgeted(
                  sandboxCommand(`${baseCachePrefix}${testCommand}`, baseRoot, [baseRoot], undefined, {
                    caches: false,
                    tempRoot: baseCacheRoot,
                    denyInstalls: true,
                    denyCredentialReads: true,
                    denyNetwork: !config.gateNetwork,
                    restrictReads: true,
                    readableRoots: [path.dirname(baseRoot)],
                  }),
                  baseRoot,
                  { timeoutSec, signal, env: baseEnv },
                );
              const built = await runBuild();
              if (!built.ok) {
                for (const rel of uncached) {
                  results.set(rel, {
                    proved: false,
                    // The builder cannot act on this (the base is a frozen
                    // extract): name the human recovery in the failure
                    // itself, or the build stalls against an immovable base.
                    detail: `the base tree does not build (${buildCommand}), so no fail-before run on it can prove anything: ${tail(built.output, 400)} — the base is frozen at freeze time and cannot be rebased from here; to unblock, /c:abandon this contract, land the base fix, then re-plan and re-freeze over a tree that builds`,
                  });
                }
              } else {
                const baseline = await runSuite();
                const setParams = new Set<string>();
                for (const rel of groupFiles) {
                  const t = readTextFile(repo.root, rel);
                  if (t) for (const l of declaredSetParams(t)) setParams.add(l);
                }
                const baselineFailures = failingTests(baseline.output, setParams);
                const baselineDead =
                  compileFailure(baseline.output) || loadFailureFile(baseline.output, addedFiles, changed) !== undefined;
                for (const rel of uncached) {
                  const shown = shownRepoPath(repo.rel, rel);
                  progress?.(`gate: fail-before proof for ${shown} on the base code…`);
                  const source = path.join(repo.root, rel);
                  const content = readTextFile(repo.root, rel);
                  if (!fs.existsSync(source)) {
                    results.set(rel, { proved: false, detail: `${shown}: the reported test file is not in the tree, so there is nothing to prove` });
                    continue;
                  }
                  if (content === undefined) {
                    results.set(rel, { proved: false, detail: `${shown}: the test file is too large for Contract to verify (over ${MAX_FILE_BYTES} bytes)` });
                    continue;
                  }
                  const target = path.join(baseRoot, rel);
                  const saved = savePathState(target);
                  let outcome: { proved: boolean; detail?: string; weak?: boolean };
                  let verdictReason: string | undefined;
                  try {
                    fs.mkdirSync(path.dirname(target), { recursive: true });
                    // Mixed source/test files (colocated Rust tests): overlay
                    // only today's test regions onto the base implementation.
                    const baseText0 = /\.rs$/i.test(rel) ? await readAt(repo.root, baseSha, rel) : null;
                    const overlayText = baseText0 !== null && hasRustInlineTests(content) ? transplantRustTests(baseText0, content) : content;
                    fs.writeFileSync(target, overlayText);
                    // Rebuild so build→test pipelines judge the overlaid test.
                    const rebuilt = await runBuild();
                    if (!rebuilt.ok) {
                      // A build that compiles tests (dotnet) dies on the
                      // new API exactly as a test run would: the same
                      // missing-surface attribution applies here.
                      const surface = missingSurface(rebuilt.output, addedFiles, changed, providedNames);
                      outcome =
                        surface && !baselineDead
                          ? {
                              proved: true,
                              weak: true,
                              detail: `${shown}: proved by missing surface — the base build dies on ${surface.file ? shownRepoPath(repo.rel, surface.file) : `\`${surface.name}\``}, which this change provides`,
                            }
                          : {
                              proved: false,
                              detail: `${shown}: the base build failed with this test overlaid (${buildCommand}): ${tail(rebuilt.output, 400)}`,
                            };
                    } else {
                      const r = await runSuite();
                      // The proof rule lives in failBeforeVerdict: an
                      // attributable failing identity beyond the baseline's,
                      // never a bare non-zero exit.
                      const baseContent = await readAt(repo.root, baseSha, rel);
                      const verdict = failBeforeVerdict({
                        run: r,
                        baseline,
                        rel,
                        declaredNames: declaredTestNames(content),
                        baseDeclaredNames: baseContent ? declaredTestNames(baseContent) : new Set<string>(),
                        onlyRemovals: baseContent !== null && onlyRemovals(baseContent, content),
                        baselineFailures,
                        addedFiles,
                        changedFiles: changed,
                        providedNames,
                        setParams,
                      });
                      verdictReason = verdict.reason;
                      outcome = verdict.proved
                        ? verdict.reason === "missing-surface"
                          ? {
                              proved: true,
                              weak: true,
                              detail: `${shown}: proved by missing surface — the base run dies on ${verdict.loadFile ? shownRepoPath(repo.rel, verdict.loadFile) : `\`${verdict.surfaceName}\``}, which this change provides`,
                            }
                          : { proved: true }
                        : {
                            proved: false,
                            detail:
                              verdict.reason === "timeout"
                                ? `${shown}: the fail-before run timed out on the base code; a timeout is not proof`
                                : verdict.reason === "aborted"
                                  ? `${shown}: the fail-before run was aborted; an interruption is not proof`
                                  : verdict.reason === "baseline-interrupted"
                                    ? `${shown}: the baseline run without this test was ${baseline.timedOut ? "timed out" : "aborted"}, so no failure can be attributed to this test by delta`
                                    : verdict.reason === "load" && verdict.loadFile
                                      ? `${shown}: the fail-before run could not load the new tests: they need ${shownRepoPath(repo.rel, verdict.loadFile)}, which this change does not provide (and the baseline is itself dead, so nothing can be attributed) — a load failure proves nothing about the behaviour. Test through an entry point that existed before the change.`
                                      : verdict.reason === "compile"
                                        ? `${shown}: the fail-before run died compiling or loading the tests on the base code, before any assertion ran, on surface this change does not provide — a compile failure proves nothing about the behaviour. Test through an entry point that existed before the change.`
                                        : verdict.reason === "passes-on-base"
                                          ? `${shown}: the new test passes on the code as it was before this change; it proves nothing about it`
                                          : `${shown}: no test from this file fails on the base code beyond the tests already failing there — the failure cannot be attributed to this test`,
                          };
                    }
                    // Preservation-shaped corpus change: obligated only by
                    // corpus shape, and the file passes on the base — that
                    // is preservation observed, not a proof owed. Recorded
                    // weak (named at commit), so legit test refactors stop
                    // deadlocking against an impossible obligation.
                    if (!outcome.proved && verdictReason === "passes-on-base" && corpusOnlyRels.has(rel)) {
                      outcome = {
                        proved: true,
                        weak: true,
                        detail: `${shown}: preservation-shaped change — this file passes on the base code, so it owes no fail-before proof (its assertion corpus changed shape); weak evidence, not a behaviour proof`,
                      };
                    }
                  } finally {
                    restorePathState(target, saved);
                  }
                  results.set(rel, outcome);
                  if (outcome.proved) proofKeys[keyOf(rel)] = `${await proofKeyFor(rel)}${outcome.weak ? ":weak" : ""}`;
                }
              }
              } // if (!baseBroken)
            }
          } finally {
            fs.rmSync(baseParent, { recursive: true, force: true });
          }
        }
        let allProved = true;
        for (const rel of groupFiles) {
          const res = results.get(rel) ?? { proved: false, detail: "proof did not run" };
          if (!res.proved) allProved = false;
          failBefore.push({
            test: shownRepoPath(repo.rel, rel),
            proved: res.proved,
            ...(res.detail ? { detail: res.detail } : {}),
            ...(res.weak ? { weak: true } : {}),
          });
        }
        checks.push({
          check: "fail-before",
          repo: repo.rel,
          ...(stacks.length > 1 ? { stack: stackLabel } : {}),
          status: signal?.aborted ? "skipped" : allProved ? "passed" : "failed",
          command: testCommand,
          ...(signal?.aborted ? { detail: "aborted" } : uncached.length === 0 ? { detail: "cached proof" } : {}),
        });
      } // groups loop
      } // toProve.length > 0
    } finally {
      if (ownCopy) fs.rmSync(copyRoot, { recursive: true, force: true });
    }
  }
  } finally {
    fs.rmSync(gateParent, { recursive: true, force: true });
  }

  if (behaviourCount === 0) {
    failures.push("contract has no Done-when lines; there are no behaviours to prove");
  }
  const behaviours = behaviourCount ?? 0;
  // Fail-closed on missing execution evidence: a contract with behaviours
  // is not proved by a suite that never ran (undetected stack, a workspace
  // command that matched no package, tests disabled by config).
  if (behaviours > 0 && !anyTestsRan && !testsBlocked && !signal?.aborted) {
    failures.push("unproven: no test command executed in any repository — Contract could not prove the behaviours without running tests (configure commands.test, or fix stack detection for this project)");
  }
  if (behaviours > 0 && countingComplete && !signal?.aborted && totalTestCases < behaviours) {
    failures.push(
      `coverage: contract has ${behaviours} Done-when behaviour(s) but only ${totalTestCases} test case(s) in the new/changed tests`,
    );
  }

  for (const f of failBefore) if (!f.proved && !signal?.aborted) failures.push(`fail-before: ${f.detail ?? f.test}`);

  // Participation floors: the three evidence sets — coverage counts,
  // fail-before obligation, executed tests — must intersect. An empty
  // changed set proves nothing however green the legacy suite is, and
  // a recognisable executed count below the behaviour count means the
  // counted cases never ran.
  if (behaviours > 0 && changedShown.length === 0 && !signal?.aborted) {
    failures.push(
      "no changes against the contract base: nothing was built, so no Done-when behaviour is proved (a PASS here would rest entirely on pre-existing tests encoding the old behaviour)",
    );
  }
  if (behaviours > 0 && anyTestsRan && executedKnown && !signal?.aborted && totalExecuted < behaviours) {
    failures.push(
      `coverage: contract has ${behaviours} Done-when behaviour(s) but only ${totalExecuted} test(s) executed in the judged copies`,
    );
  }
  // The verdict binds the bytes it judged: re-hash the real tree now
  // and fail as "tree moved during gate" on any drift since the
  // pre-copy hash (a save landing mid-gate otherwise leaves a PASS
  // describing a tree the copy never held).
  if (!signal?.aborted) {
    for (const tracked of treeCheck) {
      if ((await hashFileContent(path.join(tracked.root, tracked.rel))) !== tracked.hash) {
        failures.push(
          `tree moved during gate: ${tracked.shown} changed after Contract hashed it, so this verdict does not describe the current tree — rerun the gate`,
        );
        break;
      }
    }
  }

  if (signal?.aborted && !failures.some((f) => f.includes("aborted"))) failures.push("gate aborted");
  const result: GateResult = {
    at: Date.now(),
    ok: failures.length === 0,
    checks,
    failures,
    changedFiles: changedShown,
    hygiene,
    weakening,
    failBefore,
    failBeforeProofKeys: proofKeys,
    treeHash: hashTreeParts(treeParts),
    ...(formatChanged.length > 0 ? { formatChanged } : {}),
    ...(instrumentChanged.length > 0 ? { instrumentChanged } : {}),
  };
  // An aborted run is no verdict: it writes nothing a later reader could
  // mistake for one (the caller still gets the result for its message).
  if (!options.ephemeral && !signal?.aborted) writeGate(cwd, name, result);
  return result;
}
