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
import path from "node:path";
import { adapterGlobMatches, type Adapter, type AdapterReport } from "./adapter.ts";
import { PYTHON_VENV_DIRS, isVenvDir, poetryVenvRootFor, shellQuote, venvRootRels } from "./git.ts";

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
  /** Adapter-declared test globs for this stack; absent on the legacy starter path. */
  tests?: string[];
  /** Adapter-declared structured report emitted by this stack's test command. */
  report?: AdapterReport;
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

function scriptCommand(cwd: string, names: string[], pm: PmInfo): string | undefined {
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
    return `${pm.pm} run ${name}${suffix}`;
  }
  return undefined;
}

/* ============================ package manager ============================ */

export type PmKind = "npm" | "pnpm" | "yarn" | "bun";
export interface PmInfo {
  pm: PmKind;
  /** Yarn Berry dialect (lockfile `__metadata:` / pin ≥2), never guessed from yarn.lock alone. */
  berry: boolean;
}

/** The `packageManager` pin, when the project declares one — it outranks every lockfile (a stale pnpm-lock must not outvote a Bun pin). */
function pmFromPin(dir: string): PmInfo | undefined {
  const v = readJson(path.join(dir, "package.json"))?.packageManager;
  const m = typeof v === "string" ? /^([a-z]+)@(\d+)/.exec(v) : null;
  if (!m) return undefined;
  if (m[1] === "yarn") return { pm: "yarn", berry: Number(m[2]) >= 2 };
  if (m[1] === "npm" || m[1] === "pnpm" || m[1] === "bun") return { pm: m[1], berry: false };
  return undefined;
}

/** Lockfile dialect in one directory (Berry from the lockfile header, a `.yarnrc.yml`, never presence alone). */
function pmFromLockfile(dir: string): PmInfo | undefined {
  const has = (f: string) => fs.existsSync(path.join(dir, f));
  // A pnpm-workspace.yaml is pnpm evidence even before any lockfile lands
  // (a pure-pnpm repo may declare its workspaces nowhere else).
  if (has("pnpm-workspace.yaml") || has("pnpm-lock.yaml")) return { pm: "pnpm", berry: false };
  if (has("yarn.lock")) {
    let berry = has(".yarnrc.yml");
    if (!berry) {
      try {
        berry = fs.readFileSync(path.join(dir, "yarn.lock"), "utf8").slice(0, 1024).includes("__metadata:");
      } catch {
        /* unreadable lockfile: Classic spelling */
      }
    }
    return { pm: "yarn", berry };
  }
  if (has("bun.lockb") || has("bun.lock")) return { pm: "bun", berry: false };
  if (has("package-lock.json")) return { pm: "npm", berry: false };
  return undefined;
}

/** The one PM derivation for a project directory: its own pin, its own lockfile, then the root's (a workspace member inherits the workspace PM), else npm. */
export function resolvePm(dirAbs: string, rootAbs: string): PmInfo {
  const own = pmFromPin(dirAbs) ?? pmFromLockfile(dirAbs);
  if (own) return own;
  if (dirAbs !== rootAbs) {
    const root = pmFromPin(rootAbs) ?? pmFromLockfile(rootAbs);
    if (root) return root;
  }
  return { pm: "npm", berry: false };
}

/**
 * Quote a path interpolated into a generated command when it is not
 * plain-shell-safe. The one quoting seam for command construction: an
 * unquoted spaced/`;`-named subpackage dir broke (or injected into)
 * every gate command built from it, while quoting everything would
 * churn every ordinary command string. Safe spellings pass through
 * byte-identical; anything else is single-quoted.
 */
function quotePath(p: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(p) && !p.startsWith("-") ? p : shellQuote(p);
}

/** Run a script in a subpackage directory with its own PM's prefix spelling. */
function pmPrefixRun(pm: PmInfo, rel: string, script: string): string {
  const quoted = quotePath(rel);
  switch (pm.pm) {
    case "pnpm":
      return `pnpm --dir ${quoted} run ${script}`;
    case "yarn":
      return `yarn --cwd ${quoted} run ${script}`;
    case "bun":
      return `bun --cwd ${quoted} run ${script}`;
    default:
      return `npm --prefix ${quoted} run ${script}`;
  }
}

/**
 * A committed wrapper (gradlew/mvnw) named only when it can execute:
 * regular file + exec bit gets `./name`; a Windows-committed 644 clone
 * is invoked through bash (both wrappers are shell scripts) instead of
 * dying permission-denied on every gate run.
 */
function wrapperFor(dirAbs: string, name: string, fallback: string): string {
  try {
    const st = fs.statSync(path.join(dirAbs, name));
    if (!st.isFile()) return fallback;
    return (st.mode & 0o111) !== 0 ? `./${name}` : `bash ./${name}`;
  } catch {
    return fallback;
  }
}

/* ============================ project-root walk ============================ */

/** Bounded walk (depth ≤ 4) enumerating every project-root marker in the tree — the one discovery Go's nested modules already had, generalised: Tauri's `src-tauri/Cargo.toml`, `services/api/package.json`, nested `pom.xml`/`*.sln`/`Package.swift` are projects wherever they sit, not only at the repo root. */
const PROJECT_MARKERS = ["package.json", "Cargo.toml", "pom.xml", "build.gradle", "build.gradle.kts", "Package.swift", "go.mod", "manage.py", "pyproject.toml", "setup.py", "setup.cfg", "Pipfile", "pytest.ini", "tox.ini", "conftest.py"];

function dirHasProjectMarker(absDir: string): boolean {
  try {
    return fs
      .readdirSync(absDir)
      .some((n) => PROJECT_MARKERS.includes(n) || n.endsWith(".sln") || n.endsWith(".csproj") || /^requirements.*\.txt$/i.test(n));
  } catch {
    return false;
  }
}

/** Set when a bounded discovery walk stopped at its cap: the gate names it rather than silently judging a partial stack set. Detection is synchronous, so one module flag per detectStacksEx call is safe. */
let discoveryTruncatedFlag = false;

function projectDirs(cwd: string): string[] {
  const skip = new Set(["node_modules", ".git", "vendor", "target", "__pycache__", ".tox", "build", "dist", ".build", "Pods"]);
  const out: string[] = [];
  let visited = 0;
  const walk = (dir: string, rel: string, depth: number): void => {
    if (visited > 1200) {
      discoveryTruncatedFlag = true;
      return;
    }
    if (depth > 4) return;
    visited++;
    if (dirHasProjectMarker(dir)) out.push(rel);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith(".") || skip.has(e.name)) continue;
      const full = path.join(dir, e.name);
      let isDir = false;
      try {
        isDir = fs.statSync(full).isDirectory();
      } catch {
        continue;
      }
      if (!isDir) continue;
      // An `env`/`venv` directory is a Python environment only when its
      // pyvenv.cfg marks it: a source package named env is a project.
      if ((PYTHON_VENV_DIRS as readonly string[]).includes(e.name) && isVenvDir(full)) continue;
      walk(full, rel ? `${rel}/${e.name}` : e.name, depth + 1);
    }
  };
  walk(cwd, "", 0);
  return out.sort((a, b) => (a === "" ? -1 : b === "" ? 1 : a.split("/").length - b.split("/").length || a.localeCompare(b)));
}

/**
 * Project candidates for a change: the roots the change touches, else
 * all of them (a change at no project root — shared config — runs every
 * stack). The repo root (`""`) is always kept: root stacks are
 * workspace-shaped and cover their members.
 */
function selectProjectDirs(cands: readonly string[], changedPaths: readonly string[]): string[] {
  const hit = cands.filter((rel) => rel !== "" && changedPaths.some((p) => p === rel || p.startsWith(`${rel}/`)));
  if (hit.length === 0) return [...cands];
  return cands.filter((rel) => rel === "" || hit.includes(rel));
}

/** Workspace glob patterns declared at the root: package.json `workspaces` (array or `{packages}`) plus pnpm-workspace.yaml `packages:`. */
export function workspacePatterns(cwd: string): string[] {
  const out: string[] = [];
  const declared = readJson(path.join(cwd, "package.json"))?.workspaces;
  const patterns = Array.isArray(declared) ? declared : typeof declared === "object" && declared !== null ? (declared as { packages?: unknown }).packages : undefined;
  if (Array.isArray(patterns)) for (const p of patterns) if (typeof p === "string") out.push(p);
  try {
    const yaml = fs.readFileSync(path.join(cwd, "pnpm-workspace.yaml"), "utf8");
    let inPackages = false;
    for (const line of yaml.split("\n")) {
      if (/^packages:\s*$/.test(line)) {
        inPackages = true;
        continue;
      }
      if (!inPackages) continue;
      const item = /^\s+-\s*(\S+)\s*$/.exec(line);
      if (item) out.push(item[1].replace(/^['"]|['"]$/g, ""));
      else if (/^\S/.test(line)) inPackages = false;
    }
  } catch {
    /* no pnpm workspace file */
  }
  return out;
}

/** Expand simple `{a,b}` alternations in a workspace glob (the usual declaration shape). */
function expandBraces(pattern: string): string[] {
  const m = /\{([^{}]*)\}/.exec(pattern);
  if (!m) return [pattern];
  const out: string[] = [];
  for (const option of m[1].split(",")) out.push(...expandBraces(pattern.slice(0, m.index) + option + pattern.slice(m.index + m[0].length)));
  return out;
}

/** Whether the declared workspace patterns cover a package directory (`!` excludes, applied in order). */
function workspaceCoversDir(patterns: readonly string[], rel: string): boolean {
  let covered = false;
  for (const raw of patterns) {
    const negated = raw.startsWith("!");
    const body = (negated ? raw.slice(1) : raw).replace(/^\.\//, "").replace(/\/+$/, "");
    if (!body) continue;
    if (expandBraces(body).some((pattern) => adapterGlobMatches(pattern, rel))) covered = !negated;
  }
  return covered;
}

/**
 * The workspace-wide run for one script, in the resolved PM's dialect.
 * Berry scopes `foreach` to exactly the workspaces declaring the script
 * (`--include` per package name): an unscoped foreach run fails on the
 * first workspace lacking it. Yarn Classic has no skip-missing form at
 * all — callers fall back to per-package stacks for it instead of
 * naming this string.
 */
function workspaceCommand(cwd: string, script: string, pm: PmInfo, berryIncludes: readonly string[] = []): string {
  void cwd;
  if (pm.pm === "pnpm") return `pnpm -r run ${script}`;
  if (pm.pm === "yarn") {
    if (!pm.berry) return `yarn workspaces run ${script}`;
    const inc = berryIncludes.map((n) => ` --include ${shellQuote(n)}`).join("");
    return `yarn workspaces foreach${inc} run ${script}`;
  }
  if (pm.pm === "bun") return `bun run --filter '*' ${script}`;
  return `npm run ${script} --workspaces --if-present`;
}

/* ============================ Python evidence ============================ */

const PY_SKIP_DIRS = new Set<string>(["node_modules", ".git", "__pycache__", ".tox", "build", "dist", ".mypy_cache", ".pytest_cache"]);

/**
 * Bounded tree walk (the one discovery walk): `visit` sees each file's
 * repo-relative path; returns the first matching rel path ("" for a
 * root-level hit), or undefined. Breadth by directory order as listed.
 */
function treeFindRel(cwd: string, visit: (rel: string, name: string) => boolean): string | undefined {
  let visited = 0;
  const walk = (dir: string, rel: string, depth: number): string | null => {
    if (visited > 1500) {
      discoveryTruncatedFlag = true;
      return null;
    }
    if (depth > 4) return null;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    visited++;
    for (const e of entries) {
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (e.isFile() && visit(child, e.name)) return child;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith(".")) continue;
      const full = path.join(dir, e.name);
      if ((PYTHON_VENV_DIRS as readonly string[]).includes(e.name) && isVenvDir(full)) continue;
      if (PY_SKIP_DIRS.has(e.name)) continue;
      const hit = walk(full, rel ? `${rel}/${e.name}` : e.name, depth + 1);
      if (hit !== null) return hit;
    }
    return null;
  };
  return walk(cwd, "", 0) ?? undefined;
}

function treeHasFile(cwd: string, visit: (rel: string, name: string) => boolean): boolean {
  return treeFindRel(cwd, visit) !== undefined;
}

/** Bounded discovery: any `test_*.py`/`*_test.py`/`tests.py` (Django's canonical module) within a few levels (fixed-dir lists missed nested layouts). */
function findPythonTests(cwd: string): boolean {
  return treeHasFile(cwd, (_rel, name) => /^test_.*\.py$/.test(name) || /_test\.py$/.test(name) || /^tests?\.py$/.test(name));
}

function textMentions(file: string, needle: RegExp): boolean {
  try {
    return needle.test(fs.readFileSync(file, "utf8"));
  } catch {
    return false;
  }
}

/**
 * The interpreter inside the project's own venv when one stands in the
 * tree — relative, from the one venv inventory gate copies mirror per
 * entry. An out-of-tree Poetry-cache interpreter is named only as the
 * logical `.venv` (below): copies mirror it in under that name per
 * entry, so prefix resolution stays in the copy; the cache path itself
 * is never a gate command.
 */
function pythonInterpreterAt(cwd: string, dirRel: string): string | undefined {
  for (const dir of PYTHON_VENV_DIRS) {
    const venvDir = dirRel ? `${dirRel}/${dir}` : dir;
    // A real venv carries pyvenv.cfg — the same marker copy mirroring
    // requires, so selection never names an interpreter no copy carries.
    if (!fs.existsSync(path.join(cwd, venvDir, "pyvenv.cfg"))) continue;
    // Name canonically, exactly as enumeration/mirroring do: a direct
    // leaf symlink (`.venv -> shared/.venv`) is carried in copies under
    // its real-relative path, so the logical name here would exec a
    // path no copy contains. Outside-root targets keep the logical name.
    let namedDir = venvDir;
    try {
      const rootReal = fs.realpathSync(cwd);
      const rel = path.relative(rootReal, fs.realpathSync(path.join(cwd, venvDir)));
      if (rel && rel !== ".." && !rel.startsWith(`..${path.sep}`)) namedDir = rel.split(path.sep).join("/");
    } catch {
      /* keep the logical name */
    }
    for (const rel of [`${namedDir}/bin/python`, `${namedDir}/Scripts/python.exe`]) {
      if (fs.existsSync(path.join(cwd, rel))) return rel;
    }
  }
  return undefined;
}

/**
 * The interpreter for the Python project at `dirRel`: its own venv, its
 * Poetry cache venv under the logical `.venv` name copies mirror it in
 * as, the nearest venv at or above it, else the shallowest nested venv
 * at/under it. Resolution and evidence stay inside the project — a
 * nested backend/ project previously inherited a root unittest command
 * (or a system python3 with neither pytest nor project deps).
 */
function pythonInterpreterFor(cwd: string, dirRel: string): string | undefined {
  const at = pythonInterpreterAt(cwd, dirRel);
  if (at) return at;
  const dirAbs = dirRel ? path.join(cwd, dirRel) : cwd;
  try {
    const pyproject = path.join(dirAbs, "pyproject.toml");
    if (fs.existsSync(pyproject) && /\[tool\.poetry[\].]/.test(fs.readFileSync(pyproject, "utf8")) && poetryVenvRootFor(dirAbs)) {
      return dirRel ? `${dirRel}/.venv/bin/python` : ".venv/bin/python";
    }
  } catch {
    /* unreadable manifest: fall through */
  }
  let dir = dirRel;
  while (dir) {
    const parent = path.posix.dirname(dir);
    const hit = pythonInterpreterAt(cwd, parent === "." ? "" : parent);
    if (hit) return hit;
    dir = parent === "." ? "" : parent;
  }
  const nested = venvRootRels(cwd)
    .filter((r) => !dirRel || r === dirRel || r.startsWith(`${dirRel}/`))
    .sort((a, b) => a.split("/").length - b.split("/").length);
  for (const rel of nested) {
    for (const cand of [`${rel}/bin/python`, `${rel}/Scripts/python.exe`]) {
      if (fs.existsSync(path.join(cwd, cand))) return cand;
    }
  }
  return undefined;
}

function venvHasPytest(venvRoot: string): boolean {
  if (fs.existsSync(path.join(venvRoot, "bin", "pytest")) || fs.existsSync(path.join(venvRoot, "Scripts", "pytest.exe"))) return true;
  try {
    for (const lib of fs.readdirSync(path.join(venvRoot, "lib"))) {
      if (fs.existsSync(path.join(venvRoot, "lib", lib, "site-packages", "pytest"))) return true;
    }
  } catch {
    /* not a standard layout */
  }
  return false;
}

/** pytest is the runner only when something evidences it *in this project*; `pyproject.toml` alone evidences nothing (unittest projects carry one too). Evidence is searched over the project's bounded subtree — a `conftest.py` under `tests/` is the common shape a root-only check missed. */
function pytestEvidencedAt(cwd: string, dirRel: string, interpreter: string | undefined): boolean {
  const dirAbs = dirRel ? path.join(cwd, dirRel) : cwd;
  const has = (file: string) => fs.existsSync(path.join(dirAbs, file));
  if (has("pytest.ini") || has("conftest.py")) return true;
  if (treeHasFile(dirAbs, (_rel, name) => name === "conftest.py")) return true;
  for (const file of ["pyproject.toml", "setup.cfg", "setup.py", "tox.ini", "Pipfile"]) {
    if (textMentions(path.join(dirAbs, file), /pytest/i)) return true;
  }
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(dirAbs);
  } catch {
    /* unreadable */
  }
  for (const name of entries) {
    if (/^requirements.*\.txt$/i.test(name) && textMentions(path.join(dirAbs, name), /pytest/i)) return true;
  }
  const venvRoot = interpreter ? path.dirname(path.dirname(path.resolve(cwd, interpreter))) : poetryVenvRootFor(dirAbs);
  if (venvRoot && venvHasPytest(venvRoot)) return true;
  return false;
}

/**
 * The test command for the Python project at `dirRel`, run with cwd =
 * the project dir (the `cd <rel> &&` prefix, Go's precedent): its own
 * interpreter relative to that dir, its own evidence. Django's runner
 * is `manage.py test` from the project dir; unittest discovery runs
 * there too instead of from a repo root that finds no Django tests.
 */
function pythonTestCommandAt(cwd: string, dirRel: string): string | undefined {
  const dirAbs = dirRel ? path.join(cwd, dirRel) : cwd;
  const has = (file: string) => fs.existsSync(path.join(dirAbs, file));
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(dirAbs);
  } catch {
    /* unreadable */
  }
  const manifests =
    ["pyproject.toml", "setup.cfg", "setup.py", "pytest.ini", "tox.ini", "Pipfile", "manage.py", "conftest.py"].some(has) ||
    entries.some((n) => /^requirements.*\.txt$/i.test(n));
  const interpreter = pythonInterpreterFor(cwd, dirRel);
  const pyFull = interpreter ?? "python3";
  const py = dirRel && interpreter ? path.posix.relative(dirRel, interpreter) || pyFull : pyFull;
  const prefix = dirRel ? `cd ${quotePath(dirRel)} && ` : "";
  if (pytestEvidencedAt(cwd, dirRel, interpreter)) return `${prefix}${quotePath(py)} -m pytest -q`;
  if (has("manage.py")) return `${prefix}${quotePath(py)} manage.py test`;
  if (manifests || findPythonTests(dirAbs)) return `${prefix}${quotePath(py)} -m unittest discover`;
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
 * Module directories when no `go.work` declares them (the usual case —
 * go.work is local state most repos never commit): every `go.mod`
 * within a bounded walk, root first. Root-only discovery detected zero
 * stacks for the canonical multi-module layout.
 */
function nestedGoModules(cwd: string): string[] {
  const out: string[] = [];
  let visited = 0;
  const walk = (dir: string, rel: string, depth: number): void => {
    if (visited > 800) {
      discoveryTruncatedFlag = true;
      return;
    }
    if (depth > 3) return;
    if (fs.existsSync(path.join(dir, "go.mod"))) out.push(rel === "" ? "." : rel);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    visited++;
    for (const e of entries) {
      if (e.isDirectory() && e.name !== "vendor" && e.name !== "node_modules" && !e.name.startsWith(".")) {
        walk(path.join(dir, e.name), rel ? `${rel}/${e.name}` : e.name, depth + 1);
      }
    }
  };
  walk(cwd, "", 0);
  return out.sort((a, b) => (a === "." ? -1 : b === "." ? 1 : a.localeCompare(b)));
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
/** detectStacks plus whether any bounded discovery walk hit its cap (an undiscovered subpackage's tests then never run — the gate must name it, not pass silently). */
export function detectStacksEx(cwd: string, overrides: CommandOverrides = {}, changedPaths: readonly string[] = [], adapter?: Adapter): { stacks: DetectedStack[]; truncated: boolean } {
  discoveryTruncatedFlag = false;
  const stacks = detectStacks(cwd, overrides, changedPaths, adapter);
  return { stacks, truncated: discoveryTruncatedFlag };
}

function applyOverrides(stacks: DetectedStack[], overrides: CommandOverrides): void {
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
}

export function detectStacks(cwd: string, overrides: CommandOverrides = {}, changedPaths: readonly string[] = [], adapter?: Adapter): DetectedStack[] {
  const stacks: DetectedStack[] = [];
  if (adapter) {
    for (const declared of adapter.stacks) {
      stacks.push({
        kind: declared.kind,
        label: declared.label,
        commands: { ...declared.commands },
        ...(declared.tests ? { tests: declared.tests } : {}),
        ...(declared.report ? { report: declared.report } : {}),
      });
    }
    applyOverrides(stacks, overrides);
    return stacks.filter((s) => Object.values(s.commands).some(Boolean));
  }
  const has = (file: string) => fs.existsSync(path.join(cwd, file));
  const push = (kind: string, label: string, commands: StackCommands): void => {
    if (Object.values(commands).some(Boolean)) stacks.push({ kind, label, commands });
  };

  const wsPatterns = workspacePatterns(cwd);
  const rootDeclaresWorkspaces = wsPatterns.length > 0;
  const allDirs = projectDirs(cwd);
  const at = (rel: string, file: string): boolean => fs.existsSync(path.join(cwd, rel, file));
  const nodeDirs = allDirs.filter((rel) => at(rel, "package.json"));
  const pmRoot = resolvePm(cwd, cwd);
  const yarnClassicWorkspace = pmRoot.pm === "yarn" && !pmRoot.berry;
  // A workspace-wide command covers exactly the subpackages the declared
  // workspace patterns match — never every subpackage, and never an
  // unmatched directory (a package outside the globs never runs under the
  // workspace command; it keeps its own per-package stack below). Yarn
  // Classic has no skip-missing form (`workspaces run` fails on the
  // first package lacking the script), so it uses per-package stacks too.
  const workspaceCoversSubs = rootDeclaresWorkspaces && !yarnClassicWorkspace;
  const workspaceCovers = (rel: string): boolean => workspaceCoversSubs && workspaceCoversDir(wsPatterns, rel);
  const workspaceNodeDirs = nodeDirs.filter((rel) => rel !== "" && workspaceCovers(rel));
  const berryIncludesFor = (script: string): string[] =>
    workspaceNodeDirs
      .filter((rel) => scriptOf(path.join(cwd, rel), script))
      .map((rel) => readJson(path.join(cwd, rel, "package.json"))?.name)
      .filter((n): n is string => typeof n === "string" && n.length > 0);
  const fillFromWorkspace = (commands: StackCommands): void => {
    for (const key of ["format", "build", "test", "lint"] as const) {
      if (commands[key]) continue;
      const anySub = workspaceNodeDirs.some((rel) => scriptOf(path.join(cwd, rel), key));
      // Only when a covered subpackage actually declares the script: a
      // workspace-wide command matching nothing exits 0 having run no tests.
      if (anySub) commands[key] = workspaceCommand(cwd, key, pmRoot, berryIncludesFor(key));
    }
  };

  if (has("package.json")) {
    const commands: StackCommands = {
      format: scriptCommand(cwd, ["format"], pmRoot),
      build: scriptCommand(cwd, ["build"], pmRoot),
      test: scriptCommand(cwd, ["test"], pmRoot),
      lint: scriptCommand(cwd, ["lint"], pmRoot),
    };
    if (workspaceCoversSubs) fillFromWorkspace(commands);
    push("node", "node", commands);
  } else if (workspaceCoversSubs) {
    // A pure workspace root with no package.json of its own (pnpm's
    // canonical shape): the workspace-wide command is the root stack.
    const commands: StackCommands = {};
    fillFromWorkspace(commands);
    push("node", "node", commands);
  }

  {
    // Subpackages the workspace patterns do not cover (or every subpackage
    // without a usable workspace declaration / on Yarn Classic) keep their
    // own per-package stacks, selected by the paths the change touches: a
    // change touching only covered packages runs none of them.
    const unmatched = nodeDirs.filter((rel) => rel !== "" && !workspaceCovers(rel));
    const touched = unmatched.filter((rel) => changedPaths.some((p) => p === rel || p.startsWith(`${rel}/`)));
    const anyNodeTouched = nodeDirs.some((rel) => rel !== "" && changedPaths.some((p) => p === rel || p.startsWith(`${rel}/`)));
    const subs = touched.length > 0 ? touched : anyNodeTouched ? [] : unmatched;
    for (const rel of subs) {
      const pm = resolvePm(path.join(cwd, rel), cwd);
      const commands: StackCommands = {};
      for (const key of ["format", "build", "test", "lint"] as const) {
        if (scriptOf(path.join(cwd, rel), key)) commands[key] = pmPrefixRun(pm, rel, key);
      }
      push("node", rel, commands);
    }
  }

  const cdPrefix = (rel: string): string => (rel ? `cd ${quotePath(rel)} && ` : "");
  for (const rel of selectProjectDirs(allDirs.filter((r) => at(r, "Cargo.toml")), changedPaths)) {
    push("cargo", rel || "cargo", { build: `${cdPrefix(rel)}cargo build`, test: `${cdPrefix(rel)}cargo test` });
  }
  for (const rel of selectProjectDirs(allDirs.filter((r) => at(r, "pom.xml")), changedPaths)) {
    // Wrapper-aware, like Gradle: a committed ./mvnw is the project's Maven.
    const mvn = wrapperFor(path.join(cwd, rel), "mvnw", "mvn");
    push("maven", rel || "maven", { build: `${cdPrefix(rel)}${mvn} -q -DskipTests compile`, test: `${cdPrefix(rel)}${mvn} test` });
  }
  for (const rel of selectProjectDirs(allDirs.filter((r) => at(r, "build.gradle") || at(r, "build.gradle.kts")), changedPaths)) {
    const gradle = wrapperFor(path.join(cwd, rel), "gradlew", "gradle");
    push("gradle", rel || "gradle", { build: `${cdPrefix(rel)}${gradle} build -x test`, test: `${cdPrefix(rel)}${gradle} test` });
  }
  {
    // Python projects per directory, run from their own dir. The root
    // is a candidate when it carries its own Python manifest, or when
    // no nested project exists to cover the tree (the legacy bare-tests
    // repo) — a manifest-less root must not shadow a nested backend/
    // project with a root-level unittest discover.
    const pyManifestAt = (rel: string): boolean => {
      const a = path.join(cwd, rel);
      return (
        ["manage.py", "pyproject.toml", "setup.cfg", "setup.py", "Pipfile", "pytest.ini", "tox.ini", "conftest.py"].some((f) => fs.existsSync(path.join(a, f))) ||
        (() => {
          try {
            return fs.readdirSync(a).some((n) => /^requirements.*\.txt$/i.test(n));
          } catch {
            return false;
          }
        })()
      );
    };
    const strongPyManifestAt = (rel: string): boolean => {
      const a = path.join(cwd, rel);
      if (["manage.py", "pyproject.toml", "setup.cfg", "setup.py", "Pipfile", "pytest.ini", "tox.ini"].some((f) => fs.existsSync(path.join(a, f)))) return true;
      try {
        return fs.readdirSync(a).some((n) => /^requirements.*\.txt$/i.test(n));
      } catch {
        return false;
      }
    };
    // A conftest-only dir (`backend/tests/`) is evidence *for* the
    // project above it, not a project itself: hoist weak candidates to
    // the nearest ancestor carrying a strong manifest or a venv, so
    // pytest runs from the project root its imports resolve against.
    const hoistedPy = new Set<string>();
    for (const rel of allDirs.filter((r) => r !== "" && pyManifestAt(r))) {
      let chosen = rel;
      if (!strongPyManifestAt(rel)) {
        let dir = rel;
        while (dir !== "") {
          const parent = path.posix.dirname(dir);
          dir = parent === "." ? "" : parent;
          if (strongPyManifestAt(dir) || PYTHON_VENV_DIRS.some((d) => fs.existsSync(path.join(cwd, dir, d, "pyvenv.cfg")))) {
            chosen = dir;
            break;
          }
        }
      }
      hoistedPy.add(chosen);
    }
    const nestedPy = [...hoistedPy];
    const pyCands = [...nestedPy, ...(pyManifestAt("") || nestedPy.length === 0 ? [""] : [])];
    for (const rel of selectProjectDirs(pyCands, changedPaths)) {
      const cmd = pythonTestCommandAt(cwd, rel);
      if (cmd) push("python", rel || "python", { test: cmd });
    }
  }
  {
    // go.work-declared modules when declared; otherwise bounded
    // discovery of nested go.mod files (usually no go.work is committed).
    let modules = has("go.work") ? goWorkModules(cwd).filter((rel) => fs.existsSync(path.join(cwd, rel, "go.mod"))) : [];
    if (modules.length === 0) modules = nestedGoModules(cwd);
    for (const rel of modules) {
      const prefix = rel === "." ? "" : `cd ${quotePath(rel)} && `;
      push("go", rel === "." ? "go" : rel, { build: `${prefix}go build ./...`, test: `${prefix}go test ./...` });
    }
  }
  const dotnetDirs = allDirs.filter((r) => {
    try {
      return fs.readdirSync(path.join(cwd, r)).some((n) => n.endsWith(".csproj") || n.endsWith(".sln"));
    } catch {
      return false;
    }
  });
  for (const rel of selectProjectDirs(dotnetDirs, changedPaths)) {
    push("dotnet", rel || "dotnet", { build: `${cdPrefix(rel)}dotnet build`, test: `${cdPrefix(rel)}dotnet test` });
  }
  for (const rel of selectProjectDirs(allDirs.filter((r) => at(r, "Package.swift")), changedPaths)) {
    // SwiftPM sandboxes manifest compilation itself; with no outer
    // Contract sandbox that inner one is worth keeping, so plain
    // `swift build/test` (no --disable-sandbox) is the gate command.
    push("swift", rel || "swift", { build: `${cdPrefix(rel)}swift build`, test: `${cdPrefix(rel)}swift test` });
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

  applyOverrides(stacks, overrides);
  return stacks.filter((s) => Object.values(s.commands).some(Boolean));
}
