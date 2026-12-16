/**
 * Structured test reports: the adapter's test command writes a machine
 * readable report (JUnit XML, generic Contract JSON, or Vitest/Jest JSON)
 * and the gate compares failed test identities from those reports. No
 * stdout grammar, no source-text test names: a runner without a report
 * proves nothing at fail-before.
 */
import fs from "node:fs";
import path from "node:path";
import type { AdapterReportFormat } from "./adapter.ts";
import type { ShellResult } from "./git.ts";

export interface ReportTest {
  /** Repo-relative file when the report attributes one. */
  file?: string;
  /** Test name as the runner reports it (full title/classname.method). */
  name: string;
  /** JUnit classname when present (pytest/xunit/Java often attribute by class). */
  className?: string;
  status: "passed" | "failed" | "skipped";
}

export interface StructuredReport {
  tests: ReportTest[];
}

/** Deepest-existing-prefix canonical path: symlinked roots (macOS /var vs /private/var) compare equal. */
function canonicalPath(p: string): string {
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

function normalizeFile(value: string, root?: string): string | undefined {
  let file = value.trim().replace(/\\/g, "/");
  if (!file) return undefined;
  if (path.isAbsolute(file)) {
    if (!root) return undefined;
    const rel = path.relative(canonicalPath(root), canonicalPath(file)).split(path.sep).join("/");
    if (!rel || rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) return undefined;
    file = rel;
  }
  file = path.posix.normalize(file).replace(/^\.\//, "");
  if (file === "." || file.startsWith("../")) return undefined;
  return file;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function parseAttrs(raw: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of raw.matchAll(/([\w.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    out.set(m[1], decodeEntities(m[2] ?? m[3] ?? ""));
  }
  return out;
}

export function parseJUnitReport(xml: string, root?: string): StructuredReport | undefined {
  const trimmed = xml.trim();
  const rootMatch = /<\s*(testsuites?)(?=[\s/>])[^>]*>/i.exec(trimmed);
  if (!rootMatch) return undefined;
  const rootTag = rootMatch[1].toLowerCase();
  const rootOpen = rootMatch[0];
  if (/\/\s*>$/.test(rootOpen)) {
    const declared = parseAttrs(rootOpen).get("tests");
    if (declared !== undefined && /^\d+$/.test(declared.trim()) && Number(declared.trim()) !== 0) return undefined;
    return { tests: [] };
  }
  // A partial report (runner killed mid-write, truncated file) can end in
  // the middle of the suite: accepting its testcases would drop the tests
  // not written yet, and a dropped base test is a false new failure.
  // Require the root element to close at the end of the document.
  if (!new RegExp(`<\\s*/\\s*${rootTag}\\s*>$`, "i").test(trimmed)) return undefined;
  const tests: ReportTest[] = [];
  let current: ReportTest | undefined;
  const tagRe = /<\s*(\/?)([A-Za-z_][\w.-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(xml)) !== null) {
    const closing = m[1] === "/";
    const tag = m[2].toLowerCase();
    const selfClosing = m[4] === "/" || /\/\s*$/.test(m[3]);
    if (tag === "testcase") {
      if (closing) {
        if (current) tests.push(current);
        current = undefined;
      } else {
        const attrs = parseAttrs(m[3]);
        let className = attrs.get("classname") || undefined;
        let file = attrs.get("file") ? normalizeFile(attrs.get("file") as string, root) : undefined;
        if (!file && className && path.isAbsolute(className.trim())) {
          file = normalizeFile(className.trim(), root);
          if (file) className = undefined;
        }
        current = {
          name: attrs.get("name") ?? "",
          ...(file ? { file } : {}),
          ...(className ? { className } : {}),
          status: "passed",
        };
        if (selfClosing) {
          tests.push(current);
          current = undefined;
        }
      }
    } else if ((tag === "failure" || tag === "error") && current && !closing) {
      current.status = "failed";
    } else if (tag === "skipped" && current && !closing) {
      current.status = "skipped";
    }
  }
  // `tests` on the root element is the runner's own count: when present it
  // must match the testcases parsed, so a report that closed early (or
  // omitted testcases) is refused rather than read as a smaller suite.
  const declared = parseAttrs(rootOpen).get("tests");
  if (declared !== undefined && /^\d+$/.test(declared.trim()) && Number(declared.trim()) !== tests.length) return undefined;
  return { tests: tests.filter((t) => t.name.trim().length > 0) };
}

function statusOf(raw: unknown): ReportTest["status"] | undefined {
  const s = String(raw ?? "").toLowerCase();
  if (s === "passed" || s === "pass" || s === "ok") return "passed";
  if (s === "failed" || s === "fail" || s === "error") return "failed";
  if (s === "skipped" || s === "skip" || s === "pending" || s === "todo" || s === "disabled") return "skipped";
  return undefined;
}

function parseGenericReport(raw: unknown, root?: string): StructuredReport | undefined {
  if (!Array.isArray(raw)) return undefined;
  const tests: ReportTest[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
    const o = entry as Record<string, unknown>;
    const name = typeof o.name === "string" ? o.name.trim() : "";
    const status = statusOf(o.status);
    if (!name || !status) return undefined;
    const file = typeof o.file === "string" ? normalizeFile(o.file, root) : undefined;
    const className = typeof o.className === "string" && o.className.trim() ? o.className.trim() : undefined;
    tests.push({ name, status, ...(file ? { file } : {}), ...(className ? { className } : {}) });
  }
  return { tests };
}

function parseRunnerJsonReport(raw: unknown, root?: string): StructuredReport | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const results = (raw as { testResults?: unknown }).testResults;
  if (!Array.isArray(results)) return undefined;
  const tests: ReportTest[] = [];
  for (const result of results) {
    if (!result || typeof result !== "object" || Array.isArray(result)) return undefined;
    const r = result as Record<string, unknown>;
    if (typeof r.name !== "string" || !r.name.trim()) return undefined;
    const file = normalizeFile(r.name, root);
    if (!file) return undefined;
    const assertions = r.assertionResults;
    if (!Array.isArray(assertions)) return undefined;
    for (const assertion of assertions) {
      if (!assertion || typeof assertion !== "object" || Array.isArray(assertion)) return undefined;
      const a = assertion as Record<string, unknown>;
      const name = typeof a.fullName === "string" && a.fullName.trim() ? a.fullName.trim() : typeof a.title === "string" ? a.title.trim() : "";
      const status = statusOf(a.status);
      if (!name || !status) return undefined;
      tests.push({ name, status, file });
    }
  }
  return { tests };
}

export function parseStructuredReport(text: string, format: AdapterReportFormat, root?: string): StructuredReport | undefined {
  if (format === "junit") return parseJUnitReport(text, root);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (format === "json") {
    if (raw && typeof raw === "object" && !Array.isArray(raw) && Array.isArray((raw as { tests?: unknown }).tests)) {
      return parseGenericReport((raw as { tests?: unknown }).tests, root);
    }
    return parseGenericReport(raw, root);
  }
  return parseRunnerJsonReport(raw, root);
}

export function readStructuredReport(file: string, format: AdapterReportFormat, root: string): StructuredReport | undefined {
  try {
    return parseStructuredReport(fs.readFileSync(file, "utf8"), format, root);
  } catch {
    return undefined;
  }
}

function stripExt(rel: string): string {
  return rel.replace(/\.[^./]+$/, "") || rel;
}

function fileMatches(candidate: string, rel: string): boolean {
  return candidate === rel || candidate.endsWith(`/${rel}`) || rel.endsWith(`/${candidate}`);
}

const FILE_EXT = /\.(?:[cm]?[jt]sx?|mts|cts|py|pyi|java|kt|kts|scala|groovy|cs|rs|go|rb|php|swift|m|mm|c|cc|cpp|cxx|h|hpp|fs|fsx|vb)$/;

function classFileCandidate(className: string): string {
  const trimmed = className.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  // Vitest/Jest JUnit classnames are repo-relative file paths (dots in
  // `add.test.ts` are part of the filename); Python/Java classnames are
  // dot-separated package+class names. Never turn the dots of a file path
  // into directories.
  if (trimmed.includes("/") || FILE_EXT.test(trimmed)) return trimmed;
  return trimmed.split(".").join("/");
}

export function testMatchesFile(test: ReportTest, rel: string): boolean {
  const normalized = rel.replace(/\\/g, "/").replace(/^\.\//, "");
  if (test.file) return fileMatches(test.file.replace(/^\.\//, ""), normalized);
  if (test.className) {
    const candidate = classFileCandidate(test.className);
    const stem = stripExt(normalized);
    const suffixMatch = (a: string, b: string): boolean => a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
    // Package/class names may carry a source-root prefix on the file side
    // (`src/test/java/com/example/CalcTest.java`), and class names under a
    // test file may add a class segment after its stem (`tests/test_calc.py`
    // + `tests.test_calc.CalcTest`).
    return (
      suffixMatch(candidate, stem) ||
      suffixMatch(candidate, normalized) ||
      candidate.startsWith(`${stem}/`) ||
      stem.startsWith(`${candidate}/`)
    );
  }
  return false;
}

export function testsForFile(report: StructuredReport, rel: string): ReportTest[] {
  return report.tests.filter((test) => testMatchesFile(test, rel));
}

/** File/class + test name: the identity an overlay failure must have to be a fresh new test. */
export function reportTestKey(test: ReportTest): string {
  const place = test.file ? test.file.replace(/^\.\//, "") : test.className ? classFileCandidate(test.className) : "";
  return `${place}\0${test.name}`;
}

export type ReportProofReason =
  | "proved"
  | "passes-on-base"
  | "unproved"
  | "timeout"
  | "aborted"
  | "baseline-interrupted"
  | "no-file-tests"
  | "no-new-failure";

export interface ReportProofResult {
  proved: boolean;
  reason: ReportProofReason;
  /** A pre-existing file with no test-count growth and no new failing test: weak preservation, not strong proof. */
  weakPreservation?: boolean;
  detail?: string;
}

/**
 * The one fail-before rule over structured reports. A file proves when the
 * overlay report attributes a failing test to it that the base report did
 * not already declare (a new test, including a new file). A pre-existing
 * file with no growth in tests executed and no new failing test is weak
 * preservation (named at commit) only when the file existed at the base; a
 * new file that passes on the base is unproved.
 */
export function failBeforeFromReports(args: {
  rel: string;
  run: ShellResult;
  baseline: { exitCode: number; timedOut?: boolean; aborted?: boolean };
  overlay: StructuredReport;
  base: StructuredReport;
  baseFileExists: boolean;
}): ReportProofResult {
  const { rel, run, baseline, overlay, base, baseFileExists } = args;
  if (run.timedOut) return { proved: false, reason: "timeout", detail: "the fail-before run timed out on the base code; a timeout is not proof" };
  if (run.aborted) return { proved: false, reason: "aborted", detail: "the fail-before run was aborted; an interruption is not proof" };
  if (baseline.timedOut || baseline.aborted) {
    return { proved: false, reason: "baseline-interrupted", detail: "the baseline run without this test was interrupted, so no failure can be attributed by report delta" };
  }
  const overlayTests = testsForFile(overlay, rel);
  const baseTests = testsForFile(base, rel);
  if (overlayTests.length === 0) {
    return { proved: false, reason: "no-file-tests", detail: "the structured report names no tests from this file" };
  }
  const baseDeclared = new Set(baseTests.map(reportTestKey));
  const baseFailed = new Set(base.tests.filter((t) => t.status === "failed").map(reportTestKey));
  const overlayFailed = overlayTests.filter((t) => t.status === "failed");
  const fresh = overlayFailed.filter((t) => !baseDeclared.has(reportTestKey(t)) && !baseFailed.has(reportTestKey(t)));
  if (fresh.length > 0) return { proved: true, reason: "proved" };
  if (run.exitCode === 0 || overlayFailed.length === 0) {
    if (baseFileExists && overlayTests.length <= baseTests.length) {
      return { proved: false, reason: "passes-on-base", weakPreservation: true, detail: "this file existed at the base and passes there, so it proves preservation, not new behaviour" };
    }
    return { proved: false, reason: "passes-on-base", detail: "the new test passes on the code as it was before this change" };
  }
  if (baseFileExists && overlayTests.length <= baseTests.length) {
    return { proved: false, reason: "unproved", weakPreservation: true, detail: "preservation — this file existed at the base and adds no tests, so it proves preservation, not new behaviour" };
  }
  return {
    proved: false,
    reason: "no-new-failure",
    detail: "no new test from this file fails on the base code beyond the tests already declared there — a new test that passes on the base proves nothing",
  };
}
