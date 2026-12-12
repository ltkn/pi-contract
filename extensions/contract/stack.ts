/**
 * A repository's gate commands, detected from its own manifests. Config in
 * `.pi/contract/config.json` (`commands`) overrides detection per key.
 * Detection only ever names commands the project itself declares.
 */
import fs from "node:fs";
import path from "node:path";

export interface StackCommands {
  format?: string;
  build?: string;
  test?: string;
  lint?: string;
}

export type CommandOverrides = Partial<Record<keyof StackCommands, string | null>>;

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

function scriptCommand(cwd: string, names: string[]): string | undefined {
  const pkg = readJson(path.join(cwd, "package.json"));
  const scripts = (pkg?.scripts ?? {}) as Record<string, unknown>;
  for (const name of names) {
    if (!usableScript(scripts, name)) continue;
    const body = String(scripts[name]);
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
  // Declared workspace globs ("libs/*", explicit paths) are subpackages too —
  // scanning only apps/packages made a `libs/*` monorepo look suite-less.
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
  return [...out].sort();
}

/** Python test files in the conventional places — detection for projects with no pyproject/pytest.ini (requirements.txt-era layouts). */
function hasPythonTests(cwd: string): boolean {
  for (const dir of ["tests", "test", "src/tests", "src/test", "."]) {
    let entries: string[];
    try {
      entries = fs.readdirSync(path.join(cwd, dir));
    } catch {
      continue;
    }
    if (entries.some((e) => /^test_.*\.py$/.test(e) || /_test\.py$/.test(e))) return true;
  }
  return false;
}

function workspaceCommand(cwd: string, script: string): string {
  const has = (file: string) => fs.existsSync(path.join(cwd, file));
  if (has("pnpm-lock.yaml")) return `pnpm -r run ${script}`;
  if (has("yarn.lock")) return `yarn workspaces run ${script}`;
  if (has("bun.lockb") || has("bun.lock")) return `bun run --filter '*' ${script}`;
  return `npm run ${script} --workspaces --if-present`;
}

/**
 * Detect a repository's commands. `changedPaths` (repo-relative) makes a
 * monorepo root without its own suite pick the subpackage(s) the change
 * actually touches; a root declaring `workspaces` always gets the
 * workspace-wide command (chosen by lockfile), which covers every
 * subpackage with the script. With no changed paths and no workspaces
 * declaration, the first subpackage with a usable script is the suite.
 */
export function detectCommands(cwd: string, overrides: CommandOverrides = {}, changedPaths: readonly string[] = []): StackCommands {
  const found: StackCommands = {};
  const has = (file: string) => fs.existsSync(path.join(cwd, file));

  if (has("package.json")) {
    found.format = scriptCommand(cwd, ["format"]);
    found.build = scriptCommand(cwd, ["build"]);
    found.test = scriptCommand(cwd, ["test"]);
    found.lint = scriptCommand(cwd, ["lint"]);
  }
  if (has("Cargo.toml")) {
    found.build ??= "cargo build";
    found.test ??= "cargo test";
  }
  if (has("pom.xml")) {
    found.build ??= "mvn -q -DskipTests compile";
    found.test ??= "mvn test";
  }
  if (has("build.gradle") || has("build.gradle.kts")) {
    const gradle = has("gradlew") ? "./gradlew" : "gradle";
    found.build ??= `${gradle} build -x test`;
    found.test ??= `${gradle} test`;
  }
  if (has("pyproject.toml") || has("pytest.ini") || has("setup.cfg") || hasPythonTests(cwd)) {
    // The project's own venv interpreter when one stands in the tree —
    // gate copies link it whole (linkInstalls), so its packages are the
    // project's, unlike the host interpreter's.
    const venvPython = [".venv/bin/python", "venv/bin/python", ".venv/Scripts/python.exe", "venv/Scripts/python.exe"].find((p) => has(p));
    found.test ??= venvPython ? `${venvPython} -m pytest -q` : "python3 -m pytest -q";
  }
  if (has("go.mod")) {
    found.build ??= "go build ./...";
    found.test ??= "go test ./...";
  }
  if (has("Makefile")) {
    let makefile = "";
    try {
      makefile = fs.readFileSync(path.join(cwd, "Makefile"), "utf8");
    } catch {
      /* unreadable Makefile: no targets */
    }
    for (const key of ["build", "test", "lint", "format"] as const) {
      if (found[key] === undefined && new RegExp(`^${key}:`, "m").test(makefile)) found[key] = `make ${key}`;
    }
  }
  // A monorepo root with no suite of its own: subpackages under apps/ or
  // packages/ carry it. Declared workspaces run workspace-wide; otherwise
  // the subpackage(s) the change touches, chained when several.
  const subs = subpackageRels(cwd);
  const rootPkg = readJson(path.join(cwd, "package.json"));
  if (rootPkg?.workspaces !== undefined) {
    for (const key of ["format", "build", "test", "lint"] as const) {
      if (found[key]) continue;
      const anySub = subs.some((rel) => usableScript(((readJson(path.join(cwd, rel, "package.json"))?.scripts ?? {}) as Record<string, unknown>), key));
      // Only when some scanned subpackage actually declares the script: a
      // workspace-wide command matching nothing exits 0 having run no tests.
      if (anySub) found[key] = workspaceCommand(cwd, key);
    }
  } else if (subs.length > 0) {
    const selected = subs.filter((rel) => changedPaths.some((p) => p === rel || p.startsWith(`${rel}/`)));
    const candidates = selected.length > 0 ? selected : subs;
    for (const key of ["format", "build", "test", "lint"] as const) {
      if (found[key]) continue;
      const withScript = candidates.filter((rel) =>
        usableScript(((readJson(path.join(cwd, rel, "package.json"))?.scripts ?? {}) as Record<string, unknown>), key),
      );
      if (withScript.length === 0) continue;
      found[key] =
        selected.length > 0
          ? withScript.map((rel) => `npm --prefix ${rel} run ${key}`).join(" && ")
          : `npm --prefix ${withScript[0]} run ${key}`;
    }
  }

  const out: StackCommands = {};
  for (const key of ["format", "build", "test", "lint"] as const) {
    const override = overrides[key];
    if (override === null) continue;
    const value = override ?? found[key];
    if (value) out[key] = value;
  }
  return out;
}
