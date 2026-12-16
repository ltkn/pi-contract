import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { adapterGlobMatches, adapterHarness, adapterInstrument, adapterPath, adapterReportPath, loadAdapter } from "../extensions/contract/adapter.ts";
import { failBeforeFromReports, parseJUnitReport, parseStructuredReport, readStructuredReport, testsForFile } from "../extensions/contract/report.ts";

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "contract-adapter-"));
}

test("adapter loads explicit stacks, globs, instruments and report paths", () => {
  const dir = tempDir();
  try {
    fs.writeFileSync(
      adapterPath(dir),
      JSON.stringify({
        stacks: [
          {
            kind: "node",
            label: "web",
            commands: { build: "npm run build", test: "npm test -- --reporter=junit --outputFile=$CONTRACT_REPORT" },
            tests: ["test/**/*.test.*", "src/**/*.test.*"],
            report: { format: "junit", path: ".contract/report.xml" },
          },
        ],
        harness: ["test/**", "**/*.config.*"],
        instruments: ["package.json", "package-lock.json", "**/*.config.*"],
      }),
    );
    const loaded = loadAdapter(dir);
    assert.equal(loaded.error, undefined);
    assert.ok(loaded.adapter);
    assert.equal(loaded.adapter.stacks[0].label, "web");
    assert.equal(loaded.adapter.stacks[0].report?.format, "junit");
    assert.match(loaded.hash ?? "", /^[0-9a-f]{16}$/);
    assert.equal(adapterGlobMatches("test/**/*.test.*", "test/unit/add.test.ts"), true);
    assert.equal(adapterGlobMatches("test/**/*.test.*", "test/add.test.ts"), true);
    assert.equal(adapterGlobMatches("src/**/*.test.*", "src/app.ts"), false);
    assert.equal(adapterHarness(loaded.adapter, "test/setup.ts"), true);
    assert.equal(adapterHarness(loaded.adapter, "src/app.ts"), false);
    assert.equal(adapterInstrument(loaded.adapter, "package.json"), true);
    assert.equal(adapterInstrument(loaded.adapter, "src/config.ts"), false);
    assert.equal(adapterReportPath("/tmp/copy", { format: "junit", path: ".contract/report.xml" }), path.resolve("/tmp/copy", ".contract/report.xml"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("malformed adapters fail closed by name", () => {
  const dir = tempDir();
  try {
    fs.writeFileSync(adapterPath(dir), JSON.stringify({ stacks: [], harness: [], instruments: [], extra: 1 }));
    assert.match(loadAdapter(dir).error ?? "", /not known|non-empty/);
    fs.writeFileSync(adapterPath(dir), JSON.stringify({ stacks: [{ kind: "node", commands: {}, report: { format: "junit", path: "../outside.xml" } }] }));
    assert.match(loadAdapter(dir).error ?? "", /report\.path|commands/);
    fs.writeFileSync(adapterPath(dir), "{ nope");
    assert.match(loadAdapter(dir).error ?? "", /not valid JSON/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("structured reports parse JUnit, generic JSON and Vitest/Jest JSON", () => {
  const junit = `<testsuites><testsuite name="s"><testcase classname="tests.test_calc" name="test_adds" file="tests/test_calc.py"><failure>x</failure></testcase><testcase classname="tests.test_calc" name="test_ok" file="tests/test_calc.py"/><testcase classname="tests.test_calc" name="test_skip" file="tests/test_calc.py"><skipped/></testcase></testsuite></testsuites>`;
  const parsed = parseJUnitReport(junit, "/repo");
  assert.ok(parsed);
  assert.deepEqual(parsed.tests.map((t) => [t.file, t.name, t.status]), [
    ["tests/test_calc.py", "test_adds", "failed"],
    ["tests/test_calc.py", "test_ok", "passed"],
    ["tests/test_calc.py", "test_skip", "skipped"],
  ]);
  assert.equal(testsForFile(parsed, "tests/test_calc.py").length, 3);
  assert.equal(testsForFile(parsed, "tests/other.py").length, 0);
  const generic = parseStructuredReport(JSON.stringify({ tests: [{ file: "test/add.test.mjs", name: "adds", status: "failed" }] }), "json");
  assert.deepEqual(generic?.tests, [{ file: "test/add.test.mjs", name: "adds", status: "failed" }]);
  const vitest = parseStructuredReport(
    JSON.stringify({
      testResults: [
        {
          name: "/repo/test/add.test.ts",
          assertionResults: [
            { fullName: "adds two numbers", status: "failed" },
            { fullName: "keeps order", status: "passed" },
            { fullName: "skips", status: "pending" },
          ],
        },
      ],
    }),
    "vitest-json",
    "/repo",
  );
  assert.ok(vitest);
  assert.deepEqual(vitest.tests.map((t) => [t.file, t.name, t.status]), [
    ["test/add.test.ts", "adds two numbers", "failed"],
    ["test/add.test.ts", "keeps order", "passed"],
    ["test/add.test.ts", "skips", "skipped"],
  ]);
});

test("fail-before proves from structured reports: new failure, preservation, and vacuous new tests", () => {
  const failed = { exitCode: 1, output: "" };
  const passed = { exitCode: 0, output: "" };
  const newFile: any = {
    rel: "test/add.test.mjs",
    run: failed,
    baseline: passed,
    overlay: { tests: [{ file: "test/add.test.mjs", name: "adds", status: "failed" }] },
    base: { tests: [] },
    baseFileExists: false,
  };
  assert.equal(failBeforeFromReports(newFile).proved, true);

  const vacuousExisting: any = {
    rel: "test/legacy.test.mjs",
    run: passed,
    baseline: passed,
    overlay: {
      tests: [
        { file: "test/legacy.test.mjs", name: "legacy", status: "passed" },
        { file: "test/legacy.test.mjs", name: "exists", status: "passed" },
      ],
    },
    base: { tests: [{ file: "test/legacy.test.mjs", name: "legacy", status: "passed" }] },
    baseFileExists: true,
  };
  const vacuous = failBeforeFromReports(vacuousExisting);
  assert.equal(vacuous.proved, false);
  assert.equal(vacuous.weakPreservation, undefined, "a new test passing on base is unproved, never preservation");

  const renameRefactor: any = {
    rel: "test/legacy.test.mjs",
    run: passed,
    baseline: passed,
    overlay: { tests: [{ file: "test/legacy.test.mjs", name: "legacy v2", status: "passed" }] },
    base: { tests: [{ file: "test/legacy.test.mjs", name: "legacy", status: "passed" }] },
    baseFileExists: true,
  };
  assert.equal(failBeforeFromReports(renameRefactor).weakPreservation, true);

  const newFailingInExisting: any = {
    rel: "test/legacy.test.mjs",
    run: failed,
    baseline: passed,
    overlay: {
      tests: [
        { file: "test/legacy.test.mjs", name: "legacy", status: "passed" },
        { file: "test/legacy.test.mjs", name: "new", status: "failed" },
      ],
    },
    base: { tests: [{ file: "test/legacy.test.mjs", name: "legacy", status: "passed" }] },
    baseFileExists: true,
  };
  assert.equal(failBeforeFromReports(newFailingInExisting).proved, true);

  const read = tempDir();
  try {
    fs.writeFileSync(path.join(read, "r.json"), JSON.stringify({ tests: [{ file: "test/a.test.mjs", name: "a", status: "failed" }] }));
    assert.deepEqual(readStructuredReport(path.join(read, "r.json"), "json", read)?.tests, [{ file: "test/a.test.mjs", name: "a", status: "failed" }]);
    assert.equal(readStructuredReport(path.join(read, "missing.json"), "json", read), undefined);
  } finally {
    fs.rmSync(read, { recursive: true, force: true });
  }
});
