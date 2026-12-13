/**
 * Machine-readable runner reports: the structured alternative to parsing
 * human summary lines. One small parser for JUnit XML (the format pytest,
 * Jest/Vitest junit reporters, Surefire, Mocha's junit reporter and
 * `go test` converters emit) and one for TAP (node --test's native
 * output). Identities and counts come from the runner verbatim — no
 * per-runner locale/duration grammar to drift against.
 */

export interface ReportTestCase {
  classname?: string;
  name: string;
  /** Source file when the report carries one (`file` attribute). */
  file?: string;
  failed: boolean;
  /** The runner skipped it: reported, but never executed — not evidence. */
  skipped?: boolean;
}

export interface ReportSummary {
  executed: number;
  passed: string[];
  failed: string[];
  cases: ReportTestCase[];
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

/** Parse a JUnit XML report, or undefined when the text is not one. */
export function parseJUnitReport(xml: string): ReportSummary | undefined {
  if (!/<testsuites?[\s>]/.test(xml)) return undefined;
  const cases: ReportTestCase[] = [];
  let current: ReportTestCase | undefined;
  const tagRe = /<\s*(\/?)([A-Za-z_][\w.-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(xml)) !== null) {
    const closing = m[1] === "/";
    const tag = m[2].toLowerCase();
    const selfClosing = m[4] === "/" || /\/\s*$/.test(m[3]);
    if (tag === "testcase") {
      if (closing) {
        if (current) cases.push(current);
        current = undefined;
      } else {
        const attrs = parseAttrs(m[3]);
        current = {
          ...(attrs.get("classname") ? { classname: attrs.get("classname") } : {}),
          name: attrs.get("name") ?? "",
          ...(attrs.get("file") ? { file: attrs.get("file") } : {}),
          failed: false,
        };
        if (selfClosing) {
          cases.push(current);
          current = undefined;
        }
      }
    } else if ((tag === "failure" || tag === "error") && current && !closing) {
      current.failed = true;
    } else if (tag === "skipped" && current && !closing) {
      current.skipped = true;
    }
  }
  const executedCases = cases.filter((c) => !c.skipped);
  return {
    executed: executedCases.length,
    passed: executedCases.filter((c) => !c.failed).map((c) => c.name),
    failed: executedCases.filter((c) => c.failed).map((c) => c.name),
    cases,
  };
}

/** Parse TAP `ok`/`not ok` lines into executed identities. */
export function parseTapReport(tap: string): ReportSummary {
  const cases: ReportTestCase[] = [];
  for (const line of tap.split("\n")) {
    const m = /^(not ok|ok)\s+\d+\s+-\s+(.+)$/.exec(line.trim());
    if (!m) continue;
    const todo = /\s+#\s*TODO\b.*$/i.test(m[2]);
    const name = m[2].replace(/\s+#\s*(SKIP|TODO)\b.*$/i, "").trim();
    cases.push({ name, failed: m[1] === "not ok" && !todo });
  }
  return {
    executed: cases.length,
    passed: cases.filter((c) => !c.failed).map((c) => c.name),
    failed: cases.filter((c) => c.failed).map((c) => c.name),
    cases,
  };
}
