/**
 * The gate: Contract's programmatic verdict on a build — the bouncer that
 * decides "done" so the builder's word doesn't have to. Formatting runs in
 * each real tree; build, tests and lint run in a private copy per repository
 * with installed dependencies cloned in; changed files are checked for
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
  git,
  hashFileContent,
  headSha,
  initSnapshotRepo,
  mirrorInstalls,
  listedFiles,
  materialiseSubmodulesAt,
  pathsAt,
  readAt,
  realPathOrSelf,
  repoProblem,
  runShell,
  type ShellResult,
  worktreeBytes,
} from "./git.ts";
import { cacheEnvFor, cacheRedirectPrefix, envNameAllowed, privateTempRoot, shellQuote } from "./execenv.ts";
import { detectStacks, detectStacksEx, type DetectedStack, type StackCommands } from "./stack.ts";
import { assertStateFileContained, changeDir, doneWhenItems, readActive, readChange, readContract, resolveRepos, shownRepoPath, stateRoot, withStateLockSync, writeJson } from "./state.ts";
import { ADAPTER_FILE, adapterHarness, adapterInstrument, adapterMatchesAny, adapterReportPath, loadAdapter, type Adapter } from "./adapter.ts";
import { isSuiteLoadIdentity, readStructuredReport, reportTestKey, testsForFile, type StructuredReport } from "./report.ts";

export interface CheckOutcome {
  check: "format" | "build" | "tests" | "lint" | "fail-before";
  repo: string;
  /** The stack that ran it, when a repository declares several. */
  stack?: string;
  status: "passed" | "failed" | "skipped" | "not configured";
  command?: string;
  detail?: string;
}

export type WeakProofKind = "missing-surface" | "preservation";

export interface GateResult {
  at: number;
  ok: boolean;
  checks: CheckOutcome[];
  failures: string[];
  changedFiles: string[];
  hygiene: string[];
  failBefore: { test: string; proved: boolean; detail?: string; weak?: boolean; kind?: WeakProofKind }[];
  /** Manifest/runner files whose test/build definitions differ from the base: the PASS was earned under today's instruments, named so commit can downgrade it. */
  instrumentChanged?: string[];
  /** Per-file proof keys (`<repo>\0<path>` → hash of base + build/test commands + test and runner-config contents) whose fail-before proof was earned. */
  failBeforeProofKeys?: Record<string, string>;
  /** Hash of the changed files' contents this verdict judged; commit re-checks it so a PASS cannot silently go stale. */
  treeHash?: string;
  /** Files the format check would change (named so a formatting miss fails by name, never silently). */
  formatChanged?: string[];
  /** Fingerprint of the gate's inputs when the verdict was earned; equal means the verdict can be reused. */
  inputKey?: string;
  /** Set when the last stored verdict was returned because nothing it judges changed. */
  reused?: boolean;
}

export function gatePath(cwd: string, name: string): string {
  const file = path.join(changeDir(cwd, name), "gate.json");
  assertStateFileContained(cwd, file);
  return file;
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
    if (parsed.inputKey !== undefined && typeof parsed.inputKey !== "string") return undefined;
    if (parsed.reused !== undefined && typeof parsed.reused !== "boolean") return undefined;
    if (parsed.failBeforeProofKeys !== undefined) {
      if (!parsed.failBeforeProofKeys || typeof parsed.failBeforeProofKeys !== "object" || Array.isArray(parsed.failBeforeProofKeys)) return undefined;
      if (!Object.values(parsed.failBeforeProofKeys).every((v) => typeof v === "string")) return undefined;
    }
    if (parsed.instrumentChanged !== undefined && (!Array.isArray(parsed.instrumentChanged) || !parsed.instrumentChanged.every((v) => typeof v === "string"))) return undefined;
    return {
      ...parsed,
      hygiene: Array.isArray(parsed.hygiene) ? parsed.hygiene : [],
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
    else if (c.status === "skipped" && /build failed|format check failed|copy refused/.test(c.detail ?? "")) score += 10;
  }
  return score;
}

export interface GateSummaryOptions {
  maxFailures?: number;
  maxChars?: number;
  /** Full report to point at when this summary is truncated (written beside gate.json). */
  fullPath?: string;
}

function gateSummaryLines(gate: GateResult, full: boolean, maxFailures: number): { lines: string[]; truncated: boolean } {
  const multiStack = new Set(gate.checks.map((c) => c.stack).filter(Boolean)).size > 1;
  const checks = gate.checks.map((c) => `${c.check}${multiStack && c.stack ? ` (${c.stack})` : ""}: ${c.status}`).join(" · ");
  const lines = [`Gate ${gate.ok ? "PASS" : "FAIL"} (${checks})`, `Changed: ${gate.changedFiles.length} file(s)`];
  if (gate.reused) lines.push("Reused the last verdict: the tree, contract and config are unchanged since it was judged.");
  let truncated = false;
  if (gate.formatChanged?.length) {
    const shown = full ? gate.formatChanged : gate.formatChanged.slice(0, 20);
    if (!full && gate.formatChanged.length > shown.length) truncated = true;
    lines.push(`Format would change: ${shown.join(", ")}${!full && gate.formatChanged.length > shown.length ? ` and ${gate.formatChanged.length - shown.length} more` : ""}`);
  }
  if (gate.instrumentChanged?.length) {
    const shown = full ? gate.instrumentChanged : gate.instrumentChanged.slice(0, 20);
    if (!full && gate.instrumentChanged.length > shown.length) truncated = true;
    lines.push(
      `Measurement changed vs base: ${shown.join(", ")}${!full && gate.instrumentChanged.length > shown.length ? ` and ${gate.instrumentChanged.length - shown.length} more` : ""} (test/build scripts or runner config differ from the contract base)`,
    );
  }
  const weakMissing = gate.failBefore.filter((f) => f.weak && f.kind !== "preservation").length;
  const weakPreservation = gate.failBefore.filter((f) => f.weak && f.kind === "preservation").length;
  if (weakMissing > 0) {
    lines.push(`Proved by missing surface only (existence, not a failing assertion on the base): ${weakMissing} test file(s)`);
  }
  if (weakPreservation > 0) {
    lines.push(`Preservation only (these files existed at the base and stay green there): ${weakPreservation} test file(s) — weak evidence, named at commit`);
  }
  if (full) {
    if (gate.changedFiles.length > 0) {
      lines.push("", "Changed files:", ...gate.changedFiles.map((file) => `- ${file}`));
    }
    if (gate.hygiene.length > 0) {
      lines.push("", "Hygiene:", ...gate.hygiene.map((issue) => `- ${issue}`));
    }
    if (gate.failBefore.length > 0) {
      lines.push("", "Fail-before proofs:");
      for (const proof of gate.failBefore) {
        const outcome = proof.proved ? (proof.weak ? `weak${proof.kind ? ` (${proof.kind})` : ""}` : "strong") : "unproved";
        lines.push(`- ${proof.test}: ${outcome}${proof.detail ? ` — ${proof.detail}` : ""}`);
      }
    }
  }
  if (gate.failures.length > 0) {
    const shown = full ? gate.failures : gate.failures.slice(0, maxFailures);
    lines.push("", ...shown.map((f) => `- ${f}`));
    if (gate.failures.length > shown.length) {
      truncated = true;
      lines.push(`- … and ${gate.failures.length - shown.length} more failure(s) (showing ${shown.length} of ${gate.failures.length})`);
    }
  }
  return { lines, truncated };
}

/** One-block human/builder summary of a gate result; bounds keep prompts lean and point at the full report when cut. */
export function gateSummary(gate: GateResult, opts: GateSummaryOptions = {}): string {
  const maxFailures = opts.maxFailures ?? 12;
  const maxChars = opts.maxChars ?? 12_000;
  const { lines, truncated } = gateSummaryLines(gate, false, maxFailures);
  let body = lines.join("\n");
  if (body.length <= maxChars && truncated && opts.fullPath) {
    body += `\nFull gate output: ${opts.fullPath}`;
    if (body.length <= maxChars) return body;
  }
  if (body.length <= maxChars) return body;
  const pathNote = opts.fullPath ? `; full gate output: ${opts.fullPath}` : "";
  const marker = `\n… summary truncated at ${maxChars} chars; fix the shown failures first${pathNote}`;
  if (maxChars <= marker.length) {
    const plain = `\n… summary truncated at ${maxChars} chars; fix the shown failures first`;
    if (maxChars <= plain.length) return body.slice(0, maxChars);
    return `${body.slice(0, maxChars - plain.length)}${plain}`;
  }
  return `${body.slice(0, maxChars - marker.length)}${marker}`;
}

/** The full gate report saved beside gate.json: every failure, changed file and proof, unprefixed. */
export function gateFullSummary(gate: GateResult): string {
  return gateSummaryLines(gate, true, Number.MAX_SAFE_INTEGER).lines.join("\n");
}

export function gateTextPath(cwd: string, name: string): string {
  const file = path.join(changeDir(cwd, name), "gate.txt");
  assertStateFileContained(cwd, file);
  return file;
}

/** The full report's project-relative path for prompts, preferring gate.txt and falling back to a stored gate.json. */
export function gateFullOutputPath(cwd: string, name: string): string | undefined {
  try {
    const text = gateTextPath(cwd, name);
    if (fs.existsSync(text)) return path.relative(cwd, text).split(path.sep).join("/");
  } catch {
    /* containment or invalid name: try gate.json below */
  }
  try {
    const json = gatePath(cwd, name);
    if (fs.existsSync(json)) return path.relative(cwd, json).split(path.sep).join("/");
  } catch {
    /* no readable path */
  }
  return undefined;
}

export function writeGate(cwd: string, name: string, gate: GateResult, still?: () => boolean): void {
  withStateLockSync(cwd, () => {
    // Identity-bound verdict: the caller's `still` re-proves under the state
    // lock that the contract this gate judged is still the active one and at
    // the same freeze generation; a contract committed, abandoned or
    // re-frozen while the gate ran never inherits this verdict or its proofs.
    if (still && !still()) return;
    fs.mkdirSync(path.dirname(gatePath(cwd, name)), { recursive: true });
    const tmp = `${gatePath(cwd, name)}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(gate, null, 2)}\n`);
    fs.renameSync(tmp, gatePath(cwd, name));
    // The full report sits beside the verdict so a truncated summary can
    // point the builder at every failure without a second gate run.
    try {
      const text = gateTextPath(cwd, name);
      const textTmp = `${text}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
      fs.writeFileSync(textTmp, `${gateFullSummary(gate)}\n`);
      fs.renameSync(textTmp, text);
    } catch {
      // Best effort: gate.json still holds the complete verdict, and a stale
      // gate.txt from an earlier verdict must not be pointed at.
      try {
        fs.rmSync(gateTextPath(cwd, name), { force: true });
      } catch {
        /* nothing stale to remove */
      }
    }
  });
}

/** Forget a change's last verdict (a re-freeze starts with none, never a stale PASS). */
export function removeGate(cwd: string, name: string): void {
  try {
    fs.rmSync(gatePath(cwd, name), { force: true });
  } catch {
    /* already gone */
  }
  try {
    fs.rmSync(gateTextPath(cwd, name), { force: true });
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
  for (const { rel, content: raw } of files) {
    // Lossy-decode NULs away instead of skipping the file: one NUL byte
    // must not blind the secret/marker scan for the whole file.
    const content = raw.includes("\0") ? raw.replace(/\0/g, " ") : raw;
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
const COMPILE_FAILURE = new RegExp(
  [
    /^\s*error\[E\d+\]:/,
    /^\s*error:.*could not compile\b/,
    /^\s*error:.*not found in this scope/,
    /^\s*\[ERROR\].*COMPILATION ERROR/,
    /^\s*\[ERROR\].*cannot find symbol/,
    /^\s*\[ERROR\].*package [\w./-]+ does not exist/,
    /^\s*\S+\.java:\d+:\s*error: package [\w./-]+ does not exist/,
    /^\s*\S+\.go:\d+:\d+:\s*undefined:\s*\S+/,
    /^\s*(?:NameError|AttributeError|ImportError|ModuleNotFoundError):/,
    /^\s*E\s+(?:NameError|AttributeError|ImportError|ModuleNotFoundError):/,
    /^\s*(?:FAILED|FAIL)\s+.*\s+-\s*(?:NameError|AttributeError|ImportError|ModuleNotFoundError):/,
    /\berror TS\d+:/,
  ]
    .map((r) => r.source)
    .join("|"),
  "m",
);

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

export type FailBeforeReason =
  | "proved"
  | "missing-surface"
  | "timeout"
  | "aborted"
  | "baseline-interrupted"
  | "load"
  | "compile"
  | "passes-on-base"
  | "unattributed"
  | "no-file-tests"
  | "no-new-failure"
  | "unproved";

/**
 * The one fail-before proof rule, for every runner and both evidence
 * shapes (stdout identities or a structured report): the overlaid run
 * must carry a failing test identity attributable to this file whose name
 * this file did not already declare at the base, or a missing-surface
 * death this change itself provides (weak). Timeouts, aborts, a
 * compile/load death and an interrupted baseline prove nothing; a
 * compile/load death matching surface this change provides is the weak
 * missing-surface proof, never a strong one; a report's suite-load rows
 * (a suite that failed to run) are not executed test identities. Pure.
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
  /** Structured overlay report when the stack declares one; absent keeps the legacy stdout path. */
  overlay?: StructuredReport;
  base?: StructuredReport;
  baseFileExists?: boolean;
}): { proved: boolean; reason: FailBeforeReason; loadFile?: string; surfaceName?: string; weakPreservation?: boolean; detail?: string } {
  const { run, baseline } = args;
  if (run.timedOut) return { proved: false, reason: "timeout", detail: "the fail-before run timed out on the base code; a timeout is not proof" };
  if (run.aborted) return { proved: false, reason: "aborted", detail: "the fail-before run was aborted; an interruption is not proof" };
  if (baseline.timedOut || baseline.aborted) {
    return {
      proved: false,
      reason: "baseline-interrupted",
      detail: `the baseline run without this test was ${baseline.timedOut ? "timed out" : "aborted"}, so no failure can be attributed by delta`,
    };
  }
  const reportMode = args.overlay !== undefined;
  const overlayTests = reportMode ? testsForFile(args.overlay!, args.rel).filter((t) => !isSuiteLoadIdentity(t)) : [];
  const baseTests = reportMode && args.base ? testsForFile(args.base, args.rel).filter((t) => !isSuiteLoadIdentity(t)) : [];
  const overlayFailed = overlayTests.filter((t) => t.status === "failed");
  const baseFailed = reportMode && args.base ? args.base.tests.filter((t) => t.status === "failed" && !isSuiteLoadIdentity(t)) : [];
  const runFailures = reportMode ? overlayFailed.map((t) => ({ id: t.name, ...(t.file ? { file: t.file } : {}) })) : failingTests(run.output, args.setParams);
  const baselineFailures =
    args.baselineFailures ??
    (reportMode ? baseFailed.map((t) => ({ id: t.name, ...(t.file ? { file: t.file } : {}) })) : failingTests(baseline.output, args.setParams));
  const baseNames = args.baseDeclaredNames ?? new Set<string>();
  const grew = args.declaredNames.size > baseNames.size;
  const grewDetail = (() => {
    const newDeclared = [...args.declaredNames].filter((name) => !baseNames.has(name));
    return `new declared test(s) (${newDeclared.slice(0, 5).join(", ")}${newDeclared.length > 5 ? `, … ${newDeclared.length - 5} more` : ""}) do not fail on the base code beyond the tests already failing there — a new test that passes on the base proves nothing about the behaviour; make it fail before the change (a test file of its own works too)`;
  })();
  const reportPass = (): ReturnType<typeof failBeforeVerdict> => {
    if (args.baseFileExists && overlayTests.length <= baseTests.length) {
      return { proved: false, reason: "passes-on-base", weakPreservation: true, detail: "this file existed at the base and passes there, so it proves preservation, not new behaviour" };
    }
    return { proved: false, reason: "passes-on-base", detail: "the new test passes on the code as it was before this change" };
  };
  if (run.exitCode === 0) {
    if (reportMode) {
      // A report naming no executed tests from this file proves nothing,
      // even when the runner exits 0: preservation needs the tests named.
      if (overlayTests.length === 0) {
        return { proved: false, reason: "no-file-tests", detail: "the structured report names no executed tests from this file" };
      }
      return reportPass();
    }
    if (args.baseFileExists && !grew) {
      return { proved: false, reason: "passes-on-base", weakPreservation: true, detail: "this file existed at the base and passes there, so it proves preservation, not new behaviour" };
    }
    if (args.baseFileExists && grew) return { proved: false, reason: "passes-on-base", detail: grewDetail };
    return { proved: false, reason: "passes-on-base" };
  }

  // Compile/load deaths are anchored to runner/compiler error lines, not
  // matched as words anywhere in output: a test named "… is not defined"
  // or an assertion diff quoting the message is a real executed failure.
  const compileRun = compileFailure(run.output);
  const loadOutput = loadFailureFile(run.output, args.addedFiles, args.changedFiles);
  const baselineDead =
    baselineFailures.length === 0 &&
    (compileFailure(baseline.output) || loadFailureFile(baseline.output, args.addedFiles, args.changedFiles) !== undefined);
  // A structural death (anchored compile/load line, or no executed identity
  // at all) can carry an attribution only when the missing surface is this
  // change's own (`missingSurface`); suite-load report rows were filtered out
  // above and are never an executed identity.
  const structuralRun = runFailures.length === 0 || compileRun || loadOutput !== undefined;
  const surface = structuralRun ? missingSurface(run.output, args.addedFiles, args.changedFiles, args.providedNames) : undefined;
  if (surface && !baselineDead) return { proved: true, reason: "missing-surface", loadFile: surface.file, surfaceName: surface.name };
  const loadFile = run.exitCode !== 0 ? loadOutput : undefined;
  if (loadFile) return { proved: false, reason: "load", loadFile };
  if (compileRun) return { proved: false, reason: "compile" };
  if (reportMode) {
    if (overlayTests.length === 0) {
      return { proved: false, reason: "no-file-tests", detail: "the structured report names no executed tests from this file" };
    }
    const baseDeclared = new Set(baseTests.map(reportTestKey));
    const baseFailedKeys = new Set(baseFailed.map(reportTestKey));
    const fresh = overlayFailed.some((t) => !baseDeclared.has(reportTestKey(t)) && !baseFailedKeys.has(reportTestKey(t)));
    if (fresh) return { proved: true, reason: "proved" };
    if (overlayFailed.length === 0) return reportPass();
    if (args.baseFileExists && overlayTests.length <= baseTests.length) {
      return {
        proved: false,
        reason: "unproved",
        weakPreservation: true,
        detail: "preservation — this file existed at the base and adds no tests, so it proves preservation, not new behaviour",
      };
    }
    return {
      proved: false,
      reason: "no-new-failure",
      detail: "no new test from this file fails on the base code beyond the tests already declared there — a new test that passes on the base proves nothing",
    };
  }

  const mine = failingForFile(runFailures, args.rel, args.declaredNames);
  // Baseline delta: an identity already failing in the no-overlay baseline
  // (same leaf, file-compatible — attributed to the same file or to
  // neither) lends no proof, whatever name this file declares. A failure
  // the baseline attributes to a *different* file is a different identity
  // and stays a delta when this file's run attributes it here.
  const beyondBaseline = (f: FailingTest): boolean =>
    !baselineFailures.some((b) => {
      if (failingKey(b.id) !== failingKey(f.id)) return false;
      if (b.file === undefined || f.file === undefined) return b.file === undefined && f.file === undefined;
      return b.file.replace(/^\.\//, "") === f.file.replace(/^\.\//, "");
    });
  const delta = mine.filter(beyondBaseline);
  const fresh = delta.some((f) => !baseNames.has(f.id) && !baseNames.has(failingKey(f.id)));
  const subset = args.onlyRemovals === true && delta.length > 0;
  const assertionSignature = ASSERT_SIGNATURE.test(run.output);
  // A clean baseline need not exit 0: empty suites exit 5 under both
  // pytest and unittest ("NO TESTS RAN") — clean means no failing
  // identity and no assertion/compile signature in its output.
  const baselineClean =
    baseline.exitCode === 0 ||
    (baselineFailures.length === 0 && !ASSERT_SIGNATURE.test(baseline.output) && !compileFailure(baseline.output));
  const fallback = baselineClean && runFailures.length === 0 && assertionSignature;
  if (fresh || subset || fallback) return { proved: true, reason: "proved" };
  if (args.baseFileExists && !grew) {
    return {
      proved: false,
      reason: "unattributed",
      weakPreservation: true,
      detail: "preservation — this file existed at the base and adds no tests, so it proves preservation, not new behaviour",
    };
  }
  if (args.baseFileExists && grew) return { proved: false, reason: "unattributed", detail: grewDetail };
  return { proved: false, reason: "unattributed" };
}

function tail(text: string, chars = 1_500): string {
  const trimmed = text.trim();
  return trimmed.length <= chars ? trimmed : `…\n${trimmed.slice(-chars)}`;
}

/**
 * Bounded failing identities and their runner messages from a structured
 * report: the stdout tail of a red suite is the runner's summary, while the
 * assertion lives in the report the gate already parses — naming it here
 * lets the builder fix without re-running the suite just to read it.
 */
function reportFailureLines(report: StructuredReport | undefined, limit = 5): string[] {
  const failed = report?.tests.filter((t) => t.status === "failed" && !isSuiteLoadIdentity(t)) ?? [];
  if (failed.length === 0) return [];
  const lines = failed.slice(0, limit).map((t) => `- ${t.name}${t.message ? `: ${t.message}` : ""}`);
  if (failed.length > limit) lines.push(`- … and ${failed.length - limit} more failing test(s)`);
  return ["Failing tests:", ...lines];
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
 * The deepest-existing-prefix resolution of `p`: symlinks in the
 * existing prefix resolve, the missing tail is appended lexically.
 * `realpathSync` alone fails outright on a missing tail and a lexical
 * fallback would leave a planted symlink prefix unresolved — the
 * exact shape a hostile parent symlink takes.
 */
function resolvedPath(p: string): string {
  const rest: string[] = [];
  let cur = p;
  for (;;) {
    try {
      return path.join(fs.realpathSync(cur), ...rest.reverse());
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return p;
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

/**
 * Whether writing to `target` would land outside `boundary` once
 * symlinks are followed — judged where bytes land, like every other
 * containment check in Contract. Host-side writes into judged trees
 * (apply-back, base overlays, restores) go through this: a parent
 * symlink planted by judged code (or shipped in a base tree) must
 * never let the host write through it to the real filesystem.
 */
function parentEscapesBoundary(boundary: string, target: string): boolean {
  const realBoundary = realPathOrSelf(boundary);
  const landedParent = resolvedPath(path.dirname(target));
  return !(landedParent === realBoundary || landedParent.startsWith(`${realBoundary}${path.sep}`));
}

/**
 * Tripwire snapshot of the real-tree files judged code must never
 * write: each repo's git config and hooks (wherever `core.hooksPath`
 * points them). Gate scripts run unsandboxed in copies; reaching back
 * into the real `.git/hooks` or `.git/config` plants execution on the
 * human's next git command. Contract's own state dir is deliberately
 * absent: other Contract commands write it concurrently (planning,
 * abandon, commit), so hashing it would blame judged code for the
 * human's normal work; atomic state writes and the gate lock guard it.
 * Detection by content diff replaces the kernel deny that used to
 * promise prevention — stated plainly, never as confinement.
 */
interface CriticalSnapshot {
  files: Map<string, string>;
  dirs: string[];
}

async function snapshotCriticalFiles(repos: { rel: string; root: string }[]): Promise<CriticalSnapshot> {
  const files = new Map<string, string>();
  const dirs: string[] = [];
  const addFile = async (file: string): Promise<void> => {
    files.set(file, await hashFileContent(file));
  };
  const walk = async (dir: string): Promise<void> => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const at = path.join(dir, e.name);
      if (e.isDirectory()) await walk(at);
      else if (e.isFile() || e.isSymbolicLink()) await addFile(at);
    }
  };
  for (const repo of repos) {
    try {
      const common = (await git(repo.root, ["rev-parse", "--git-common-dir"], { allowFail: true })).stdout.trim();
      if (common) {
        const gitCommon = path.resolve(repo.root, common);
        await addFile(path.join(gitCommon, "config")).catch(() => undefined);
        const hooksOut = (await git(repo.root, ["rev-parse", "--git-path", "hooks"], { allowFail: true })).stdout.trim();
        const hooksDir = hooksOut ? path.resolve(repo.root, hooksOut) : path.join(gitCommon, "hooks");
        dirs.push(hooksDir);
        await walk(hooksDir);
        const hooksPath = (await git(repo.root, ["config", "--get", "core.hooksPath"], { allowFail: true })).stdout.trim();
        if (hooksPath) {
          const custom = path.resolve(repo.root, hooksPath);
          if (custom !== hooksDir) {
            dirs.push(custom);
            await walk(custom);
          }
        }
      }
    } catch {
      /* not a repo: nothing to tripwire (named elsewhere) */
    }
  }
  return { files, dirs };
}

/** Paths whose bytes moved, vanished, or appeared under the snapshotted dirs since the snapshot. */
async function criticalDrift(snap: CriticalSnapshot): Promise<string[]> {
  const drift: string[] = [];
  for (const [file, hash] of snap.files) {
    if ((await hashFileContent(file)) !== hash) drift.push(file);
  }
  const now = new Set<string>();
  const walk = async (dir: string): Promise<void> => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const at = path.join(dir, e.name);
      if (e.isDirectory()) await walk(at);
      else if (e.isFile() || e.isSymbolicLink()) now.add(at);
    }
  };
  for (const dir of snap.dirs) await walk(dir);
  for (const file of now) if (!snap.files.has(file)) drift.push(file);
  return drift;
}

function restorePathState(boundary: string, target: string, saved: PathState): void {
  // Judged suite code may have replaced a parent component with a
  // symlink since the save; restoring through it would write the
  // saved bytes outside the disposable copy. Skip the restore then —
  // a later proof in this run reads an unrestored base and fails
  // safe (unproved) rather than the host writing through the link.
  if (parentEscapesBoundary(boundary, target)) return;
  try {
    if (saved.kind === "absent") {
      fs.rmSync(target, { force: true });
    } else if (saved.kind === "file") {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      // Unlink first: writing onto a destination symlink (planted by the
      // suite between save and restore) would follow it outside the copy.
      fs.rmSync(target, { force: true });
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

/** The one env allowlist lives in execenv.ts (`envNameAllowed`): gate commands inherit toolchain/locale plumbing only, plus config `gateEnv` names. */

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
/** Case-insensitive manifest spellings (APFS finds `jest.config.*`-style variants detection also finds). */
const CONFIG_MANIFESTS_LOWER = new Set([...CONFIG_MANIFESTS].map((m) => m.toLowerCase()));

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
 * Instrument comparison is whole-file, deliberately: the previous
 * "surface" comparison (package.json scripts only, Makefile recipes only)
 * let runner config inside package.json (`jest.testPathIgnorePatterns`)
 * and Makefile variables/includes redefine measurement invisibly. Whole-
 * file text equality is the simple predicate with no exempt decisive
 * corner; dependency-only edits to a manifest therefore also name as
 * instrument changes — being asked once (/c:approve-instruments) is the
 * cost, and it is the honest one.
 */

/**
 * Whether a changed manifest's test/build definitions differ from the
 * base revision's. The gate's instruments are builder-editable text;
 * a PASS earned under rewritten scripts must be named, never silent —
 * commit downgrades it to an explicit commit-anyway.
 */
const INSTRUMENT_EXTRA_NAMES = new Set([
  "angular.json",
  "deno.json",
  "deno.jsonc",
  "composer.json",
  "Gemfile",
  "flake.nix",
  "package.swift",
  "vitest.workspace.ts",
  "vitest.workspace.mts",
  "vitest.workspace.js",
  "vitest.workspace.mjs",
]);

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
  if (rel === ADAPTER_FILE) return true;
  const base = rel.split("/").pop() ?? rel;
  const lower = base.toLowerCase();
  return (
    isConfigLike(rel) ||
    INSTRUMENT_EXTRA_NAMES.has(lower) ||
    /\.csproj$/i.test(base) ||
    /\.sln$/i.test(base) ||
    /\.runsettings$/i.test(base)
  );
}

export function instrumentDiffers(
  rel: string,
  baseText: string | null,
  curText: string | undefined,
  instrument: (rel: string) => boolean = isInstrument,
): boolean {
  if (!instrument(rel)) return false;
  if (curText === undefined) return baseText !== null;
  if (baseText === null) return true;
  return baseText !== curText;
}

export function isConfigLike(rel: string): boolean {
  const base = rel.split("/").pop() ?? rel;
  const lower = base.toLowerCase();
  const segments = rel.split("/").map((s) => s.toLowerCase());
  return (
    CONFIG_MANIFESTS.has(base) ||
    CONFIG_MANIFESTS_LOWER.has(lower) ||
    // Runner/build config by tool-prefixed filename shape, never any
    // source whose stem merely contains "config" (`src/config.ts`,
    // `src/app.config.ts` are application code; `runner-config.json`,
    // `tooling.config.mjs` and `jest.config.ts` are instruments).
    /(?:^|[._-])(?:jest|vitest|vite|webpack|rollup|babel|eslint|prettier|playwright|cypress|karma|ava|mocha|next|nuxt|svelte|astro|tailwind|postcss|storybook|gatsby|remix|tooling|runner|test|tests|build|dev|release|semantic|commitlint|lint-?staged|stylelint|biome|oxlint|esbuild|swc|rspack|turbo|lerna|nx|tsup|unbuild|electron|drizzle|prisma|wrangler|wdio)[._-]config(?:[._-]|$)/.test(lower) ||
    /^(?:ts|js)config(?:\.[^/]+)?\.json$/.test(lower) ||
    segments.some((s) => s === "tsconfig" || s === "tsconfigs") ||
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
  const file = path.join(changeDir(cwd, name), "instruments.json");
  assertStateFileContained(cwd, file);
  return file;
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
    const loadedAdapter = loadAdapter(repo.root);
    const adapter = loadedAdapter.error ? undefined : loadedAdapter.adapter;
    for (const rel of await changedFiles(repo.root, validSha(recorded))) {
      if (adapter ? adapterInstrument(adapter, rel) : isInstrument(rel)) out[shownRepoPath(repo.rel, rel)] = await hashFileContent(path.join(repo.root, rel));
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

/** Test-specific path segments: support files by name wherever they sit (`__mocks__`, testdata, test-utils). */
const TEST_ONLY_SEGMENTS = new Set([
  "__fixtures__",
  "__mocks__",
  "test-support",
  "test_support",
  "testdata",
  "test-data",
  "testutils",
  "test-utils",
  "testutil",
  "test-util",
  "testsupport",
]);

/** Names that are test support only inside a test tree: `src/support`, `src/helpers` and `src/testing` are ordinary application source. */
const AMBIGUOUS_SUPPORT_SEGMENTS = new Set(["fixtures", "fixture", "mocks", "mock", "support", "helpers", "testing"]);
const TEST_ROOT_SEGMENTS = new Set(["test", "tests", "__tests__", "spec", "specs"]);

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
  const inTestTree = segments.some((s) => TEST_ROOT_SEGMENTS.has(s));
  if (segments.some((s) => TEST_ONLY_SEGMENTS.has(s))) return true;
  if (inTestTree && segments.some((s) => AMBIGUOUS_SUPPORT_SEGMENTS.has(s))) return true;
  const base = segments[segments.length - 1] ?? "";
  return (
    /^conftest\./.test(base) ||
    /^(setuptests|setup-tests?|test-?setup)\./.test(base) ||
    /\.setup\./.test(base) ||
    /(^|[-_.])mocks?(\.|[-_]|$)/.test(base) ||
    /^fixtures?\./.test(base) ||
    /\.fixtures?\./.test(base) ||
    /(^|[-_.])test[-_]?util(s)?(\.|[-_]|$)/.test(base) ||
    /(^|[-_.])test[-_]?helpers?(\.|[-_]|$)/.test(base) ||
    /^testsupport\./.test(base) ||
    /(^|[-_.])testing[-_]?library(\.|[-_]|$)/.test(base) ||
    /^global[-_]?setup\./.test(base) ||
    /^setup\./.test(base) ||
    (segments.length === 1 && /^(?:helpers?|testing)\./.test(base))
  );
}

/** Whether a test file belongs to a stack kind (fail-before grouping); `make` owns nothing specifically and only ever runs as fallback. */
export function stackOwnsTest(kind: string, rel: string, patterns?: readonly string[]): boolean {
  if (patterns && patterns.length > 0) return adapterMatchesAny(patterns, rel);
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
    if (!s.commands.test || !stackOwnsTest(s.kind, rel, s.tests)) continue;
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

/** Decode a cached per-file proof value: strong, or weak with its kind (old `:weak` values read as missing-surface). */
function decodeProofKey(stored: string | undefined, key: string): { weak: boolean; kind?: WeakProofKind } | undefined {
  if (stored === key) return { weak: false };
  if (stored === `${key}:weak` || stored === `${key}:weak:missing-surface`) return { weak: true, kind: "missing-surface" };
  if (stored === `${key}:weak:preservation`) return { weak: true, kind: "preservation" };
  return undefined;
}

function encodeProofKey(key: string, outcome: { weak?: boolean; kind?: WeakProofKind }): string {
  return outcome.weak ? `${key}:weak:${outcome.kind ?? "missing-surface"}` : key;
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
  // The contract this run judges (absent for an ad-hoc check): the verdict
  // is persisted only if the same contract record is still active at the
  // same freeze generation when the gate ends.
  const activeAtStart = readActive(cwd);
  const generationAtStart = activeAtStart ? (readChange(cwd, name)?.specGeneration ?? 0) : undefined;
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
  // One "tree moved" line per shown path: the loop and the end-of-gate
  // binding check can both observe the same drift.
  const movedDuringGate = new Set<string>();
  const treeMoved = (shown: string, detail: string): void => {
    if (movedDuringGate.has(shown)) return;
    movedDuringGate.add(shown);
    failures.push(`tree moved during gate: ${shown} ${detail}`);
  };
  const hygiene: string[] = [];
  const failBefore: GateResult["failBefore"] = [];
  const changedShown: string[] = [];
  const formatChanged: string[] = [];
  const formatBad = new Set<string>();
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
  // No OS sandbox by design (execenv.ts): gate scripts are unattended
  // project text running as the user, in the private copies below,
  // with the allowlisted env and private caches. What keeps judged
  // code honest is copy semantics plus the tripwires further down
  // (real `.git`/state/installs verified untouched at the end) —
  // stated plainly in the README rather than promised as confinement.
  let totalReportedTests = 0;
  // The judged-bytes record for the end-of-gate re-hash (P1-9): hashing
  // the real tree before the copy and never rechecking let a save landing
  // mid-gate leave a PASS bound to bytes it never judged.
  const treeCheck: { root: string; rel: string; shown: string; hash: string }[] = [];
  // Case counting actually happened for every repository: a refused or
  // aborted-away repository leaves totalReportedTests partial, and the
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
      countingComplete = false;
      failures.push(`${label(repo.rel)}${problem} — restore the repository or fix the contract's repositories; the gate cannot run without it`);
      continue;
    }
    const listed = await listedFiles(repo.root);
    listedByRepo.set(repo.rel, { listed, bytes: await worktreeBytes(repo.root, listed, copyCap) });
  }

  // Explicit project adapters: one `contract.adapter.json` per repository
  // declares stacks/commands/tests/harness/instruments/report format.
  // When present the gate uses exactly those declarations; a malformed
  // adapter fails by name.
  const adaptersByRepo = new Map<string, Adapter | undefined>();
  const adapterHashesByRepo = new Map<string, string | undefined>();
  for (const repo of repos) {
    if (badRepos.has(repo.rel)) continue;
    const loaded = loadAdapter(repo.root);
    if (loaded.error) {
      failures.push(`${label(repo.rel)}contract adapter: ${loaded.error}`);
      adaptersByRepo.set(repo.rel, undefined);
      continue;
    }
    adaptersByRepo.set(repo.rel, loaded.adapter);
    adapterHashesByRepo.set(repo.rel, loaded.hash);
  }
  const isInstrumentAt = (repoRel: string, rel: string): boolean => {
    const adapter = adaptersByRepo.get(repoRel);
    return adapter ? adapterInstrument(adapter, rel) : isInstrument(rel);
  };
  const isHarnessAt = (repoRel: string, rel: string): boolean => {
    const adapter = adaptersByRepo.get(repoRel);
    return adapter ? adapterHarness(adapter, rel) : isHarnessLike(rel);
  };

  // Verdict reuse: an unchanged tree, contract, config, adapter and proof
  // approvals produce the identical verdict — re-running the gate (copies,
  // build, full suite, fail-before proofs) on a no-op ct_done or /c:check
  // just burns the slowest step for the same answer. The key covers every
  // input the verdict depends on; ephemeral checks and ad-hoc base runs
  // never reuse.
  let gateInputKey: string | undefined;
  if (!options.ephemeral && options.baseSha === undefined && options.repos === undefined && badRepos.size === 0 && !signal?.aborted) {
    try {
      const changeRecord = readChange(cwd, name);
      const treeHash = changeRecord ? await computeTreeHash(cwd, name) : undefined;
      if (treeHash) {
        const reportedKey = [...new Set((options.reportedTests ?? []).map((t) => t.trim()).filter(Boolean))].sort().join("\0");
        const keyParts = [
          "gate-input-v2",
          name,
          activeAtStart ? "active" : "inactive",
          `generation:${generationAtStart ?? ""}`,
          `state:${JSON.stringify({ baseSha: state.baseSha ?? null, baseShas: state.baseShas ?? {}, repos: state.repos ?? [] })}`,
          `tree:${treeHash}`,
          `reported:${reportedKey}`,
          `copy:${options.maxCopyBytes ?? MAX_COPY_BYTES}`,
          `config:${JSON.stringify({
            gateEnv: [...config.gateEnv].sort(),
            commands: config.commands,
            gateTimeoutSec: config.gateTimeoutSec,
            gateDeadlineSec: config.gateDeadlineSec,
            workspace: config.workspace ?? [],
          })}`,
        ];
        for (const repo of repos) {
          keyParts.push(`repo:${repo.rel}:${realPathOrSelf(repo.root)}:${await hashFileContent(path.join(repo.root, ADAPTER_FILE))}`);
        }
        // Workspace siblings are copied at their current contents (no
        // recorded base) and are not part of the changed-file tree hash:
        // their contents must be in the key or a sibling move would reuse
        // a verdict earned against different code.
        for (const rel of config.workspace ?? []) {
          if (repos.some((r) => r.rel === rel)) continue;
          keyParts.push(`sibling:${rel}:${realPathOrSelf(path.resolve(cwd, rel))}:${await hashFileContent(path.resolve(cwd, rel))}`);
        }
        const fileHashOrNone = async (file: string): Promise<string> => {
          try {
            return await hashFileContent(file);
          } catch {
            return "none";
          }
        };
        keyParts.push(`contract:${await fileHashOrNone(path.join(changeDir(cwd, name), "contract.md"))}`);
        keyParts.push(`instruments:${await fileHashOrNone(path.join(changeDir(cwd, name), "instruments.json"))}`);
        gateInputKey = crypto.createHash("sha256").update(keyParts.join("\n")).digest("hex").slice(0, 24);
      }
    } catch {
      /* a repo that cannot be hashed (missing sibling, unreadable state):
         no reuse — the gate itself names the problem below */
      gateInputKey = undefined;
    }
  }
  if (!signal?.aborted && gateInputKey && previous?.inputKey === gateInputKey) {
    progress?.("gate: tree, contract and config unchanged — reusing the last verdict…");
    return { ...previous, reused: true };
  }

  // Tripwire baseline, taken before any judged script runs (format
  // first): the real .git config/hooks are re-proved untouched at the
  // end (see snapshotCriticalFiles).
  const criticalSnap = signal?.aborted ? undefined : await snapshotCriticalFiles(repos);

  // Format first, so copies judge (and ship) formatted bytes — but in
  // each repo's gate mirror, never the real tree: the format script is
  // unattended builder-edited project text, and the real tree holds the
  // human's uncommitted work. Formatted bytes are applied back and
  // named. Scrubbed-env and private caches like every other gate
  // command; format-created files are judged and named below. An
  // ephemeral check formats nothing: it
  // must not mutate the tree it only came to measure.
  // Base-path existence, asked per path on demand (path-scoped ls-tree, no
  // whole-tree listing): a reported path missing now but present at the base
  // is a deletion/rename (visible in the commit list), not a typo; a path
  // never at the base is a named failure.
  const baseExistsCache = new Map<string, boolean>();
  const hasAtBase = async (repo: { rel: string; root: string }, rel: string): Promise<boolean> => {
    const sha = validSha(baseFor(repo.rel));
    if (!sha) return false;
    const cacheKey = `${repo.rel}\0${rel}`;
    const hit = baseExistsCache.get(cacheKey);
    if (hit !== undefined) return hit;
    const found = (await pathsAt(repo.root, sha, [rel])).has(rel);
    baseExistsCache.set(cacheKey, found);
    return found;
  };
  // Builder-reported tests resolved once against the contract's repos:
  // every reported path must map to a declared repository, exist in the
  // judged tree (or be a deletion of a base file), and be in its listed
  // set. A missing or undeclared path is a failure by name, never silently
  // dropped from the proof.
  const reportedByRepo = new Map<string, string[]>();
  const reportedSeen = new Set<string>();
  for (const raw of options.reportedTests ?? []) {
    const shown = raw.trim();
    if (!shown) continue;
    let t = shown;
    if (path.isAbsolute(t)) t = path.relative(cwd, t).split(path.sep).join("/");
    t = path.posix.normalize(t);
    let hit: { repo: { rel: string; root: string }; rel: string } | undefined;
    for (const repo of repos) {
      if (repo.rel === ".") {
        if (t !== "." && t !== ".." && !t.startsWith("../")) hit = { repo, rel: t };
      } else if (t.startsWith(`${repo.rel}/`)) {
        hit = { repo, rel: t.slice(repo.rel.length + 1) };
      }
      if (hit) break;
    }
    if (!hit) {
      failures.push(`${shown}: reported test is not in this contract's repositories — report tests in the project or in a sibling declared in ct_spec's repos`);
      continue;
    }
    const rel = path.posix.normalize(hit.rel);
    if (!rel || rel === "." || rel === ".." || rel.startsWith("../")) {
      failures.push(`${shown}: reported test is not a file path inside the contract's repositories`);
      continue;
    }
    if (badRepos.has(hit.repo.rel)) continue;
    const shownPath = shownRepoPath(hit.repo.rel, rel);
    if (!fs.existsSync(path.join(hit.repo.root, rel))) {
      // A reported file deleted against the base (a rename or removal) is
      // visible as a deletion in the commit list; only a path that never
      // existed at the base is a report typo and fails by name.
      if (await hasAtBase(hit.repo, rel)) continue;
      failures.push(`${shownPath}: reported test does not exist in the tree — report a test file that exists`);
      continue;
    }
    const listed = listedByRepo.get(hit.repo.rel)?.listed ?? [];
    const inListed = listed.includes(rel) || listed.some((f) => rel.startsWith(`${f}/`));
    if (!inListed) {
      failures.push(`${shownPath}: reported test is not in the gate copy (gitignored or otherwise unlisted), so the suite never executes it — coverage and fail-before proof must rest on tests the copy actually runs`);
      continue;
    }
    if (reportedSeen.has(shownPath)) continue;
    reportedSeen.add(shownPath);
    const arr = reportedByRepo.get(hit.repo.rel) ?? [];
    arr.push(rel);
    reportedByRepo.set(hit.repo.rel, arr);
  }
  // Sibling-mirror infrastructure, created up front so the format check
  // can run in a throwaway copy and the mirror loop further down reuses
  // the same parent layout.
  const gateParent = fs.mkdtempSync(path.join(os.tmpdir(), "contract-gate-"));
  // Per-run private build-tool caches for every judged command in this
  // gate: unattended repo code must never write the developer's real
  // ~/.m2/.gradle/.npm caches (a poisoned artifact there outlives the
  // copy and infects future real builds). ct_try/attended shells already
  // redirected caches; the gate was the missed surface. Deleted with
  // gateParent at the end of the run.
  // Reusable main-gate tool caches, keyed by repository + adapter +
  // lockfile bytes: repeated gates of the same dependency state reuse
  // installations, while a changed lockfile or adapter starts a fresh cache.
  // The base proof keeps its own per-run copy so fixed and base targets
  // never share artefacts.
  const cacheKeyParts: string[] = [`env:${[...config.gateEnv].sort().join(",")}`, `commands:${JSON.stringify(config.commands)}`];
  for (const repo of repos) {
    if (badRepos.has(repo.rel)) continue;
    cacheKeyParts.push(realPathOrSelf(repo.root), `adapter:${adapterHashesByRepo.get(repo.rel) ?? "legacy"}`);
    for (const rel of (listedByRepo.get(repo.rel)?.listed ?? []).filter(isLockfile).sort()) {
      cacheKeyParts.push(`${rel}\0${await hashFileContent(path.join(repo.root, rel))}`);
    }
  }
  const gateCacheRoot = path.join(
    os.tmpdir(),
    "contract-gate-cache",
    crypto.createHash("sha256").update(cacheKeyParts.join("\n")).digest("hex").slice(0, 16),
  );
  for (const dir of Object.values(cacheEnvFor(gateCacheRoot))) {
    if (path.isAbsolute(dir)) fs.mkdirSync(dir, { recursive: true });
  }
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
    // subpackage's suite), here against the pre-format tree. Format is
    // CHECK-ONLY: formatters run in a throwaway copy and any file they
    // would change fails the gate by name. Nothing is ever written back
    // to the real tree by the gate (the previous apply-back wrote
    // formatter-created paths — `.pi/extensions/*` included — into the
    // real tree through the host; a check has no deputy surface). The
    // builder runs the formatter attended, then re-gates.
    const preChanged = await changedFiles(repo.root, validSha(baseFor(repo.rel)));
    // Overrides describe the project repository (config lives there);
    // siblings always auto-detect from their own manifests.
    const stacks = detectStacks(
      repo.root,
      repo.rel === "." ? config.commands : {},
      [...preChanged, ...(reportedByRepo.get(repo.rel) ?? [])],
      adaptersByRepo.get(repo.rel),
    );
    const formatStacks = stacks.filter((s) => s.commands.format);
    if (formatStacks.length > 0) {
      // Format check in a throwaway copy (never the judged mirror, never
      // the real tree): the format script is builder-edited project text
      // executing unattended, and the real tree holds the human's
      // uncommitted work. The copy is deleted after the diff is named.
      const mirrorRoot = fs.mkdtempSync(path.join(gateParent, "format-"));
      let formatCopyOk = !signal?.aborted;
      if (formatCopyOk) {
        try {
          await copyWorktree(repo.root, mirrorRoot, listedByRepo.get(repo.rel)?.listed ?? [], 0, { signal, remap: gateRemap });
          await initSnapshotRepo(mirrorRoot, signal);
        } catch {
          formatCopyOk = false;
        }
      }
      const uniqueFormats = [...new Map(formatStacks.map((s) => [s.commands.format!, s])).values()];
      let formatAborted = false;
      if (!formatCopyOk) {
        if (!signal?.aborted) {
          formatBad.add(repo.rel);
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
          // A formatter is builder-authored text running in the mirror
          // copy with a scrubbed env and a private per-run cache dir.
          // There is no OS sandbox: real-tree protection is the copy
          // itself (bytes apply back below through contained paths)
          // plus the .git/state tripwires — not kernel confinement.
          const fmtTmp = fs.mkdtempSync(path.join(os.tmpdir(), "contract-fmt-"));
          let r: Awaited<ReturnType<typeof runShell>>;
          try {
            r = await runBudgeted(
              `${cacheRedirectPrefix(fmtTmp)}${cmd}`,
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
          if (!ok && !r.aborted) {
            formatBad.add(repo.rel);
            failures.push(`${label(repo.rel)}format${stacks.length > 1 ? ` [${stack.label}]` : ""} (${cmd}) failed:\n${detail}`);
          }
        }
        // Check-only verdict: everything the formatter changed in the
        // throwaway copy, named; nothing written back, ever.
        if (!formatAborted && !signal?.aborted) {
          const mirrorHead = await headSha(mirrorRoot);
          const touchedByFormatter = mirrorHead ? await changedFiles(mirrorRoot, mirrorHead).catch(() => [] as string[]) : [];
          for (const rel of touchedByFormatter) formatChanged.push(shownRepoPath(repo.rel, rel));
          if (touchedByFormatter.length > 0) {
            formatBad.add(repo.rel);
            failures.push(
              `${label(repo.rel)}format check: the formatter would change ${touchedByFormatter.length} file(s) (${touchedByFormatter
                .slice(0, 20)
                .join(", ")}${touchedByFormatter.length > 20 ? ` and ${touchedByFormatter.length - 20} more` : ""}) — the gate is check-only for format; run the formatter in the builder session, then re-gate`,
            );
          }
        }
      }
      fs.rmSync(mirrorRoot, { recursive: true, force: true });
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
        const shown = shownRepoPath(repo.rel, rel);
        const hash = await hashFileContent(path.join(repo.root, rel));
        preCopyHashes.set(`${repo.root}\0${rel}`, hash);
        // The verdict's tree hash and its end-of-gate proof are derived
        // from this snapshot, never from a later re-listing: a file that
        // leaves the changed set (reverted or deleted mid-gate) still
        // moves the hash binding.
        treeParts.push(`${shown}\0${hash}`);
        treeCheck.push({ root: repo.root, rel, shown, hash });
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
    const detected = detectStacksEx(
      repo.root,
      repo.rel === "." ? config.commands : {},
      [...changed, ...(reportedByRepo.get(repo.rel) ?? [])],
      adaptersByRepo.get(repo.rel),
    );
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
        if (instrumentDiffers(rel, baseText, readTextFile(repo.root, rel), (r) => isInstrumentAt(repo.rel, r))) {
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
        treeMoved(shownRepoPath(repo.rel, rel), "was not in the judged-bytes snapshot taken before copying, so this verdict does not describe the current tree — rerun the gate");
        continue;
      }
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
      if (!isHarnessAt(repo.rel, rel) || isLockfile(rel) || isSnapshotLike(rel)) continue;
      try {
        if (fs.statSync(path.join(repo.root, rel)).size > MAX_FILE_BYTES) {
          failures.push(
            `${label(repo.rel)}${shownRepoPath(repo.rel, rel)} is over ${MAX_FILE_BYTES} bytes — too large for Contract to verify (hygiene and proof need its text); split it`,
          );
        }
      } catch {
        /* deleted: the ledger below judges it */
      }
    }
    // A format failure already makes the verdict red, and the builder will
    // run the formatter before gating again — building and testing an
    // unformatted tree only burns a copy, a build and the suite for a
    // failure that is already known and trivially fixed.
    if (formatBad.has(repo.rel)) {
      countingComplete = false;
      const detail = "format check failed — formatting is checked before build and tests";
      checks.push({ check: "build", repo: repo.rel, status: "skipped", detail });
      checks.push({ check: "tests", repo: repo.rel, status: "skipped", detail });
      checks.push({ check: "lint", repo: repo.rel, status: "skipped", detail });
      checks.push({ check: "fail-before", repo: repo.rel, status: "skipped", detail });
      continue;
    }

    // Weakening by counting is deleted (see header): per-language case
    // counters + assertion corpus + net ledger were reproduced bypassed in
    // ordinary TS/Python styles and cost ~900 lines of parity machinery.
    // The fail-before obligation below (every reported test file proves,
    // strong/weak/unproved) is the weakening defence that remains.

    const { listed, bytes: copyBytes } = listedByRepo.get(repo.rel) ?? { listed: [] as string[], bytes: 0 };
    if (copyBytes > copyCap) {
      failures.push(
        `${label(repo.rel)}copy refused: listed worktree is ${copyBytes} bytes (cap ${copyCap}); narrow workspace or .gitignore the bulk`,
      );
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
      const runInCopy = async (check: CheckOutcome["check"], stackLabel: string, command: string | undefined, stack?: DetectedStack) => {
        const stackBit = stacks.length > 1 ? { stack: stackLabel } : {};
        if (!command) {
          checks.push({ check, repo: repo.rel, ...stackBit, status: "not configured" });
          return { ok: true, aborted: false };
        }
        progress?.(`gate: ${check} in ${repo.rel === "." ? "the project" : repo.rel}${stacks.length > 1 ? ` (${stackLabel})` : ""}…`);
        const report = check === "tests" ? stack?.report : undefined;
        const reportFile = report ? adapterReportPath(copyRoot, report) : undefined;
        if (report && reportFile) {
          if (parentEscapesBoundary(copyRoot, reportFile)) {
            const detail = `the declared report path ${report.path} escapes the gate copy through a symlinked parent — remove the symlink so the runner writes its report inside the copy`;
            checks.push({ check, repo: repo.rel, ...stackBit, status: "failed", command, detail });
            failures.push(`${label(repo.rel)}${check}${stacks.length > 1 ? ` [${stackLabel}]` : ""} (${command}) failed:\n${detail}`);
            return { ok: false, aborted: false };
          }
          fs.mkdirSync(path.dirname(reportFile), { recursive: true });
          fs.rmSync(reportFile, { force: true });
        }
        const commandEnv = report && reportFile
          ? { ...env, CONTRACT_REPORT: reportFile, CONTRACT_REPORT_FORMAT: report.format, CONTRACT_REPORT_PATH: report.path }
          : env;
        const r = await runBudgeted(
          `${gateCachePrefix}${command}`,
          copyRoot,
          { timeoutSec, signal, env: commandEnv },
        );
        const ok = r.exitCode === 0;
        const reportFailures =
          check === "tests" && !ok && !r.aborted && report && reportFile
            ? readStructuredReport(reportFile, report.format, copyRoot)
            : undefined;
        const detail = [tail(r.output) + timedOutNote(r.timedOut), ...reportFailureLines(reportFailures)].join("\n");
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
        // Exit status is the evidence (previous executed-count grammars
        // were reproduced fakeable and are deleted): whether the reported
        // tests actually executed is proven — or not — by fail-before.
        return { ok, aborted: r.aborted ?? false };
      };
      // Every detected stack builds/tests/lints on its own account; a repo
      // with no detected stack at all keeps the single not-configured pass.
      const effectiveStacks = stacks.length > 0 ? stacks : [{ kind: "none", label: "", commands: {} as StackCommands }];
      for (const stack of effectiveStacks) {
        const built = await runInCopy("build", stack.label, stack.commands.build, stack);
        if (built.ok) {
          if (stack.commands.test) {
            await runInCopy("tests", stack.label, stack.commands.test, stack);
          }
          await runInCopy("lint", stack.label, stack.commands.lint, stack);
        } else {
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
      // Every reported path was resolved, existence-checked and
      // listed-checked above; a bad path already failed by name.
      const reportedHere = reportedByRepo.get(repo.rel) ?? [];
      // Base existence for the changed and reported paths only (path-scoped,
      // batched): a reported test file unchanged vs the base still owes
      // its preservation proof and must count as present at the base.
      const baseSet = baseSha ? await pathsAt(repo.root, baseSha, [...changed, ...reportedHere]) : new Set<string>();
      // Obligation (simplified): every reported test file owes fail-before
      // proof — no case counting, no corpus deltas. Verdicts below:
      // strong (fails on base by a new identity), weak (missing-surface,
      // or preservation for a pre-existing file with no new declared test
      // name), unproved (everything else); a file absent at base that
      // passes on base is unproved, never weak — that is
      // vacuous-by-construction. Coverage floor = reported files, not
      // parsed cases.
      const counted = [...new Set(reportedHere)].sort();
      totalReportedTests += counted.length;
      // Cheap textual guard replacing part of the deleted counters/
      // ledger: a `.only` leftover shadows every other case in its file
      // (none of them executed or proved). (Deleted test files are not
      // guarded: a deletion is visible in the commit list for human
      // review, and counting-based shrink detection was deleted with
      // the ledger — a renamed-and-stripped file's remaining cases still
      // owe strong proof.)
      for (const rel of counted) {
        const text = readTextFile(repo.root, rel);
        if (text !== undefined && /\b(?:test|it|describe|specify)\.only\b|\bxit\(|\bxtest\(|\bxdescribe\(/.test(text)) {
          failures.push(
            `${label(repo.rel)}reported test ${shownRepoPath(repo.rel, rel)} uses .only/.skip-focus — every other case in the file is shadowed and never executes or proves; remove it`,
          );
        }
      }
      // Byte-identical move exception: a reported file whose exact text
      // was deleted from another test path is a move, not new behaviour.
      const deletedBaseTexts = new Set<string>();
      if (baseSha) {
        for (const rel of changed) {
          if (!isTestPath(rel) || fs.existsSync(path.join(repo.root, rel)) || !baseSet.has(rel)) continue;
          const gone = await readAt(repo.root, baseSha, rel);
          if (gone !== null) deletedBaseTexts.add(gone);
        }
      }
      const toProve: string[] = [];
      for (const rel of counted) {
        if (!baseSet.has(rel)) {
          const text = readTextFile(repo.root, rel);
          if (text !== undefined && deletedBaseTexts.has(text)) continue; // a move, not new behaviour
        }
        toProve.push(rel);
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
      // Harness = name-pattern support files only (importer classification
      // deleted: its exact-string import linking missed Go/Rust/TS-alias/
      // Python-relative imports wholesale). A stub helper outside the name
      // patterns escapes overlay — accepted residual of the simplification;
      // helpers under test/support-shaped paths are covered.
      const harnessSet = new Set(changed.filter((rel) => isHarnessAt(repo.rel, rel)));
      const harnessRels = changed.filter((rel) => harnessSet.has(rel) && !toProve.includes(rel)).sort();
      // Missing-surface credit excludes harness files: today's harness is
      // overlaid on the base below, so a base run dying on a missing
      // *remaining* file dies on real provided surface — crediting the
      // harness file itself let a stubbing helper prove by load death.
      const addedFilesAll = changed.filter((rel) => !baseSet.has(rel) && !toProve.includes(rel) && !harnessSet.has(rel));
      // A red build check (the current tree does not build) or a red tests
      // check (the suite fails): a proof on the base cannot change the red
      // verdict, and the builder will edit tests/code before gating again —
      // proving now costs a base extract, a build and a suite run per
      // uncached reported file whose proof is thrown away. Proofs run on
      // the next green gate (their cache is keyed by
      // test/harness/adapter/base/commands, so nothing is wasted).
      const buildRed = checks.some((c) => c.repo === repo.rel && c.check === "build" && c.status === "failed");
      const testsRed = checks.some((c) => c.repo === repo.rel && c.check === "tests" && c.status === "failed");
      // Proof-key inputs beyond this repo: workspace-sibling mirrors are
      // copied at their *current* contents (no recorded base), and
      // gateEnv changes what the base suite sees — all belong
      // in the key, or a cached proof rides a sibling that has moved.
      // A sibling's digest is its HEAD plus the content of whatever
      // `git status` reports dirty (clean tracked content is HEAD's).
      const proofExtraParts: string[] = [`env:${[...config.gateEnv].sort().join(",")}`];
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
      } else if (buildRed || testsRed) {
        checks.push({
          check: "fail-before",
          repo: repo.rel,
          status: "skipped",
          detail: buildRed
            ? "the build failed — fail-before proof runs on the next gate once it passes"
            : "the tests failed — fail-before proof runs on the next gate once they pass",
        });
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
        const configRels = [...new Set([...harnessRels, ...changed.filter((rel) => isInstrumentAt(repo.rel, rel))])].sort();
        const adapter = adaptersByRepo.get(repo.rel);
        const structuredReport = adapter ? stack.report : undefined;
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
          // gateEnv the base runs execute under; v9 keys are earned under
          // the reported-files obligation with name-pattern harness only
          // (importer classification deleted) and are never reused from v8.
          hash.update("fail-before-per-file-v10\n");
          hash.update(adapterHashesByRepo.get(repo.rel) ?? "");
          hash.update(structuredReport ? `report:${structuredReport.format}:${structuredReport.path}` : "report:legacy");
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
        const results = new Map<string, { proved: boolean; detail?: string; weak?: boolean; kind?: WeakProofKind }>();
        const uncached: string[] = [];
        for (const rel of groupFiles) {
          const key = await proofKeyFor(rel);
          const cached = decodeProofKey(previous?.failBeforeProofKeys?.[keyOf(rel)], key);
          if (cached) {
            results.set(rel, {
              proved: true,
              detail: "cached proof: this exact test failed on the base before",
              ...(cached.weak ? { weak: true, ...(cached.kind ? { kind: cached.kind } : {}) } : {}),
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
                // A symlinked parent in the extracted base must never
                // let this host copy/delete escape the disposable
                // copies; skipped harness just leaves proofs unrun.
                if (parentEscapesBoundary(baseParent, target)) continue;
                if (!fs.existsSync(path.join(repo.root, rel))) {
                  fs.rmSync(target, { force: true });
                  continue;
                }
                // Always by bytes: a text round-trip corrupts binary
                // fixtures (U+FFFD replacements) into false proofs, and
                // text harness copies identically by bytes anyway.
                fs.mkdirSync(path.dirname(target), { recursive: true });
                // Unlink first: a destination symlink in the extracted
                // base must never be followed outside the copies.
                fs.rmSync(target, { force: true });
                fs.copyFileSync(path.join(repo.root, rel), target);
              }
              mirrorInstalls(repo.root, baseRoot, baseRemap);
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
                  `${baseCachePrefix}${buildCommand}`,
                  baseRoot,
                  { timeoutSec, signal, env: baseEnv },
                );
                return { ok: r.exitCode === 0 && !r.timedOut && !r.aborted, output: r.output };
              };
              const runSuite = (envForSuite: NodeJS.ProcessEnv = baseEnv) =>
                runBudgeted(
                  `${baseCachePrefix}${testCommand}`,
                  baseRoot,
                  { timeoutSec, signal, env: envForSuite },
                );
              const built = await runBuild();
              if (!built.ok) {
                // The base build runs with today's harness overlaid: when it
                // dies on surface this change provides, that is the same
                // weak missing-surface proof as the rebuild-after-overlay
                // path — never a broken base. Otherwise no proof on an
                // unbuildable base; the builder cannot change the frozen
                // base, so name the human recovery in the failure itself —
                // without blaming the base commit for a build only today's
                // harness fails.
                const surface = missingSurface(built.output, addedFiles, changed, providedNames);
                for (const rel of uncached) {
                  const shown = shownRepoPath(repo.rel, rel);
                  results.set(
                    rel,
                    surface
                      ? {
                          proved: true,
                          weak: true,
                          kind: "missing-surface",
                          detail: `${shown}: proved by missing surface — the base build with today's harness dies on ${surface.file ? shownRepoPath(repo.rel, surface.file) : `\`${surface.name}\``}, which this change provides`,
                        }
                      : {
                          proved: false,
                          detail: `${shown}: the base tree does not build with today's harness overlaid (${buildCommand}), so no fail-before run on it can prove anything: ${tail(built.output, 400)} — if the base commit itself does not build, /c:abandon this contract, land the base fix, then re-plan and re-freeze over a tree that builds; if only today's harness fails the base, use surface that existed before the change`,
                        },
                  );
                }
              } else if (adapter && !structuredReport) {
                for (const rel of uncached) {
                  const shown = shownRepoPath(repo.rel, rel);
                  results.set(rel, {
                    proved: false,
                    detail: `${shown}: stack "${stackLabel}" has no structured report in contract.adapter.json — declare report.format and report.path; fail-before compares structured reports, not stdout`,
                  });
                }
              } else {
                const reportPath = structuredReport ? adapterReportPath(baseRoot, structuredReport) : undefined;
                const reportEscapes = Boolean(reportPath && parentEscapesBoundary(baseRoot, reportPath));
                const suiteEnv = structuredReport && reportPath && !reportEscapes
                  ? { ...baseEnv, CONTRACT_REPORT: reportPath, CONTRACT_REPORT_FORMAT: structuredReport.format, CONTRACT_REPORT_PATH: structuredReport.path }
                  : baseEnv;
                if (reportPath && !reportEscapes) {
                  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
                  fs.rmSync(reportPath, { force: true });
                }
                const baseline: ShellResult = reportEscapes
                  ? { exitCode: 1, output: "", timedOut: false, aborted: false }
                  : await runSuite(suiteEnv);
                const baseReport = structuredReport && reportPath && !reportEscapes
                  ? readStructuredReport(reportPath, structuredReport.format, baseRoot)
                  : undefined;
                // A base tree with no tests at all may leave the report
                // unwritten while the runner exits 0; an empty baseline
                // is then valid, not a broken report.
                // Only a group whose reported files are all absent at the
                // base may treat an unwritten report as an empty baseline
                // (a base tree with no tests); an existing file with a
                // missing report is unproved, never an empty baseline
                // that would make an old test look new.
                const baselineReport =
                  baseReport ??
                  (structuredReport && baseline.exitCode === 0 && !groupFiles.some((rel) => baseSet.has(rel)) ? { tests: [] } : undefined);
                if (structuredReport && !baselineReport) {
                  for (const rel of uncached) {
                    const shown = shownRepoPath(repo.rel, rel);
                    results.set(rel, {
                      proved: false,
                      detail: reportEscapes
                        ? `${shown}: the declared report path ${structuredReport.path} escapes the disposable base copy through a symlinked parent — remove the symlink so the runner writes its report inside the copy`
                        : `${shown}: the baseline run produced no structured ${structuredReport.format} report at ${structuredReport.path} — fail-before compares failed identities from reports, not stdout`,
                    });
                  }
                } else {
                const setParams = new Set<string>();
                for (const rel of groupFiles) {
                  const t = readTextFile(repo.root, rel);
                  if (t) for (const l of declaredSetParams(t)) setParams.add(l);
                }
                const baselineFailures = failingTests(baseline.output, setParams);
                const baselineReportFailed = structuredReport
                  ? (baselineReport?.tests.filter((t) => t.status === "failed" && !isSuiteLoadIdentity(t)).length ?? 0)
                  : 0;
                const baselineDead =
                  baselineFailures.length === 0 &&
                  baselineReportFailed === 0 &&
                  (compileFailure(baseline.output) || loadFailureFile(baseline.output, addedFiles, changed) !== undefined);
                const outcomeFor = (
                  verdict: ReturnType<typeof failBeforeVerdict>,
                  shown: string,
                ): { proved: boolean; detail?: string; weak?: boolean; kind?: WeakProofKind } => {
                  if (verdict.proved) {
                    if (verdict.reason === "missing-surface") {
                      return {
                        proved: true,
                        weak: true,
                        kind: "missing-surface",
                        detail: `${shown}: proved by missing surface — the base run dies on ${verdict.loadFile ? shownRepoPath(repo.rel, verdict.loadFile) : `\`${verdict.surfaceName}\``}, which this change provides`,
                      };
                    }
                    return { proved: true };
                  }
                  if (verdict.weakPreservation) {
                    return {
                      proved: true,
                      weak: true,
                      kind: "preservation",
                      detail: `${shown}: ${verdict.detail ?? "preservation — this file existed at the base and adds no tests, so it proves preservation, not new behaviour"}; weak evidence, named at commit`,
                    };
                  }
                  const detail =
                    verdict.detail ??
                    (verdict.reason === "load" && verdict.loadFile
                      ? `the fail-before run could not load the new tests: they need ${shownRepoPath(repo.rel, verdict.loadFile)}, which this change does not provide (and the baseline is itself dead, so nothing can be attributed) — a load failure proves nothing about the behaviour. Test through an entry point that existed before the change.`
                      : verdict.reason === "compile"
                        ? "the fail-before run died compiling or loading the tests on the base code, before any assertion ran, on surface this change does not provide — a compile failure proves nothing about the behaviour. Test through an entry point that existed before the change."
                        : verdict.reason === "passes-on-base"
                          ? "the new test passes on the code as it was before this change; it proves nothing about it"
                          : "no test from this file fails on the base code beyond the tests already failing there — the failure cannot be attributed to this test");
                  return { proved: false, detail: `${shown}: ${detail}` };
                };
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
                  let outcome: { proved: boolean; detail?: string; weak?: boolean; kind?: WeakProofKind };
                  try {
                    if (parentEscapesBoundary(baseParent, target)) {
                      // A parent symlink planted in the base copy (by an
                      // earlier proof's suite or shipped in the base
                      // tree) must never let the host overlay write
                      // through it outside the disposable copies.
                      outcome = {
                        proved: false,
                        detail: `${shown}: the overlay path escapes the disposable base copy through a symlink, so no proof was run`,
                      };
                    } else {
                    fs.mkdirSync(path.dirname(target), { recursive: true });
                    // Mixed source/test files (colocated Rust tests): overlay
                    // only today's test regions onto the base implementation.
                    const baseText0 = /\.rs$/i.test(rel) ? await readAt(repo.root, baseSha, rel) : null;
                    const overlayText = baseText0 !== null && hasRustInlineTests(content) ? transplantRustTests(baseText0, content) : content;
                    // Unlink first: never write through a destination
                    // symlink preserved from the extracted base.
                    fs.rmSync(target, { force: true });
                    fs.writeFileSync(target, overlayText);
                    // Rebuild so build→test pipelines judge the overlaid test.
                    const rebuilt = await runBuild();
                    if (!rebuilt.ok) {
                      // A base build that fails on surface this change
                      // adds is missing-surface sensitivity in both
                      // evidence shapes, never only in the legacy one.
                      const surface = missingSurface(rebuilt.output, addedFiles, changed, providedNames);
                      outcome = surface && !baselineDead
                        ? {
                            proved: true,
                            weak: true,
                            kind: "missing-surface",
                            detail: `${shown}: proved by missing surface — the base build dies on ${surface.file ? shownRepoPath(repo.rel, surface.file) : `\`${surface.name}\``}, which this change provides`,
                          }
                        : {
                            proved: false,
                            detail: `${shown}: the base build failed with this test overlaid (${buildCommand}): ${tail(rebuilt.output, 400)}`,
                          };
                    } else if (structuredReport) {
                      if (!reportPath) {
                        outcome = { proved: false, detail: `${shown}: no structured report path is declared for stack "${stackLabel}"` };
                      } else {
                        fs.mkdirSync(path.dirname(reportPath), { recursive: true });
                        fs.rmSync(reportPath, { force: true });
                        const r = await runSuite(suiteEnv);
                        const overlayReport = readStructuredReport(reportPath, structuredReport.format, baseRoot);
                        if (!overlayReport || !baselineReport) {
                          outcome = {
                            proved: false,
                            detail: `${shown}: the fail-before run produced no readable structured ${structuredReport.format} report at ${structuredReport.path} — failed identities are compared from reports, not stdout`,
                          };
                        } else {
                          // The one proof rule, with report identities as
                          // its evidence: compile/load deaths and
                          // missing surface count here exactly as they do
                          // on stdout.
                          const verdict = failBeforeVerdict({
                            run: r,
                            baseline,
                            rel,
                            declaredNames: new Set<string>(),
                            addedFiles,
                            changedFiles: changed,
                            providedNames,
                            setParams,
                            overlay: overlayReport,
                            base: baselineReport,
                            baseFileExists: baseSet.has(rel),
                          });
                          outcome = outcomeFor(verdict, shown);
                        }
                      }
                    } else {
                      const baseContent = await readAt(repo.root, baseSha, rel);
                      const todayNames = declaredTestNames(content);
                      const baseNames = baseContent ? declaredTestNames(baseContent) : new Set<string>();
                      const r = await runSuite();
                      // The proof rule lives in failBeforeVerdict: an
                      // attributable failing identity beyond the baseline's,
                      // never a bare non-zero exit.
                      const verdict = failBeforeVerdict({
                        run: r,
                        baseline,
                        rel,
                        declaredNames: todayNames,
                        baseDeclaredNames: baseNames,
                        onlyRemovals: baseContent !== null && onlyRemovals(baseContent, content),
                        baselineFailures,
                        addedFiles,
                        changedFiles: changed,
                        providedNames,
                        setParams,
                        baseFileExists: baseSet.has(rel),
                      });
                      outcome = outcomeFor(verdict, shown);
                    }
                    } // else: overlay and suite ran contained in the base copy
                  } finally {
                    restorePathState(baseParent, target, saved);
                  }
                  results.set(rel, outcome);
                  if (outcome.proved) proofKeys[keyOf(rel)] = encodeProofKey(await proofKeyFor(rel), outcome);
                }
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
            ...(res.weak ? { weak: true, ...(res.kind ? { kind: res.kind } : {}) } : {}),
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
  // Coverage floor (simplified): at least one reported test file must
  // stand in the judged copies. (Per-behaviour counting was deleted with
  // the case counters; whether reported files executed is fail-before's
  // question — a suite that never runs them produces no failing
  // identity ⇒ unproved — not a parsed-count question.)
  if (behaviours > 0 && countingComplete && !signal?.aborted && totalReportedTests === 0) {
    failures.push(
      `coverage: contract has ${behaviours} Done-when behaviour(s) but no reported test files in the judged copies — report your test files via ct_done (one per behaviour)`,
    );
  }

  for (const f of failBefore) if (!f.proved && !signal?.aborted) failures.push(`fail-before: ${f.detail ?? f.test}`);

  // An empty changed set proves nothing however green the legacy suite is.
  if (behaviours > 0 && changedShown.length === 0 && !signal?.aborted) {
    failures.push(
      "no changes against the contract base: nothing was built, so no Done-when behaviour is proved (a PASS here would rest entirely on pre-existing tests encoding the old behaviour)",
    );
  }
  // The verdict binds the bytes it judged: re-hash the real tree now
  // and fail as "tree moved during gate" on any drift since the
  // pre-copy hash (a save landing mid-gate otherwise leaves a PASS
  // describing a tree the copy never held).
  if (!signal?.aborted) {
    for (const tracked of treeCheck) {
      if ((await hashFileContent(path.join(tracked.root, tracked.rel))) !== tracked.hash) {
        treeMoved(tracked.shown, "changed after Contract hashed it, so this verdict does not describe the current tree — rerun the gate");
      }
    }
    // Two-way binding: the current changed set must equal the snapshot
    // key-for-key. A file reverted to its base bytes or deleted mid-gate
    // leaves the changed set without changing the remaining files; a
    // one-way check let the verdict (and commit) agree on a tree the
    // copy never contained.
    for (const repo of repos) {
      if (badRepos.has(repo.rel)) continue;
      if ((listedByRepo.get(repo.rel)?.bytes ?? 0) > copyCap) continue;
      const current = new Set(await changedFiles(repo.root, validSha(baseFor(repo.rel))));
      const prefix = `${repo.root}\0`;
      for (const key of preCopyHashes.keys()) {
        if (!key.startsWith(prefix)) continue;
        const rel = key.slice(prefix.length);
        if (!current.has(rel)) {
          treeMoved(shownRepoPath(repo.rel, rel), "was in the judged-bytes snapshot but is no longer a change against the base (reverted or deleted) — rerun the gate");
        }
      }
      for (const rel of current) {
        if (!preCopyHashes.has(`${repo.root}\0${rel}`)) {
          treeMoved(shownRepoPath(repo.rel, rel), "was not in the judged-bytes snapshot taken before copying, so this verdict does not describe the current tree — rerun the gate");
        }
      }
    }
  }

  if (!signal?.aborted && criticalSnap) {
    for (const drifted of await criticalDrift(criticalSnap)) {
      failures.push(`judged code changed ${drifted} in the real tree during the gate — gate scripts must never write the real .git config or hooks; inspect it and rerun the gate`);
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
    failBefore,
    failBeforeProofKeys: proofKeys,
    treeHash: hashTreeParts(treeParts),
    ...(gateInputKey ? { inputKey: gateInputKey } : {}),
    ...(formatChanged.length > 0 ? { formatChanged } : {}),
    ...(instrumentChanged.length > 0 ? { instrumentChanged } : {}),
  };
  // An aborted run is no verdict: it writes nothing a later reader could
  // mistake for one (the caller still gets the result for its message).
  if (!options.ephemeral && !signal?.aborted) {
    writeGate(cwd, name, result, () => {
      const now = readActive(cwd);
      if (activeAtStart === undefined) return now === undefined;
      return now !== undefined && now.name === name && (readChange(cwd, name)?.specGeneration ?? 0) === generationAtStart;
    });
  }
  return result;
}
