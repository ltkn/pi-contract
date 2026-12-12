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
 * Exit codes and failure text are the evidence — never the builder's word.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Config } from "./config.ts";
import { MAX_COPY_BYTES, changedFiles, copyWorktree, filesAt, linkInstalls, listedFiles, readAt, runShell, worktreeBytes } from "./git.ts";
import { sandboxCommand, shellQuote } from "./sandbox.ts";
import { detectCommands } from "./stack.ts";
import { changeDir, doneWhenItems, readContract, resolveRepos, shownRepoPath } from "./state.ts";

export interface CheckOutcome {
  check: "format" | "build" | "tests" | "lint" | "fail-before";
  repo: string;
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
  /** Per-repo proof keys (hash of base + test command + test contents) whose fail-before proof was earned. */
  failBeforeProofKeys?: Record<string, string>;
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

/** One-block human/builder summary of a gate result; bounds keep prompts lean. */
export function gateSummary(gate: GateResult, opts: { maxFailures?: number; maxChars?: number } = {}): string {
  const checks = gate.checks.map((c) => `${c.check}: ${c.status}`).join(" · ");
  const lines = [`Gate ${gate.ok ? "PASS" : "FAIL"} (${checks})`, `Changed: ${gate.changedFiles.length} file(s)`];
  if (gate.failures.length > 0) {
    lines.push("", ...gate.failures.slice(0, opts.maxFailures ?? 12).map((f) => `- ${f}`));
  }
  return lines.join("\n").slice(0, opts.maxChars ?? 12_000);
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

const TEST_CASE_PATTERN = /\b(test|it)\s*\(|def\s+test_\w+|@Test\b|#\[test\]|func\s+Test\w+/g;

/** Test cases declared in one test file's text. Pure. */
export function countTestCases(text: string): number {
  return countMatches(text, TEST_CASE_PATTERN);
}

const ASSERT_PATTERN = /\b(assert|expect|should)\b|assert(Array|Equals|True|False|That|Null|NotNull)\b|assert!\s*\(|assert_eq!\s*\(/g;

/** Assertions declared in one test file's text. Pure. */
export function countAssertions(text: string): number {
  return countMatches(text, ASSERT_PATTERN);
}

const LOAD_FAILURE = /cannot find module|module not found|no module named|err_module_not_found|cannot find package|failed to load|importerror|modulenotfounderror/i;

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

/**
 * Extra environment for gate commands in this repo. Rust builds keep their
 * artifacts in a per-repo target directory under the temp dir, shared between
 * the gate copy and the fail-before base, so dependency crates compile once
 * per machine instead of once per gate run. The copies themselves stay fresh.
 */
function repoEnv(root: string): NodeJS.ProcessEnv {
  if (!fs.existsSync(path.join(root, "Cargo.toml"))) return process.env;
  const key = crypto.createHash("sha256").update(fs.realpathSync(root)).digest("hex").slice(0, 16);
  const targetDir = path.join(os.tmpdir(), "contract-cargo-target", key);
  fs.mkdirSync(targetDir, { recursive: true });
  return { ...process.env, CARGO_TARGET_DIR: targetDir };
}

interface StateFile {
  baseSha?: string | null;
  baseShas?: Record<string, string | null>;
  repos?: string[];
}

export async function runGate(
  cwd: string,
  name: string,
  config: Config,
  options: {
    signal?: AbortSignal;
    reportedTests?: string[];
    repos?: string[];
    maxCopyBytes?: number;
    /** Explicit base instead of the change's recorded one (ad-hoc checks). */
    baseSha?: string | null;
    /** Ad-hoc run: write no gate.json and claim no contract proof. */
    ephemeral?: boolean;
  } = {},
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
  const signal = options.signal;
  const previous = options.ephemeral ? undefined : readGate(cwd, name);
  const proofKeys: Record<string, string> = { ...(previous?.failBeforeProofKeys ?? {}) };

  const checks: CheckOutcome[] = [];
  const failures: string[] = [];
  const hygiene: string[] = [];
  const weakening: string[] = [];
  const failBefore: GateResult["failBefore"] = [];
  const changedShown: string[] = [];
  const label = (rel: string) => (rel === "." ? "" : `${rel}: `);
  const contractText = readContract(cwd, name);
  const behaviourCount = contractText === undefined ? null : doneWhenItems(contractText).length;
  // A missing contract must fail the gate, not switch the proof floors off:
  // null is the ad-hoc shape (no contract claimed), never a frozen one's.
  if (!options.ephemeral && contractText === undefined) {
    failures.push("contract file is missing or unreadable; there is no spec to prove this build against");
  }
  let totalTestCases = 0;

  // Format in each real tree first, so copies judge (and ship) formatted bytes.
  for (const repo of repos) {
    const commands = detectCommands(repo.root, config.commands);
    if (commands.format) {
      const r = await runShell(commands.format, repo.root, { timeoutSec, signal });
      const ok = r.exitCode === 0;
      checks.push({ check: "format", repo: repo.rel, status: ok ? "passed" : "failed", command: commands.format, ...(ok ? {} : { detail: tail(r.output) }) });
      if (!ok) failures.push(`${label(repo.rel)}format (${commands.format}) failed:\n${tail(r.output)}`);
    } else {
      checks.push({ check: "format", repo: repo.rel, status: "not configured" });
    }
  }

  for (const repo of repos) {
    const recordedBase = baseFor(repo.rel);
    // The recorded base goes into a shell string below (git archive); anything
    // but a plain hex object id is a forged state file, never executed.
    const baseSha =
      recordedBase !== null && /^[0-9a-f]{7,40}$/.test(recordedBase) ? recordedBase : null;
    if (recordedBase !== null && baseSha === null) {
      failures.push(`${label(repo.rel)}invalid base revision recorded in state; fail-before proof and change detection have no base`);
    }
    const commands = detectCommands(repo.root, config.commands);
    const env = repoEnv(repo.root);
    const changed = await changedFiles(repo.root, baseSha);
    for (const file of changed) changedShown.push(shownRepoPath(repo.rel, file));

    const contents: { rel: string; content: string }[] = [];
    for (const rel of changed) {
      const content = readTextFile(repo.root, rel);
      if (content !== undefined) contents.push({ rel: shownRepoPath(repo.rel, rel), content });
    }
    for (const issue of hygieneIssues(contents.map((c) => ({ rel: c.rel, content: c.content })))) {
      hygiene.push(issue);
      failures.push(`hygiene: ${issue}`);
    }
    if (baseSha) {
      const byRel = new Map(contents.map((c) => [c.rel, c.content]));
      const deletedTests: { rel: string; cases: number; asserts: number }[] = [];
      // Cases/assertions gained in new or surviving test files: a rename, or
      // cases moved into a surviving file, replaces a deletion; a deletion
      // with less coming back is weakening.
      let replacementCases = 0;
      let replacementAsserts = 0;
      for (const rel of changed.filter(isTestPath)) {
        const base = await readAt(repo.root, baseSha, rel);
        const shown = shownRepoPath(repo.rel, rel);
        const current = byRel.get(shown);
        if (base === null) {
          if (current !== undefined) {
            replacementCases += countTestCases(current);
            replacementAsserts += countAssertions(current);
          }
          continue;
        }
        if (current === undefined) {
          // Absent on disk is a deletion; present but unreadable (oversize)
          // stays skipped, as before.
          if (!fs.existsSync(path.join(repo.root, rel))) {
            deletedTests.push({ rel: shown, cases: countTestCases(base), asserts: countAssertions(base) });
          }
          continue;
        }
        replacementCases += Math.max(0, countTestCases(current) - countTestCases(base));
        replacementAsserts += Math.max(0, countAssertions(current) - countAssertions(base));
        const issue = weakeningIssue(shown, base, current);
        if (issue) {
          weakening.push(issue);
          failures.push(`weakened test: ${issue}`);
        }
      }
      if (deletedTests.length > 0) {
        const lostCases = deletedTests.reduce((sum, t) => sum + t.cases, 0);
        const lostAsserts = deletedTests.reduce((sum, t) => sum + t.asserts, 0);
        if (replacementCases < lostCases || replacementAsserts < lostAsserts) {
          const names = deletedTests.map((t) => t.rel).join(", ");
          const issue = `${names}: test file deleted (${lostCases} test case(s) and ${lostAsserts} assertion(s) before, ${replacementCases}/${replacementAsserts} carried into other test files)`;
          weakening.push(issue);
          failures.push(`weakened test: ${issue}`);
        }
      }
    }

    const listed = await listedFiles(repo.root);
    const copyCap = options.maxCopyBytes ?? MAX_COPY_BYTES;
    const copyBytes = worktreeBytes(repo.root, listed, copyCap);
    if (copyBytes > copyCap) {
      failures.push(
        `${label(repo.rel)}copy refused: listed worktree is ${copyBytes} bytes (cap ${copyCap}); narrow workspace or .gitignore the bulk`,
      );
      checks.push({ check: "build", repo: repo.rel, status: "skipped", detail: "copy refused: worktree too large" });
      checks.push({ check: "tests", repo: repo.rel, status: "skipped", detail: "copy refused: worktree too large" });
      checks.push({ check: "lint", repo: repo.rel, status: "skipped", detail: "copy refused: worktree too large" });
      checks.push({ check: "fail-before", repo: repo.rel, status: "skipped", detail: "copy refused: worktree too large" });
      continue;
    }

    const copyRoot = fs.mkdtempSync(path.join(os.tmpdir(), "contract-gate-"));
    try {
      copyWorktree(repo.root, copyRoot, listed);
      const runInCopy = async (check: CheckOutcome["check"], command: string | undefined) => {
        if (!command) {
          checks.push({ check, repo: repo.rel, status: "not configured" });
          return true;
        }
        const r = await runShell(sandboxCommand(command, copyRoot, [copyRoot]), copyRoot, { timeoutSec, signal, env });
        const ok = r.exitCode === 0;
        checks.push({ check, repo: repo.rel, status: ok ? "passed" : "failed", command, ...(ok ? {} : { detail: tail(r.output) }) });
        if (!ok) failures.push(`${label(repo.rel)}${check} (${command}) failed:\n${tail(r.output)}`);
        return ok;
      };
      const builtOk = await runInCopy("build", commands.build);
      if (builtOk) {
        await runInCopy("tests", commands.test);
        await runInCopy("lint", commands.lint);
      } else {
        checks.push({ check: "tests", repo: repo.rel, status: "skipped", detail: "the build failed" });
        checks.push({ check: "lint", repo: repo.rel, status: "skipped", detail: "the build failed" });
      }

      // Fail-before proof for this repo's new tests. The proof key covers the
      // base revision, the test command, and every proved file's content, so
      // an unchanged test set reuses its proof instead of rebuilding the base.
      const reportedHere = (options.reportedTests ?? [])
        .map((t) => {
          if (repo.rel !== "." && t.startsWith(`${repo.rel}/`)) return t.slice(repo.rel.length + 1);
          if (repo.rel === "." && !t.startsWith("../")) return t;
          return undefined;
        })
        .filter((t): t is string => Boolean(t));
      const toProve = [...new Set([...changed.filter(isTestPath), ...reportedHere])].sort();
      for (const rel of toProve) totalTestCases += countTestCases(readTextFile(repo.root, rel) ?? "");
      if (baseSha && commands.test && toProve.length > 0) {
        const hash = crypto.createHash("sha256");
        // Versioned: proofs cached before the load-failure check described
        // missing-module deaths as sensitivity, so they must be re-earned
        // under the current rule rather than reused.
        hash.update("fail-before-load-check-v1\n");
        hash.update(baseSha);
        hash.update(commands.test);
        for (const rel of toProve) {
          hash.update(rel);
          hash.update(readTextFile(repo.root, rel) ?? "");
        }
        const proofKey = hash.digest("hex").slice(0, 24);
        if (previous?.failBeforeProofKeys?.[repo.rel] === proofKey) {
          failBefore.push({ test: toProve.map((t) => shownRepoPath(repo.rel, t)).join(", "), proved: true, detail: "cached proof: these exact tests failed on the base before" });
          checks.push({ check: "fail-before", repo: repo.rel, status: "passed", command: commands.test, detail: "cached proof" });
        } else {
          const baseRoot = fs.mkdtempSync(path.join(os.tmpdir(), "contract-base-"));
          try {
            const extract = await runShell(`git archive ${shellQuote(baseSha)} | tar -x -C ${shellQuote(baseRoot)}`, repo.root, { timeoutSec: 120, signal });
            if (extract.exitCode !== 0) {
              failBefore.push({ test: shownRepoPath(repo.rel, toProve[0]), proved: false, detail: `could not materialise the base revision: ${tail(extract.output, 400)}` });
            } else {
              for (const rel of toProve) {
                const content = readTextFile(repo.root, rel);
                if (content !== undefined) {
                  const target = path.join(baseRoot, rel);
                  fs.mkdirSync(path.dirname(target), { recursive: true });
                  fs.writeFileSync(target, content);
                }
              }
              linkInstalls(repo.root, baseRoot);
              // Files this change adds (not present at the base, and not
              // themselves overlaid as proved tests): a base run that dies
              // loading one of them never executed an assertion.
              const baseFiles = await filesAt(repo.root, baseSha);
              const addedFiles = changed.filter((rel) => !baseFiles.has(rel) && !toProve.includes(rel));
              const r = await runShell(sandboxCommand(commands.test, baseRoot, [baseRoot]), baseRoot, { timeoutSec, signal, env });
              // Only a real test failure proves sensitivity: a timeout or an
              // abort on the base code is an interruption, not a failure, and
              // a load failure against a file this change adds never ran the
              // tests at all.
              const missing = r.exitCode !== 0 && !r.timedOut && !r.aborted ? missingAddedFile(r.output, addedFiles) : undefined;
              const proved = r.exitCode !== 0 && !r.timedOut && !r.aborted && !missing;
              failBefore.push({
                test: toProve.map((t) => shownRepoPath(repo.rel, t)).join(", "),
                proved,
                ...(proved
                  ? {}
                  : {
                      detail: r.timedOut
                        ? "the fail-before run timed out on the base code; a timeout is not proof"
                        : r.aborted
                          ? "the fail-before run was aborted; an interruption is not proof"
                          : missing
                            ? `the fail-before run could not load the new tests: they import ${shownRepoPath(repo.rel, missing)}, which this change adds and the base code does not have — a load failure proves nothing about the behaviour. Test through an entry point that existed before the change.`
                            : "the new tests pass on the code as it was before this change; they prove nothing about it",
                    }),
              });
              if (proved) proofKeys[repo.rel] = proofKey;
            }
          } finally {
            fs.rmSync(baseRoot, { recursive: true, force: true });
          }
          const provedForRepo = failBefore[failBefore.length - 1]?.proved ?? false;
          checks.push({ check: "fail-before", repo: repo.rel, status: provedForRepo ? "passed" : "failed", command: commands.test });
        }
      } else {
        const detail = !commands.test
          ? "no test command configured"
          : toProve.length === 0
            ? "no new tests to prove"
            : "no base revision recorded";
        checks.push({ check: "fail-before", repo: repo.rel, status: "skipped", detail });
        // A contract with behaviours is not proved by a proof that never ran.
        if ((behaviourCount ?? 0) > 0 && toProve.length > 0) {
          failures.push(`${label(repo.rel)}unproven: fail-before proof did not run (${detail})`);
        }
      }
    } finally {
      fs.rmSync(copyRoot, { recursive: true, force: true });
    }
  }

  if (behaviourCount === 0) {
    failures.push("contract has no Done-when lines; there are no behaviours to prove");
  }
  const behaviours = behaviourCount ?? 0;
  if (behaviours > 0 && totalTestCases < behaviours) {
    failures.push(
      `coverage: contract has ${behaviours} Done-when behaviour(s) but only ${totalTestCases} test case(s) in the new/changed tests`,
    );
  }

  for (const f of failBefore) if (!f.proved) failures.push(`fail-before: ${f.detail ?? f.test}`);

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
  };
  if (!options.ephemeral) writeGate(cwd, name, result);
  return result;
}
