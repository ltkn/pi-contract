import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { adapterGlobMatches, adapterHarness, adapterInstrument, adapterPath, adapterReportPath, adapterTrustedAtBase, loadAdapter } from "../extensions/contract/adapter.ts";
import { parseJUnitReport, parseStructuredReport, readStructuredReport, testsForFile } from "../extensions/contract/report.ts";
import { failBeforeVerdict } from "../extensions/contract/gate.ts";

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
    assert.equal(adapterInstrument(loaded.adapter, "contract.adapter.json"), true, "the adapter file is itself a measurement instrument");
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
    fs.writeFileSync(adapterPath(dir), JSON.stringify({ stacks: [{ kind: "node", commands: { test: "npm test" }, report: { format: "junit", path: "a\0b" } }] }));
    assert.match(loadAdapter(dir).error ?? "", /report\.path/);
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
  const generic = parseStructuredReport(JSON.stringify({ tests: [{ file: "test/add.test.mjs", name: "adds", status: "failed" as const }] }), "json");
  assert.deepEqual(generic?.tests, [{ file: "test/add.test.mjs", name: "adds", status: "failed" as const }]);
  const vitest = parseStructuredReport(
    JSON.stringify({
      testResults: [
        {
          name: "/repo/test/add.test.ts",
          assertionResults: [
            { fullName: "adds two numbers", status: "failed" as const },
            { fullName: "keeps order", status: "passed" as const },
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

test("failed tests carry the first line of the runner's own message, bounded", () => {
  const junit = `<testsuite name="s" tests="3"><testcase name="a"><failure message="expected: &lt;3&gt; but was: &lt;1&gt;">stack trace here</failure></testcase><testcase name="b"><failure>at assert (calc.js:1:1)&#10;second line</failure></testcase><testcase name="c"/></testsuite>`;
  const parsed = parseJUnitReport(junit, "/repo");
  assert.ok(parsed);
  assert.equal(parsed.tests[0]?.message, "expected: <3> but was: <1>", "JUnit message attribute, entities decoded");
  assert.equal(parsed.tests[1]?.message, "at assert (calc.js:1:1)", "JUnit failure body's first line");
  assert.equal("message" in (parsed.tests[2] ?? {}), false, "a passing test carries no message");

  const generic = parseStructuredReport(
    JSON.stringify({ tests: [{ file: "test/a.test.mjs", name: "adds", status: "failed", message: "  expected 3\nReceived: 1" }] }),
    "json",
    "/repo",
  );
  assert.equal(generic?.tests[0]?.message, "expected 3", "generic JSON message, first non-empty line");

  const jest = parseStructuredReport(
    JSON.stringify({
      testResults: [
        {
          name: "/repo/test/a.test.ts",
          assertionResults: [
            { fullName: "adds", status: "failed", failureMessages: ["\u001b[31mError: expect(received).toBe(expected)\u001b[39m\n\nExpected: 3", "later"] },
            { fullName: "ok", status: "passed", failureMessages: [] },
          ],
        },
      ],
    }),
    "jest-json",
    "/repo",
  );
  assert.equal(jest?.tests[0]?.message, "Error: expect(received).toBe(expected)", "Jest failureMessages first line, ANSI stripped");
  assert.equal("message" in (jest?.tests[1] ?? {}), false);

  const long = parseStructuredReport(
    JSON.stringify({ tests: [{ file: "test/a.test.mjs", name: "long", status: "failed", message: `m${"x".repeat(500)}` }] }),
    "json",
    "/repo",
  );
  assert.equal(long?.tests[0]?.message?.length, 300, "message is bounded");
});

test("JUnit classnames attribute tests to files: Vitest paths, Java packages and Python classes", () => {
  const vitestJunit = `<testsuites name="vitest tests" tests="2"><testsuite name="test/add.test.ts" tests="2"><testcase classname="test/add.test.ts" name="adds"><failure/></testcase><testcase classname="test/add.test.ts" name="ok"/></testsuite></testsuites>`;
  const parsedVitest = parseJUnitReport(vitestJunit, "/repo");
  assert.ok(parsedVitest);
  assert.equal(testsForFile(parsedVitest, "test/add.test.ts").length, 2, "classname dot in add.test.ts is not a directory");
  assert.equal(testsForFile(parsedVitest, "test/other.test.ts").length, 0);

  const implied = failBeforeVerdict({
    rel: "test/add.test.ts",
    run: { exitCode: 1, output: "" },
    baseline: { exitCode: 0, output: "" },
    declaredNames: new Set<string>(),
    addedFiles: [],
    changedFiles: ["test/add.test.ts"],
    overlay: parsedVitest,
    base: { tests: [{ className: "test/add.test.ts", name: "old", status: "passed" as const }] },
    baseFileExists: true,
  });
  assert.equal(implied.proved, true, "a new failing Vitest JUnit test is attributed by its file-path classname");

  const javaJunit = `<testsuite name="CalcTest" tests="1"><testcase classname="com.example.CalcTest" name="adds"><failure/></testcase></testsuite>`;
  const parsedJava = parseJUnitReport(javaJunit, "/repo");
  assert.ok(parsedJava);
  assert.equal(testsForFile(parsedJava, "src/test/java/com/example/CalcTest.java").length, 1);
  assert.equal(testsForFile(parsedJava, "src/test/java/org/other/CalcTest.java").length, 0);

  const pythonJunit = `<testsuite name="pytest" tests="1"><testcase classname="tests.test_calc.CalcTest" name="test_adds"/></testsuite>`;
  const parsedPython = parseJUnitReport(pythonJunit, "/repo");
  assert.ok(parsedPython);
  assert.equal(testsForFile(parsedPython, "tests/test_calc.py").length, 1);
});

test("JUnit reports truncated, miscounted or closing early are refused, not read as a smaller suite", () => {
  const full = `<testsuites tests="2"><testsuite name="s"><testcase name="a"/><testcase name="b"/></testsuite></testsuites>`;
  assert.equal(parseJUnitReport(full)?.tests.length, 2);
  assert.equal(parseJUnitReport(`<testsuites tests="2"><testsuite name="s"><testcase name="a"/>`), undefined, "truncated XML is not a report");
  assert.equal(parseJUnitReport(`<testsuites tests="2"><testsuite name="s"><testcase name="a"/></testsuite></testsuites>`), undefined, "a count larger than the parsed testcases is incomplete");
  assert.equal(parseJUnitReport(`<testsuite tests="2"><testcase name="a"/></testsuite>`), undefined);
  assert.deepEqual(parseJUnitReport(`<testsuites tests="0"/>`)?.tests, []);
  assert.equal(parseJUnitReport(`<testsuites tests="1"/>`), undefined);
});

test("absolute report paths compare canonical roots (macOS /var vs /private/var)", () => {
  const dir = tempDir();
  const link = `${dir}-link`;
  try {
    const inner = path.join(dir, "test");
    fs.mkdirSync(inner, { recursive: true });
    fs.writeFileSync(path.join(inner, "add.test.mjs"), "x");
    fs.symlinkSync(dir, link, "dir");
    const realFile = path.join(fs.realpathSync(dir), "test/add.test.mjs");
    const report = parseStructuredReport(JSON.stringify({ tests: [{ file: realFile, name: "adds", status: "failed" as const }] }), "json", link);
    assert.deepEqual(report?.tests.map((t) => [t.file, t.name]), [["test/add.test.mjs", "adds"]]);
    assert.equal(testsForFile(report!, "test/add.test.mjs").length, 1);
  } finally {
    fs.rmSync(link, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("malformed Vitest/Jest JSON reports fail closed rather than dropping suites", () => {
  assert.equal(parseStructuredReport(JSON.stringify({ testResults: [{ name: "/repo/test/a.test.ts" }] }), "vitest-json", "/repo"), undefined);
  assert.equal(
    parseStructuredReport(JSON.stringify({ testResults: [{ name: "/outside/a.test.ts", assertionResults: [{ fullName: "a", status: "passed" as const }] }] }), "vitest-json", "/repo"),
    undefined,
    "a suite outside the repo root cannot be dropped quietly",
  );
});

test("adapter trust for shell guards requires an adapter committed at the base", async () => {
  const dir = tempDir();
  try {
    assert.equal(await adapterTrustedAtBase(dir, null), false);
    fs.writeFileSync(adapterPath(dir), JSON.stringify({ stacks: [{ kind: "node", commands: { test: "npm test" } }] }));
    assert.equal(await adapterTrustedAtBase(dir, null), false, "no base revision means no trusted adapter");
    assert.equal(await adapterTrustedAtBase(dir, "not-a-sha"), false, "a forged base is not a revision");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("fail-before proves from structured reports: new failure, preservation, and vacuous new tests", () => {
  const failed = { exitCode: 1, output: "" };
  const passed = { exitCode: 0, output: "" };
  const baseArgs = { declaredNames: new Set<string>(), addedFiles: [] as string[] };
  const newFile = {
    ...baseArgs,
    rel: "test/add.test.mjs",
    run: failed,
    baseline: passed,
    changedFiles: ["test/add.test.mjs"],
    overlay: { tests: [{ file: "test/add.test.mjs", name: "adds", status: "failed" as const }] },
    base: { tests: [] },
    baseFileExists: false,
  };
  assert.equal(failBeforeVerdict(newFile).proved, true);

  const vacuousExisting = {
    ...baseArgs,
    rel: "test/legacy.test.mjs",
    run: passed,
    baseline: passed,
    changedFiles: ["test/legacy.test.mjs"],
    overlay: {
      tests: [
        { file: "test/legacy.test.mjs", name: "legacy", status: "passed" as const },
        { file: "test/legacy.test.mjs", name: "exists", status: "passed" as const },
      ],
    },
    base: { tests: [{ file: "test/legacy.test.mjs", name: "legacy", status: "passed" as const }] },
    baseFileExists: true,
  };
  const vacuous = failBeforeVerdict(vacuousExisting);
  assert.equal(vacuous.proved, false);
  assert.equal(vacuous.weakPreservation, undefined, "a new test passing on base is unproved, never preservation");

  const renameRefactor = {
    ...baseArgs,
    rel: "test/legacy.test.mjs",
    run: passed,
    baseline: passed,
    changedFiles: ["test/legacy.test.mjs"],
    overlay: { tests: [{ file: "test/legacy.test.mjs", name: "legacy v2", status: "passed" as const }] },
    base: { tests: [{ file: "test/legacy.test.mjs", name: "legacy", status: "passed" as const }] },
    baseFileExists: true,
  };
  assert.equal(failBeforeVerdict(renameRefactor).weakPreservation, true);

  const newFailingInExisting = {
    ...baseArgs,
    rel: "test/legacy.test.mjs",
    run: failed,
    baseline: passed,
    changedFiles: ["test/legacy.test.mjs"],
    overlay: {
      tests: [
        { file: "test/legacy.test.mjs", name: "legacy", status: "passed" as const },
        { file: "test/legacy.test.mjs", name: "new", status: "failed" as const },
      ],
    },
    base: { tests: [{ file: "test/legacy.test.mjs", name: "legacy", status: "passed" as const }] },
    baseFileExists: true,
  };
  assert.equal(failBeforeVerdict(newFailingInExisting).proved, true);

  const read = tempDir();
  try {
    fs.writeFileSync(path.join(read, "r.json"), JSON.stringify({ tests: [{ file: "test/a.test.mjs", name: "a", status: "failed" as const }] }));
    assert.deepEqual(readStructuredReport(path.join(read, "r.json"), "json", read)?.tests, [{ file: "test/a.test.mjs", name: "a", status: "failed" as const }]);
    assert.equal(readStructuredReport(path.join(read, "missing.json"), "json", read), undefined);
  } finally {
    fs.rmSync(read, { recursive: true, force: true });
  }
});

test("structured report fail-before proves new surface like stdout and never credits suite-load rows as strong", () => {
  const passed = { exitCode: 0, output: "" };
  const missing = failBeforeVerdict({
    rel: "test/mul.test.mjs",
    run: { exitCode: 1, output: "SyntaxError: The requested module '../src/app.mjs' does not provide an export named 'mul'" },
    baseline: passed,
    declaredNames: new Set(["mul"]),
    addedFiles: [],
    changedFiles: ["src/app.mjs", "test/mul.test.mjs"],
    providedNames: new Set(["mul"]),
    overlay: { tests: [] },
    base: { tests: [] },
    baseFileExists: false,
  });
  assert.equal(missing.proved, true, "a load death on surface this change provides is missing-surface proof, not unproved");
  assert.equal(missing.reason, "missing-surface");

  const suiteless = failBeforeVerdict({
    rel: "test/mul.test.mjs",
    run: { exitCode: 1, output: "Test suite failed to run" },
    baseline: passed,
    declaredNames: new Set<string>(),
    addedFiles: [],
    changedFiles: ["test/mul.test.mjs"],
    overlay: { tests: [{ file: "test/mul.test.mjs", name: "Test suite failed to run", status: "failed" as const }] },
    base: { tests: [] },
    baseFileExists: false,
  });
  assert.equal(suiteless.proved, false, "a suite-load row is not an executed failing identity and proves nothing");

  const loadPseudo = failBeforeVerdict({
    rel: "test/mul.test.mjs",
    run: { exitCode: 1, output: "Test suite failed to run: Cannot find module '../src/mul.mjs'" },
    baseline: passed,
    declaredNames: new Set<string>(),
    addedFiles: ["src/mul.mjs"],
    changedFiles: ["src/mul.mjs", "test/mul.test.mjs"],
    overlay: { tests: [{ file: "test/mul.test.mjs", name: "Test suite failed to run", status: "failed" as const }] },
    base: { tests: [] },
    baseFileExists: false,
  });
  assert.equal(loadPseudo.proved, true);
  assert.equal(loadPseudo.reason, "missing-surface", "a load death is weak missing-surface, never strong proof");
});

test("JUnit system-out CDATA, comments and processing instructions are data, not testcases", () => {
  const xml = `<testsuites tests="1" failures="0"><testsuite name="s" tests="1"><testcase classname="test/x.test.ts" name="renders xml"/><system-out><![CDATA[<testcase name="fake"><failure/></testcase>]]></system-out><system-err>escaped &lt;testcase name="x"/&gt;</system-err><!-- <testcase name="ghost"/> --></testsuite></testsuites>`;
  const parsed = parseJUnitReport(xml, "/repo");
  assert.ok(parsed, "a valid report quoting testcase-shaped text in system-out still parses");
  assert.deepEqual(parsed.tests.map((t) => [t.file ?? t.className, t.name, t.status]), [["test/x.test.ts", "renders xml", "passed"]]);
  const cdataFailure = `<testsuite tests="1"><testcase classname="test/x.test.ts" name="adds"><failure/></testcase><system-out><![CDATA[<testcase name="ghost"><failure/></testcase>]]></system-out></testsuite>`;
  assert.deepEqual(parseJUnitReport(cdataFailure, "/repo")?.tests.map((t) => [t.name, t.status]), [["adds", "failed"]]);
});
