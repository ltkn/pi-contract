/**
 * The OS sandbox the machine actually has, proven by one probe at load:
 * `sandbox-exec` on macOS, `bwrap` on Linux. `undefined` where neither
 * works — callers then judge write targets from the command text instead.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PROTECTED_SEGMENTS, landingPath, realPathOrSelf, shellQuote } from "./git.ts";

export { shellQuote };

export type SandboxKind = "seatbelt" | "bwrap";

let probed: SandboxKind | undefined | null = null;

export function workingSandbox(): SandboxKind | undefined {
  if (probed !== null) return probed;
  probed = undefined;
  // /bin/true does not exist on macOS (true is /usr/bin/true there); probe with whichever is present.
  const trueBin = ["/usr/bin/true", "/bin/true"].find((candidate) => fs.existsSync(candidate));
  if (process.platform === "darwin" && trueBin) {
    const probe = spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", trueBin], {
      stdio: "ignore",
      timeout: 10_000,
    });
    if (probe.status === 0) probed = "seatbelt";
  } else if (process.platform === "linux" && trueBin) {
    const probe = spawnSync(
      "bwrap",
      ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", trueBin],
      { stdio: "ignore", timeout: 10_000 },
    );
    if (probe.status === 0) probed = "bwrap";
  }
  return probed;
}

/**
 * The temp roots every sandbox grants: `os.tmpdir()` plus the canonical
 * `/tmp` (on macOS a symlink to `/private/tmp` — seatbelt matches the
 * resolved path, so the canonical spelling is what must be granted, or
 * every literal `/tmp/...` write fails while the text rule calls it temp).
 */
export function tempRoots(): string[] {
  const roots = [realPathOrSelf(os.tmpdir())];
  try {
    const real = realPathOrSelf("/tmp");
    if (fs.statSync(real).isDirectory()) roots.push(real);
  } catch {
    /* no literal /tmp */
  }
  return [...new Set(roots)];
}

/**
 * `.git` and `.pi` inside each writable root stay protected even though the
 * root is writable — whether or not they exist yet. Existence-gating the
 * deny would let a sandboxed shell *create* `.pi/extensions/` in any
 * repository that has none (the normal state of a declared sibling), and a
 * planted extension runs at the next Pi launch there.
 */
function protectedEntries(writableRoots: readonly string[], unprotectTemp = false): { path: string; exists: boolean }[] {
  const out: { path: string; exists: boolean }[] = [];
  const temps = unprotectTemp ? tempRoots() : [];
  for (const root of writableRoots) {
    const real = realPathOrSelf(root);
    // A disposable copy under the temp directory (ct_try's scratch) keeps
    // usable git metadata: the planted-extension rationale for denying
    // `.git`/`.pi` does not apply to a tree deleted when the run ends.
    if (temps.some((t) => real === t || real.startsWith(`${t}${path.sep}`))) continue;
    for (const name of PROTECTED_SEGMENTS) {
      const candidate = path.join(real, name);
      let exists = true;
      try {
        fs.lstatSync(candidate);
      } catch {
        exists = false;
      }
      out.push({ path: candidate, exists });
    }
  }
  return out;
}

/** A cache root that is a lock *file* (cargo's `.package-cache`), not a directory. */
function isFileRoot(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return path.basename(p) === ".package-cache";
  }
}

/**
 * Build-tool cache folders, env-derived where the tool allows it
 * (`CARGO_HOME`, `GOPATH`, `GRADLE_USER_HOME`, `NPM_CONFIG_CACHE`,
 * `PIP_CACHE_DIR`, `UV_CACHE_DIR`, `PRE_COMMIT_HOME`, `XDG_CACHE_HOME`).
 * Sandboxed shells may write them (and only them) outside the writable
 * roots, or cargo/go/gradle/npm builds fail for want of a writable cache
 * or lock file — including on a fresh machine where the folder does not
 * exist yet, so the list is unconditional (bwrap creates them before
 * binding). A catch-all cache folder is never included; ct_try never
 * gets these (it gets a private cache under its temp root instead).
 */
export function cacheRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = os.homedir();
  const xdg = env.XDG_CACHE_HOME || path.join(home, ".cache");
  const xdgData = env.XDG_DATA_HOME || path.join(home, ".local", "share");
  const cargoHome = env.CARGO_HOME || path.join(home, ".cargo");
  const goPath = (env.GOPATH || path.join(home, "go")).split(path.delimiter)[0];
  const gradleHome = env.GRADLE_USER_HOME || path.join(home, ".gradle");
  const roots = [
    path.join(home, ".m2", "repository"),
    // The Maven wrapper downloads its distribution here (Gradle's wrapper
    // dir is granted above); without it ./mvnw dies under the sandbox.
    path.join(home, ".m2", "wrapper"),
    path.join(gradleHome, "caches"),
    path.join(gradleHome, "wrapper"),
    path.join(gradleHome, "daemon"),
    path.join(gradleHome, "native"),
    path.join(cargoHome, "registry"),
    path.join(cargoHome, "git"),
    path.join(cargoHome, ".package-cache"),
    ...(env.GOCACHE ? [env.GOCACHE] : []),
    path.join(home, "Library", "Caches", "go-build"),
    path.join(home, ".cache", "go-build"),
    path.join(goPath, "pkg", "mod"),
    env.NPM_CONFIG_CACHE || path.join(home, ".npm"),
    // pnpm's store, Yarn's cache and Bun's install cache: sandboxed
    // installs write all three or fail on their lock/store files. pnpm's
    // macOS default store (~/Library/pnpm/store, verified against
    // `pnpm store path`) joins the list in the darwin block below.
    path.join(xdgData, "pnpm", "store"),
    path.join(home, ".pnpm-store"),
    path.join(xdg, "yarn"),
    path.join(home, ".bun", "install", "cache"),
    env.PIP_CACHE_DIR || path.join(xdg, "pip"),
    env.UV_CACHE_DIR || path.join(xdg, "uv"),
    env.PRE_COMMIT_HOME || path.join(xdg, "pre-commit-home"),
    // SwiftPM's user cache (its builds still self-sandbox; see risk.ts).
    path.join(home, ".swiftpm"),
    path.join(xdg, "org.swift.swiftpm"),
  ];
  if (process.platform === "darwin") {
    // Clang's module cache lives in the per-user Caches dir beside TMPDIR
    // (/var/folders/…/<rand>/C/clang); Xcode writes DerivedData there too.
    roots.push(
      path.join(path.dirname(realPathOrSelf(os.tmpdir())), "C", "clang"),
      path.join(home, "Library", "Developer", "Xcode", "DerivedData"),
      // pnpm's native macOS store (`pnpm store path` there): without this
      // grant an approved sandboxed `pnpm install` dies EPERM mid-install.
      path.join(home, "Library", "pnpm", "store"),
    );
  }
  return [...new Set(roots)];
}

function seatbeltProfile(writableRoots: readonly string[], unprotectTemp = false, denyRoots: readonly string[] = []): string {
  const parts = ["(version 1)", "(allow default)", "(deny file-write*)"];
  for (const root of writableRoots) {
    const real = realPathOrSelf(root);
    parts.push(isFileRoot(real) ? `(allow file-write* (literal ${JSON.stringify(real)}))` : `(allow file-write* (subpath ${JSON.stringify(real)}))`);
  }
  const protectedDirs = protectedEntries(writableRoots, unprotectTemp).map((e) => e.path);
  parts.push(`(deny file-write* ${protectedDirs.map((p) => `(subpath ${JSON.stringify(p)})`).join(" ")})`);
  // Explicit deny roots (sibling checkouts of the project under a temp
  // root): appended after the allows, so they win over a temp grant.
  if (denyRoots.length > 0) {
    parts.push(`(deny file-write* ${denyRoots.map((p) => `(subpath ${JSON.stringify(realPathOrSelf(p))})`).join(" ")})`);
  }
  // Standard stream redirections are not file writes to confine: scripts
  // routinely tee/log to /dev/stdout and /dev/stderr.
  parts.push('(allow file-write* (literal "/dev/null") (literal "/dev/stdout") (literal "/dev/stderr"))');
  return parts.join("");
}

/**
 * Wrap `command` so its writes stay inside `writableRoots` (plus the temp
 * roots). Unchanged without a sandbox. `caches: false` withholds the real
 * build-tool cache roots — ct_try uses a private cache under its temp
 * root instead, so a trier cannot poison later builds on the machine.
 * `unprotectTemp` lifts `.git`/`.pi` protection for roots under the temp
 * directory (ct_try's disposable scratch keeps usable git metadata).
 */
export function sandboxCommand(
  command: string,
  cwd: string,
  writableRoots: readonly string[],
  kind: SandboxKind | undefined = workingSandbox(),
  options: { caches?: boolean; unprotectTemp?: boolean; denyRoots?: readonly string[] } = {},
): string {
  if (!kind) return command;
  const caches = options.caches !== false ? cacheRoots() : [];
  const roots = [...new Set([...writableRoots, ...tempRoots(), ...caches])];
  const denyRoots = (options.denyRoots ?? []).filter((r) => {
    try {
      return fs.statSync(r).isDirectory();
    } catch {
      return false;
    }
  });
  if (kind === "seatbelt") {
    return `/usr/bin/sandbox-exec -p ${shellQuote(seatbeltProfile(roots, options.unprotectTemp, denyRoots))} bash -c ${shellQuote(command)}`;
  }
  // bwrap can only bind paths that exist; create the cache folders (and
  // the cargo lock file) first.
  for (const cache of caches) {
    try {
      if (isFileRoot(cache)) {
        fs.mkdirSync(path.dirname(cache), { recursive: true });
        if (!fs.existsSync(cache)) fs.writeFileSync(cache, "");
      } else fs.mkdirSync(cache, { recursive: true });
    } catch {
      /* unwritable home: the bind below will fail and the command with it */
    }
  }
  const args = [
    "bwrap",
    "--ro-bind", "/", "/",
    "--dev", "/dev",
    "--proc", "/proc",
    "--tmpfs", "/tmp",
    ...roots.flatMap((root) => ["--bind", root, root]),
    // Existing protected dirs bind read-only; a missing one gets a tmpfs so
    // creating it inside the sandbox is denied rather than bindable.
    ...protectedEntries(roots, options.unprotectTemp).flatMap((e) => (e.exists ? ["--ro-bind", e.path, e.path] : ["--tmpfs", e.path])),
    // Explicit deny roots bind read-only over any temp grant.
    ...denyRoots.flatMap((r) => ["--ro-bind", r, r]),
    "--chdir", cwd,
    "bash", "-c", command,
  ];
  return args.map(shellQuote).join(" ");
}

/**
 * Sibling checkouts of the project that a blanket temp grant would
 * otherwise make writable: when the project itself lives under a temp
 * root (a trial clone in /tmp, a CI-style workspace), every other
 * checkout beside it sits inside the same temp grant — but only the
 * declared contract repositories are the builder's/planner's to write.
 * A sibling is a directory beside the project carrying `.git` that is
 * neither the project nor a declared root. Empty unless the project's
 * parent is under a temp root — elsewhere undeclared siblings are
 * already outside every grant. The one derivation behind the file-tool
 * guard, the shell judge, and the sandbox deny roots.
 */
function inTempTree(p: string): boolean {
  return tempRoots().some((t) => {
    const real = realPathOrSelf(t);
    return p === real || p.startsWith(`${real}${path.sep}`);
  });
}

export function siblingCheckoutRoots(cwd: string, declaredRoots: readonly string[]): string[] {
  const realCwd = realPathOrSelf(cwd);
  const parent = path.dirname(realCwd);
  if (!inTempTree(parent)) return [];
  const declared = new Set(declaredRoots.map(realPathOrSelf));
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(parent, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const entry of entries.slice(0, 1000)) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(parent, entry.name);
    const real = realPathOrSelf(candidate);
    if (real === realCwd || declared.has(real)) continue;
    try {
      fs.lstatSync(path.join(candidate, ".git"));
      out.push(real);
    } catch {
      /* not a checkout */
    }
  }
  return out;
}

/** Whether an absolute target lands inside one of those sibling checkouts. */
export function inSiblingCheckout(absoluteInput: string, cwd: string, declaredRoots: readonly string[]): boolean {
  const realCwd = realPathOrSelf(cwd);
  const parent = path.dirname(realCwd);
  if (!inTempTree(parent)) return false;
  // Canonicalise where the bytes land (the target may not exist yet, and
  // a non-canonical spelling must not compare unequal to the realpath'd
  // parent — the classic /var vs /private/var miss).
  const absolute = landingPath(cwd, absoluteInput);
  const rel = path.relative(parent, absolute);
  if (!rel || rel.startsWith("..")) return false;
  const [first] = rel.split(path.sep);
  if (!first) return false;
  const candidate = path.join(parent, first);
  const real = realPathOrSelf(candidate);
  if (real === realCwd || declaredRoots.map(realPathOrSelf).includes(real)) return false;
  try {
    fs.lstatSync(path.join(candidate, ".git"));
    return true;
  } catch {
    return false;
  }
}
