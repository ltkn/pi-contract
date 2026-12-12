/**
 * A repository's gate commands, detected from its own manifests — one
 * stack per detected toolchain, never a precedence-merged singleton:
 * a hybrid repo (FastAPI + React, Go + Node) runs every stack it declares,
 * and the fail-before proof for a test file uses the stack that owns it.
 * Config in `.pi/contract/config.json` (`commands`) overrides detection
 * per key. Detection only ever names commands the project itself declares
 * (scripts, wrappers, evidenced runners) — a manifest's mere presence is
 * not evidence its favourite runner is installed.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface StackCommands {
  format?: string;
  build?: string;
  test?: string;
  lint?: string;
}

export type CommandOverrides = Partial<Record<keyof StackCommands, string | null>>;

export interface DetectedStack {
  /** Toolchain identity, used to attribute test files to their stack (`node`, `cargo`, `python`, `go`, `maven`, `gradle`, `dotnet`, `swift`, `make`, or a subpackage path). */
  kind: string;
  /** Human label for gate narration (the subpackage path, else the kind). */
  label: string;
  commands: StackCommands;
}

function readJson(file: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** A usable script: present, and not the scaffold placeholder npm ships (`echo "Error: no test specified" && exit 1`). */
function usableScript(scripts: Record<string, unknown>, name: string): boolean {
  const value = scripts[name];
  return typeof value === "string" && !/no test specified/.test(value);
}

function scriptOf(dir: string, name: string): string | undefined {
  const scripts = (readJson(path.join(dir, "package.json"))?.scripts ?? {}) as Record<string, unknown>;
  return usableScript(scripts, name) ? String(scripts[name]) : undefined;
}

function scriptCommand(cwd: string, names: string[]): string | undefined {
  for (const name of names) {
    const body = scriptOf(cwd, name);
    if (!body) continue;
    // One-shot normalization for auto-detected scripts only (user overrides
    // pass through untouched): runners whose bare/script form watches by
    // default would hang the gate for a full timeout per run. `CI=true` in
    // the gate env covers the rest.
    let suffix = "";
    if (/\bvitest\b/.test(body) && !/\brun\b/.test(body) && !/--run\b/.test(body)) suffix = " -- run";
    else if (/\bng\s+test\b/.test(body) && !/--watch=false/.test(body)) suffix = " -- --watch=false";
    else if (/\bkarma\s+start\b/.test(body) && !/--single-run/.test(body)) suffix = " -- --single-run";
    else if (/--watch(All)?\b(?!false)/.test(body) && !/--watch=false|--watchAll=false/.test(body)) suffix = " -- --watch=false";
    return `npm run ${name}${suffix}`;
  }
  return undefined;
}

function subpackageRels(cwd: string): string[] {
  const out = new Set<string>();
  const add = (rel: string): void => {
    if (fs.existsSync(path.join(cwd, rel, "package.json"))) out.add(rel);
  };
  for (const base of ["apps", "packages"]) {
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(path.join(cwd, base)).sort();
    } catch {
      continue;
    }
    for (const name of entries) {
      if (name !== "node_modules") add(`${base}/${name}`);
    }
  }
  // Declared workspace globs ("libs/*", explicit paths) are subpackages too.
  const declared = readJson(path.join(cwd, "package.json"))?.workspaces;
  const patterns = Array.isArray(declared) ? declared : typeof declared === "object" && declared !== null ? (declared as { packages?: unknown }).packages : undefined;
  if (Array.isArray(patterns)) {
    for (const pat of patterns) {
      if (typeof pat !== "string") continue;
      if (pat.endsWith("/*")) {
        const base = pat.slice(0, -2);
        try {
          for (const name of fs.readdirSync(path.join(cwd, base)).sort()) {
            if (name !== "node_modules") add(`${base}/${name}`);
          }
        } catch {
          /* declared but absent */
        }
      } else if (!pat.includes("*")) add(pat);
    }
  }
  // Undisdeclared top-level subpackages (`web/`, `api/`) — one level only;
  // today's `apps/*+"/packages/*"` lists missed the most common monorepo
  // shape there is.
  try {
    for (const name of fs.readdirSync(cwd).sort()) {
      if (name === "node_modules" || name.startsWith(".")) continue;
      try {
        if (fs.statSync(path.join(cwd, name)).isDirectory()) add(name);
      } catch {
        /* raced */
      }
    }
  } catch {
    /* unreadable root */
  }
  return [...out].sort();
}

function workspaceCommand(cwd: string, script: string): string {
  const has = (file: string) => fs.existsSync(path.join(cwd, file));
  if (has("pnpm-lock.yaml")) return `pnpm -r run ${script}`;
  if (has("yarn.lock")) return `yarn workspaces run ${script}`;
  if (has("bun.lockb") || has("bun.lock")) return `bun run --filter '*' ${script}`;
  return `npm run ${script} --workspaces --if-present`;
}

/* ============================ Python evidence ============================ */

const PY_SKIP_DIRS = new Set([".venv", "venv", "env", "node_modules", ".git", "__pycache__", ".tox", "build", "dist", ".mypy_cache", ".pytest_cache"]);

/** Bounded discovery: any `test_*.py`/`*_test.py` within a few levels (fixed-dir lists missed nested layouts). */
function findPythonTests(cwd: string): boolean {
  let visited = 0;
  const walk = (dir: string, depth: number): boolean => {
    if (depth > 4 || visited > 1500) return false;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    visited++;
    for (const e of entries) {
      if (e.isFile() && (/^test_.*\.py$/.test(e.name) || /_test\.py$/.test(e.name))) return true;
    }
    for (const e of entries) {
      if (e.isDirectory() && !PY_SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) {
        if (walk(path.join(dir, e.name), depth + 1)) return true;
      }
    }
    return false;
  };
  return walk(cwd, 0);
}

function textMentions(file: string, needle: RegExp): boolean {
  try {
    return needle.test(fs.readFileSync(file, "utf8"));
  } catch {
    return false;
  }
}

/** The interpreter inside the project's own venv when one stands in the tree (or in Poetry's cache): gate copies mirror it, so its packages are the project's, unlike the host interpreter's. */
function pythonInterpreter(cwd: string): string | undefined {
  const has = (file: string) => fs.existsSync(path.join(cwd, file));
  const candidates = [
    ".venv/bin/python", "venv/bin/python", "env/bin/python",
    ".venv/Scripts/python.exe", "venv/Scripts/python.exe", "env/Scripts/python.exe",
  ];
  for (const rel of candidates) if (has(rel)) return rel;
  // Poetry's default out-of-project venv: <name>-<hash> under its cache.
  const project = path.basename(cwd).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const roots = [
    ...(process.env.POETRY_VIRTUALENVS_PATH ? [process.env.POETRY_VIRTUALENVS_PATH] : []),
    path.join(os.homedir(), ".cache", "pypoetry", "virtualenvs"),
    path.join(os.homedir(), "Library", "Caches", "pypoetry", "virtualenvs"),
  ];
  for (const root of roots) {
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(root).sort();
    } catch {
      continue;
    }
    for (const name of entries) {
      if (project && !name.toLowerCase().startsWith(`${project}-`)) continue;
      for (const rel of ["bin/python", "Scripts/python.exe"]) {
        const abs = path.join(root, name, rel);
        if (fs.existsSync(abs)) return abs;
      }
    }
  }
  return undefined;
}

/** pytest is the runner only when something evidences it; `pyproject.toml` alone evidences nothing (unittest projects carry one too). */
function pytestEvidenced(cwd: string, interpreter: string | undefined): boolean {
  const has = (file: string) => fs.existsSync(path.join(cwd, file));
  if (has("pytest.ini") || has("conftest.py")) return true;
  for (const file of ["pyproject.toml", "setup.cfg", "setup.py", "tox.ini", "Pipfile"]) {
    if (textMentions(path.join(cwd, file), /pytest/i)) return true;
  }
  let rootEntries: string[] = [];
  try {
    rootEntries = fs.readdirSync(cwd);
  } catch {
    /* unreadable */
  }
  for (const name of rootEntries) {
    if (/^requirements.*\.txt$/i.test(name) && textMentions(path.join(cwd, name), /pytest/i)) return true;
  }
  if (interpreter) {
    const abs = path.resolve(cwd, interpreter);
    const venvRoot = path.dirname(path.dirname(abs));
    if (fs.existsSync(path.join(venvRoot, "bin", "pytest")) || fs.existsSync(path.join(venvRoot, "Scripts", "pytest.exe"))) return true;
    try {
      for (const lib of fs.readdirSync(path.join(venvRoot, "lib"))) {
        if (fs.existsSync(path.join(venvRoot, "lib", lib, "site-packages", "pytest"))) return true;
      }
    } catch {
      /* not a standard layout */
    }
  }
  return false;
}

function pythonTestCommand(cwd: string): string | undefined {
  const has = (file: string) => fs.existsSync(path.join(cwd, file));
  let rootEntries: string[] = [];
  try {
    rootEntries = fs.readdirSync(cwd);
  } catch {
    /* unreadable */
  }
  const manifests = ["pyproject.toml", "setup.cfg", "setup.py", "pytest.ini", "tox.ini", "Pipfile"].some(has) || rootEntries.some((n) => /^requirements.*\.txt$/i.test(n));
  const interpreter = pythonInterpreter(cwd);
  const py = interpreter ?? "python3";
  if (pytestEvidenced(cwd, interpreter)) return `${py} -m pytest -q`;
  if (manifests || findPythonTests(cwd)) return `${py} -m unittest discover`;
  return undefined;
}

/* ============================ Go workspace ============================ */

/** Module directories a `go.work` declares (`use` lines and blocks), relative to the workspace root. */
function goWorkModules(cwd: string): string[] {
  let text = "";
  try {
    text = fs.readFileSync(path.join(cwd, "go.work"), "utf8");
  } catch {
    return [];
  }
  const out: string[] = [];
  const add = (raw: string): void => {
    const rel = raw.replace(/^"|"$/g, "").replace(/^\.\//, "");
    if (rel) out.push(rel);
  };
  for (const m of text.matchAll(/^\s*use\s+(\S+)\s*$/gm)) add(m[1]);
  for (const m of text.matchAll(/^\s*use\s*\(([\s\S]*?)\)/gm)) {
    for (const line of m[1].split("\n")) {
      const word = line.trim().split(/\s+/)[0];
      if (word && !word.startsWith("//") && !word.startsWith("(")) add(word);
    }
  }
  return [...new Set(out)];
}

/**
 * Detect a repository's stacks. `changedPaths` (repo-relative) makes a
 * monorepo root without its own suite pick the subpackage(s) the change
 * actually touches; a root declaring `workspaces` always gets the
 * workspace-wide command (chosen by lockfile), which covers every
 * subpackage with the script. With no changed paths and no workspaces
 * declaration, every subpackage with a usable script is a stack.
 * Overrides: `null` removes a key everywhere; a string replaces it on the
 * first stack that defines it (or the first stack).
 */
export function detectStacks(cwd: string, overrides: CommandOverrides = {}, changedPaths: readonly string[] = []): DetectedStack[] {
  const stacks: DetectedStack[] = [];
  const has = (file: string) => fs.existsSync(path.join(cwd, file));
  const push = (kind: string, label: string, commands: StackCommands): void => {
    if (Object.values(commands).some(Boolean)) stacks.push({ kind, label, commands });
  };

  const subs = subpackageRels(cwd);
  const rootPkg = readJson(path.join(cwd, "package.json"));
  const rootDeclaresWorkspaces = rootPkg?.workspaces !== undefined;

  if (has("package.json")) {
    const commands: StackCommands = {
      format: scriptCommand(cwd, ["format"]),
      build: scriptCommand(cwd, ["build"]),
      test: scriptCommand(cwd, ["test"]),
      lint: scriptCommand(cwd, ["lint"]),
    };
    if (rootDeclaresWorkspaces) {
      for (const key of ["format", "build", "test", "lint"] as const) {
        if (commands[key]) continue;
        const anySub = subs.some((rel) => scriptOf(path.join(cwd, rel), key));
        // Only when some scanned subpackage actually declares the script: a
        // workspace-wide command matching nothing exits 0 having run no tests.
        if (anySub) commands[key] = workspaceCommand(cwd, key);
      }
    }
    push("node", "node", commands);
  }

  if (!rootDeclaresWorkspaces) {
    const selected = subs.filter((rel) => changedPaths.some((p) => p === rel || p.startsWith(`${rel}/`)));
    const candidates = selected.length > 0 ? selected : subs;
    for (const rel of candidates) {
      const commands: StackCommands = {};
      for (const key of ["format", "build", "test", "lint"] as const) {
        if (scriptOf(path.join(cwd, rel), key)) commands[key] = `npm --prefix ${rel} run ${key}`;
      }
      push("node", rel, commands);
    }
  }

  if (has("Cargo.toml")) {
    push("cargo", "cargo", { build: "cargo build", test: "cargo test" });
  }
  if (has("pom.xml")) {
    // Wrapper-aware, like Gradle: a committed ./mvnw is the project's Maven.
    const mvn = has("mvnw") ? "./mvnw" : "mvn";
    push("maven", "maven", { build: `${mvn} -q -DskipTests compile`, test: `${mvn} test` });
  }
  if (has("build.gradle") || has("build.gradle.kts")) {
    const gradle = has("gradlew") ? "./gradlew" : "gradle";
    push("gradle", "gradle", { build: `${gradle} build -x test`, test: `${gradle} test` });
  }
  const pyTest = pythonTestCommand(cwd);
  if (pyTest) push("python", "python", { test: pyTest });
  if (has("go.work")) {
    const modules = goWorkModules(cwd).filter((rel) => fs.existsSync(path.join(cwd, rel, "go.mod")));
    for (const rel of modules) {
      const prefix = rel === "." ? "" : `cd ${rel} && `;
      push("go", rel === "." ? "go" : rel, { build: `${prefix}go build ./...`, test: `${prefix}go test ./...` });
    }
  }
  if (stacks.every((s) => s.kind !== "go") && has("go.mod")) {
    push("go", "go", { build: "go build ./...", test: "go test ./..." });
  }
  let rootEntries: string[] = [];
  try {
    rootEntries = fs.readdirSync(cwd);
  } catch {
    /* unreadable */
  }
  if (rootEntries.some((n) => n.endsWith(".csproj") || n.endsWith(".sln"))) {
    push("dotnet", "dotnet", { build: "dotnet build", test: "dotnet test" });
  }
  if (has("Package.swift")) {
    // SwiftPM sandboxes manifest compilation itself; --disable-sandbox
    // keeps our outer sandbox the only nest (swift build/test inside a
    // sandbox otherwise dies on the nested sandbox-exec).
    push("swift", "swift", { build: "swift build --disable-sandbox", test: "swift test --disable-sandbox" });
  }
  if (has("Makefile")) {
    // Make stays the filler it always was: targets for keys no detected
    // stack provides, so a convenience Makefile wrapping npm never runs
    // the same suite twice.
    let makefile = "";
    try {
      makefile = fs.readFileSync(path.join(cwd, "Makefile"), "utf8");
    } catch {
      /* unreadable Makefile: no targets */
    }
    const provided = new Set(stacks.flatMap((s) => (Object.entries(s.commands) as [keyof StackCommands, string | undefined][]).filter(([, v]) => v).map(([k]) => k)));
    const commands: StackCommands = {};
    for (const key of ["build", "test", "lint", "format"] as const) {
      if (!provided.has(key) && new RegExp(`^${key}:`, "m").test(makefile)) commands[key] = `make ${key}`;
    }
    push("make", "make", commands);
  }

  for (const key of ["format", "build", "test", "lint"] as const) {
    const override = overrides[key];
    if (override === null) {
      for (const s of stacks) delete s.commands[key];
    } else if (override !== undefined) {
      const target = stacks.find((s) => s.commands[key]) ?? stacks[0];
      if (target) target.commands[key] = override;
      else stacks.push({ kind: "override", label: "override", commands: { [key]: override } });
    }
  }
  return stacks.filter((s) => Object.values(s.commands).some(Boolean));
}
