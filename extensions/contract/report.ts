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

export interface ReportTest {
  /** Repo-relative file when the report attributes one. */
  file?: string;
  /** Test name as the runner reports it (full title/classname.method). */
  name: string;
  /** JUnit classname when present (pytest/xunit/Java often attribute by class). */
  className?: string;
  status: "passed" | "failed" | "skipped";
  /** First line of the runner's own failure message, bounded: the gate names it so the builder need not re-run to read it. */
  message?: string;
}

const MAX_MESSAGE_CHARS = 300;

/** The first non-empty line of a runner's failure text, ANSI-stripped, whitespace collapsed and bounded. */
function failureMessage(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const line = raw
    .replace(/\u001b\[[0-9;]*m/g, "")
    .replace(/\r/g, "")
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!line) return undefined;
  const clean = line.replace(/\s+/g, " ").slice(0, MAX_MESSAGE_CHARS).trim();
  return clean || undefined;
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

/** XML text containers are data, not structure: CDATA, comments, PIs and system-out/err bodies never carry testcases. */
function stripXmlText(xml: string): string {
  return xml
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<\?[\s\S]*?\?>/g, "")
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, "")
    .replace(/<\s*(?:system-out|system-err)\b[^>]*\/\s*>/gi, "")
    .replace(/<\s*(?:system-out|system-err)\b[^>]*>[\s\S]*?<\s*\/\s*(?:system-out|system-err)\s*>/gi, "");
}

export function parseJUnitReport(xml: string, root?: string): StructuredReport | undefined {
  const source = stripXmlText(xml);
  const trimmed = source.trim();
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
  while ((m = tagRe.exec(source)) !== null) {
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
      if (current.message === undefined) {
        const attrs = parseAttrs(m[3]);
        const bodyEnd = source.indexOf("<", tagRe.lastIndex);
        const body = decodeEntities(bodyEnd === -1 ? source.slice(tagRe.lastIndex) : source.slice(tagRe.lastIndex, bodyEnd));
        const message = failureMessage(attrs.get("message")) ?? failureMessage(body);
        if (message !== undefined) current.message = message;
      }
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
    const message = failureMessage(typeof o.message === "string" ? o.message : undefined);
    tests.push({ name, status, ...(file ? { file } : {}), ...(className ? { className } : {}), ...(message ? { message } : {}) });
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
      const failureMessages = Array.isArray(a.failureMessages) ? a.failureMessages : [];
      const message = failureMessage(typeof failureMessages[0] === "string" ? failureMessages[0] : undefined);
      tests.push({ name, status, file, ...(message ? { message } : {}) });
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

/** Report rows that name a suite that failed to run rather than an executed test: a load/compile death carries no behaviour proof. */
const SUITE_LOAD_IDENTITY = /^(?:test suite failed to run|suite failed to run|unhandled error|unhandled rejection)$/i;
const PATH_LIKE_NAME = /\/.*\.[A-Za-z0-9]+$/;

export function isSuiteLoadIdentity(test: ReportTest): boolean {
  const name = test.name.trim();
  return SUITE_LOAD_IDENTITY.test(name) || (!/\s/.test(name) && PATH_LIKE_NAME.test(name));
}
