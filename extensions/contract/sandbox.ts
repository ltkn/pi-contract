/**
 * The OS sandbox the machine actually has, proven by one probe at load:
 * `sandbox-exec` on macOS, `bwrap` on Linux. `undefined` where neither
 * works — callers then judge write targets from the command text instead.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PROTECTED_SEGMENTS, realPathOrSelf, shellQuote } from "./git.ts";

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
function protectedEntries(writableRoots: readonly string[]): { path: string; exists: boolean }[] {
  const out: { path: string; exists: boolean }[] = [];
  for (const root of writableRoots) {
    for (const name of PROTECTED_SEGMENTS) {
      const candidate = path.join(realPathOrSelf(root), name);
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

function seatbeltProfile(writableRoots: readonly string[]): string {
  const parts = ["(version 1)", "(allow default)", "(deny file-write*)"];
  for (const root of writableRoots) {
    parts.push(`(allow file-write* (subpath ${JSON.stringify(realPathOrSelf(root))}))`);
  }
  const protectedDirs = protectedEntries(writableRoots).map((e) => e.path);
  parts.push(`(deny file-write* ${protectedDirs.map((p) => `(subpath ${JSON.stringify(p)})`).join(" ")})`);
  parts.push('(allow file-write* (literal "/dev/null"))');
  return parts.join("");
}

/**
 * Wrap `command` so its writes stay inside `writableRoots` (plus the temp
 * roots). Unchanged without a sandbox. `caches: false` withholds the
 * build-tool cache roots — ct_try has no need of them (dependencies are
 * linked, installs refused), and a scratch session that can write the real
 * caches can poison every later build on the machine.
 */
export function sandboxCommand(
  command: string,
  cwd: string,
  writableRoots: readonly string[],
  kind: SandboxKind | undefined = workingSandbox(),
  options: { caches?: boolean } = {},
): string {
  if (!kind) return command;
  const caches = options.caches !== false ? cacheRoots() : [];
  const roots = [...new Set([...writableRoots, ...tempRoots(), ...caches])];
  if (kind === "seatbelt") {
    return `/usr/bin/sandbox-exec -p ${shellQuote(seatbeltProfile(roots))} bash -c ${shellQuote(command)}`;
  }
  // bwrap can only bind paths that exist; create the cache folders first.
  for (const cache of caches) {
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
    // Existing protected dirs bind read-only; a missing one gets a tmpfs so
    // creating it inside the sandbox is denied rather than bindable.
    ...protectedEntries(roots).flatMap((e) => (e.exists ? ["--ro-bind", e.path, e.path] : ["--tmpfs", e.path])),
    "--chdir", cwd,
    "bash", "-c", command,
  ];
  return args.map(shellQuote).join(" ");
}
