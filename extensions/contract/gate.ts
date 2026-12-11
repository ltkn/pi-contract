/**
 * The gate: Contract's programmatic verdict on a build. Formatting runs in
 * the real tree; build, tests and lint run in a private copy of the tree
 * with installed dependencies linked in; changed files are checked for
 * secrets and conflict markers and for weakened tests; and every new test
 * must prove itself sensitive by failing against the code as it was before
 * the change. Exit codes and failure text are the evidence — never the
 * builder's word.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Config } from "./config.ts";
import { changedFiles, copyWorktree, linkInstalls, listedFiles, readAt, runShell } from "./git.ts";
import { sandboxCommand } from "./sandbox.ts";
import { detectCommands } from "./stack.ts";
import { changeDir } from "./state.ts";

export interface CheckOutcome {
  check: "format" | "build" | "tests" | "lint" | "fail-before";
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
  failBefore: { test: string; proved: boolean; detail?: string }[];
}

export function gatePath(cwd: string, name: string): string {
  return path.join(changeDir(cwd, name), "gate.json");
}

export function readGate(cwd: string, name: string): GateResult | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(gatePath(cwd, name), "utf8")) as GateResult;
    return parsed && typeof parsed.ok === "boolean" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function writeGate(cwd: string, name: string, gate: GateResult): void {
  fs.mkdirSync(path.dirname(gatePath(cwd, name)), { recursive: true });
  const tmp = `${gatePath(cwd, name)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(gate, null, 2)}\n`);
  fs.renameSync(tmp, gatePath(cwd, name));
}

const TEST_PATH =
  /(^|\/)(tests?|__tests__|spec|specs)\/|\.(test|spec)\.[a-z]+$|_test\.[a-z]+$|^test_[^/]+\.py$|Test\.java$|_test\.go$|tests\.rs$/i;

export function isTestPath(rel: string): boolean {
  return TEST_PATH.test(rel) && !rel.startsWith("node_modules/");
}

const SECRET_PATTERNS: { label: string; pattern: RegExp }[] = [
  { label: "a private key", pattern: /BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY/ },
  { label: "an AWS access key", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: "a GitHub token", pattern: /\bghp_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { label: "an API key assignment", pattern: /\b(api[_-]?key|secret|password|passwd)\s*[:=]\s*['"][^'"\s]{8,}['"]/i },
];

/** Secrets and conflict markers in changed files, named by file — never echoed. Pure over the given contents. */
export function hygieneIssues(files: { rel: string; content: string }[]): string[] {
  const issues: string[] = [];
  for (const { rel, content } of files) {
    if (content.includes("\0")) continue;
    if (/^<{7} /m.test(content) || /^>{7} /m.test(content) || /^={7}$/m.test(content)) {
      issues.push(`${rel}: merge conflict marker`);
    }
    for (const { label, pattern } of SECRET_PATTERNS) {
      if (pattern.test(content)) issues.push(`${rel}: looks like ${label}`);
    }
  }
  return issues;
}

function countMatches(text: string, pattern: RegExp): number {
  return [...text.matchAll(pattern)].length;
}

/** Whether `current` carries fewer test cases or assertions than the locked-in `base`. Pure. */
export function weakeningIssue(rel: string, base: string, current: string): string | undefined {
  const casePattern = /\b(test|it)\s*\(|def\s+test_\w+|@Test\b|#\[test\]|func\s+Test\w+/g;
  const assertPattern = /\b(assert|expect|should)\b|assert(Array|Equals|True|False|That|Null|NotNull)\b|assert!\s*\(|assert_eq!\s*\(/g;
  const baseCases = countMatches(base, casePattern);
  const curCases = countMatches(current, casePattern);
  const baseAsserts = countMatches(base, assertPattern);
  const curAsserts = countMatches(current, assertPattern);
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

export async function runGate(
  cwd: string,
  name: string,
  config: Config,
  options: { signal?: AbortSignal; reportedTests?: string[] } = {},
): Promise<GateResult> {
  const stateDir = changeDir(cwd, name);
  const statePath = path.join(stateDir, "state.json");
  let baseSha: string | null = null;
  try {
    baseSha = (JSON.parse(fs.readFileSync(statePath, "utf8")) as { baseSha?: string | null }).baseSha ?? null;
  } catch {
    /* no state: base is HEAD-less, fail-before cannot run */
  }
  const commands = detectCommands(cwd, config.commands);
  const timeoutSec = config.gateTimeoutSec > 0 ? config.gateTimeoutSec : undefined;
  const checks: CheckOutcome[] = [];
  const failures: string[] = [];
  const signal = options.signal;

  // Format in the real tree first, so the copy below judges (and ships) the
  // formatted bytes, exactly like the working tree the human will commit.
  if (commands.format) {
    const r = await runShell(commands.format, cwd, { timeoutSec, signal });
    const ok = r.exitCode === 0;
    checks.push({ check: "format", status: ok ? "passed" : "failed", command: commands.format, ...(ok ? {} : { detail: tail(r.output) }) });
    if (!ok) failures.push(`format (${commands.format}) failed:\n${tail(r.output)}`);
  } else {
    checks.push({ check: "format", status: "not configured" });
  }

  const changed = await changedFiles(cwd, baseSha);

  const contents: { rel: string; content: string }[] = [];
  for (const rel of changed) {
    const content = readTextFile(cwd, rel);
    if (content !== undefined) contents.push({ rel, content });
  }
  const hygiene = hygieneIssues(contents);
  for (const issue of hygiene) failures.push(`hygiene: ${issue}`);

  const weakening: string[] = [];
  if (baseSha) {
    for (const rel of changed.filter(isTestPath)) {
      const base = await readAt(cwd, baseSha, rel);
      const current = contents.find((c) => c.rel === rel)?.content;
      if (base === null || current === undefined) continue;
      const issue = weakeningIssue(rel, base, current);
      if (issue) weakening.push(issue);
    }
  }
  for (const issue of weakening) failures.push(`weakened test: ${issue}`);

  // Private copy for build, tests and lint: a build script writes into its
  // own clone, never the working tree, and installs are linked, not copied.
  const copyRoot = fs.mkdtempSync(path.join(os.tmpdir(), "contract-gate-"));
  const failBefore: GateResult["failBefore"] = [];
  try {
    copyWorktree(cwd, copyRoot, await listedFiles(cwd));
    const runInCopy = async (check: CheckOutcome["check"], command: string | undefined) => {
      if (!command) {
        checks.push({ check, status: "not configured" });
        return true;
      }
      const r = await runShell(sandboxCommand(command, copyRoot, [copyRoot]), copyRoot, { timeoutSec, signal });
      const ok = r.exitCode === 0;
      checks.push({ check, status: ok ? "passed" : "failed", command, ...(ok ? {} : { detail: tail(r.output) }) });
      if (!ok) failures.push(`${check} (${command}) failed:\n${tail(r.output)}`);
      return ok;
    };

    const builtOk = await runInCopy("build", commands.build);
    if (builtOk) {
      await runInCopy("tests", commands.test);
      await runInCopy("lint", commands.lint);
    } else {
      checks.push({ check: "tests", status: "skipped", detail: "the build failed" });
      checks.push({ check: "lint", status: "skipped", detail: "the build failed" });
    }

    // Fail-before proof: every new or changed test must fail against the
    // codebase as it was at the freeze. A test that passes there proves
    // nothing about this change.
    const reported = (options.reportedTests ?? []).filter((t) => !t.startsWith(".pi/") && !t.includes(".."));
    const toProve = [...new Set([...changed.filter(isTestPath), ...reported])].sort();
    if (baseSha && commands.test && toProve.length > 0) {
      const baseRoot = fs.mkdtempSync(path.join(os.tmpdir(), "contract-base-"));
      try {
        const extract = await runShell(`git archive ${baseSha} | tar -x -C ${JSON.stringify(baseRoot)}`, cwd, { timeoutSec: 120, signal });
        if (extract.exitCode !== 0) {
          failBefore.push({ test: toProve[0], proved: false, detail: `could not materialise the base revision: ${tail(extract.output, 400)}` });
        } else {
          for (const rel of toProve) {
            const content = readTextFile(cwd, rel);
            if (content !== undefined) {
              const target = path.join(baseRoot, rel);
              fs.mkdirSync(path.dirname(target), { recursive: true });
              fs.writeFileSync(target, content);
            }
          }
          linkInstalls(cwd, baseRoot);
          const r = await runShell(sandboxCommand(commands.test, baseRoot, [baseRoot]), baseRoot, { timeoutSec, signal });
          const proved = r.exitCode !== 0;
          failBefore.push({
            test: toProve.join(", "),
            proved,
            ...(proved ? {} : { detail: "the new tests pass on the code as it was before this change; they prove nothing about it" }),
          });
        }
      } finally {
        fs.rmSync(baseRoot, { recursive: true, force: true });
      }
    } else {
      checks.push({
        check: "fail-before",
        status: "skipped",
        detail: !commands.test ? "no test command configured" : toProve.length === 0 ? "no new tests to prove" : "no base revision recorded",
      });
    }
    if (failBefore.length > 0) {
      const provedAll = failBefore.every((f) => f.proved);
      checks.push({ check: "fail-before", status: provedAll ? "passed" : "failed", command: commands.test });
      for (const f of failBefore) if (!f.proved) failures.push(`fail-before: ${f.detail ?? f.test}`);
    }
  } finally {
    fs.rmSync(copyRoot, { recursive: true, force: true });
  }

  const result: GateResult = {
    at: Date.now(),
    ok: failures.length === 0,
    checks,
    failures,
    changedFiles: changed,
    hygiene,
    weakening,
    failBefore,
  };
  writeGate(cwd, name, result);
  return result;
}
