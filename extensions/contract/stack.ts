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
    if (usableScript(scripts, name)) return `npm run ${name}`;
  }
  return undefined;
}

export function detectCommands(cwd: string, overrides: CommandOverrides = {}): StackCommands {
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
  if (has("pyproject.toml") || has("pytest.ini") || has("setup.cfg")) {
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
  // A monorepo root with no suite of its own: the first subpackage under
  // apps/ or packages/ that declares a usable test script is the suite.
  if (!found.test) {
    outer: for (const base of ["apps", "packages"]) {
      let entries: string[] = [];
      try {
        entries = fs.readdirSync(path.join(cwd, base)).sort();
      } catch {
        continue;
      }
      for (const name of entries) {
        const rel = `${base}/${name}`;
        const pkg = readJson(path.join(cwd, rel, "package.json"));
        if (!pkg) continue;
        const scripts = (pkg.scripts ?? {}) as Record<string, unknown>;
        if (!usableScript(scripts, "test")) continue;
        found.test = `npm --prefix ${rel} run test`;
        if (!found.build && usableScript(scripts, "build")) found.build = `npm --prefix ${rel} run build`;
        if (!found.lint && usableScript(scripts, "lint")) found.lint = `npm --prefix ${rel} run lint`;
        if (!found.format && usableScript(scripts, "format")) found.format = `npm --prefix ${rel} run format`;
        break outer;
      }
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
