/**
 * The OS sandbox the machine actually has, proven by one probe at load:
 * `sandbox-exec` on macOS, `bwrap` on Linux. `undefined` where neither
 * works — callers then judge write targets from the command text instead.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";

export type SandboxKind = "seatbelt" | "bwrap";

let probed: SandboxKind | undefined | null;

export function workingSandbox(): SandboxKind | undefined {
  if (probed !== null) return probed;
  probed = undefined;
  if (process.platform === "darwin") {
    const probe = spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/bin/true"], {
      stdio: "ignore",
      timeout: 10_000,
    });
    if (probe.status === 0) probed = "seatbelt";
  } else if (process.platform === "linux") {
    const probe = spawnSync(
      "bwrap",
      ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "/bin/true"],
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

function seatbeltProfile(writableRoots: readonly string[]): string {
  const parts = ["(version 1)", "(allow default)", "(deny file-write*)"];
  for (const root of writableRoots) {
    parts.push(`(allow file-write* (subpath ${JSON.stringify(realOr(root))}))`);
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
  const roots = [...new Set([...writableRoots, ...tempRoots()])];
  if (kind === "seatbelt") {
    return `/usr/bin/sandbox-exec -p ${JSON.stringify(seatbeltProfile(roots))} bash -c ${JSON.stringify(command)}`;
  }
  const binds = roots.map((root) => `--bind ${JSON.stringify(root)} ${JSON.stringify(root)}`).join(" ");
  return `bwrap --ro-bind / / --dev /dev --proc /proc --tmpfs /tmp ${binds} --chdir ${JSON.stringify(cwd)} bash -c ${JSON.stringify(command)}`;
}
