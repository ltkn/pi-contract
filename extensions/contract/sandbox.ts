/**
 * The OS sandbox the machine actually has, proven by one probe at load:
 * `sandbox-exec` on macOS, `bwrap` on Linux. `undefined` where neither
 * works — callers then judge write targets from the command text instead.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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

/** The temp roots every sandbox grants: `os.tmpdir()`, plus literal `/tmp` when it is a real directory. */
export function tempRoots(): string[] {
  const roots = [realOr(os.tmpdir())];
  try {
    if (fs.statSync("/tmp").isDirectory() && !fs.lstatSync("/tmp").isSymbolicLink()) roots.push("/tmp");
  } catch {
    /* no literal /tmp */
  }
  return [...new Set(roots)];
}

function realOr(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

/** `.git` and `.pi` inside each writable root stay protected even though the root is writable. */
function protectedPaths(writableRoots: readonly string[]): string[] {
  const out: string[] = [];
  for (const root of writableRoots) {
    for (const name of [".git", ".pi"]) {
      const candidate = path.join(realOr(root), name);
      try {
        fs.lstatSync(candidate);
        out.push(candidate);
      } catch {
        /* not present */
      }
    }
  }
  return out;
}

/**
 * Canonical build-tool cache folders. Sandboxed shells may write them (and
 * only them) outside the writable roots, or Maven/Gradle/Go builds fail for
 * want of a writable cache — including on a fresh machine where the folder
 * does not exist yet, so the list is unconditional (bwrap creates them
 * before binding). A catch-all cache folder is never included.
 */
export function cacheRoots(): string[] {
  const home = os.homedir();
  return [
    path.join(home, ".m2", "repository"),
    path.join(home, ".gradle", "caches"),
    path.join(home, ".cargo", "registry"),
    path.join(home, ".cargo", "git"),
    path.join(home, "Library", "Caches", "go-build"),
    path.join(home, ".cache", "go-build"),
  ];
}

/**
 * POSIX single-quoting: the value reaches the next shell literally, with no
 * expansion of `$(…)`, backticks, or `$VAR` by the outer shell. (Double
 * quotes would let the outer, unsandboxed shell expand substitutions
 * before `sandbox-exec`/`bwrap` starts — the sandbox escape this prevents.)
 */
export const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

function seatbeltProfile(writableRoots: readonly string[]): string {
  const parts = ["(version 1)", "(allow default)", "(deny file-write*)"];
  for (const root of writableRoots) {
    parts.push(`(allow file-write* (subpath ${JSON.stringify(realOr(root))}))`);
  }
  const protectedDirs = protectedPaths(writableRoots);
  if (protectedDirs.length > 0) {
    parts.push(`(deny file-write* ${protectedDirs.map((p) => `(subpath ${JSON.stringify(p)})`).join(" ")})`);
  }
  parts.push('(allow file-write* (literal "/dev/null"))');
  return parts.join("");
}

/** Wrap `command` so its writes stay inside `writableRoots` (plus the temp roots). Unchanged without a sandbox. */
export function sandboxCommand(
  command: string,
  cwd: string,
  writableRoots: readonly string[],
  kind: SandboxKind | undefined = workingSandbox(),
): string {
  if (!kind) return command;
  const roots = [...new Set([...writableRoots, ...tempRoots(), ...cacheRoots()])];
  if (kind === "seatbelt") {
    return `/usr/bin/sandbox-exec -p ${shellQuote(seatbeltProfile(roots))} bash -c ${shellQuote(command)}`;
  }
  // bwrap can only bind paths that exist; create the cache folders first.
  for (const cache of cacheRoots()) {
    try {
      fs.mkdirSync(cache, { recursive: true });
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
    ...protectedPaths(roots).flatMap((p) => ["--ro-bind", p, p]),
    "--chdir", cwd,
    "bash", "-c", command,
  ];
  return args.map(shellQuote).join(" ");
}
