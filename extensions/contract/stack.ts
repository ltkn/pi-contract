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

function scriptCommand(cwd: string, names: string[]): string | undefined {
  const pkg = readJson(path.join(cwd, "package.json"));
  const scripts = (pkg?.scripts ?? {}) as Record<string, unknown>;
  for (const name of names) {
    if (typeof scripts[name] === "string") return `npm run ${name}`;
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
  if (has("pyproject.toml") || has("pytest.ini") || has("setup.cfg")) {
    found.test ??= "python3 -m pytest -q";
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

  const out: StackCommands = {};
  for (const key of ["format", "build", "test", "lint"] as const) {
    const override = overrides[key];
    if (override === null) continue;
    const value = override ?? found[key];
    if (value) out[key] = value;
  }
  return out;
}
