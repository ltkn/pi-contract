/**
 * Git and shell plumbing for Contract: listing the worktree the way git sees
 * it, copying it for the gate and for ct_try, and running one bounded shell
 * command. No state lives here; callers keep their own.
 */
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface ShellResult {
  exitCode: number;
  output: string;
}

/** Output cap for one command's captured text; the tail is kept, the middle cut. */
const OUTPUT_CAP = 200_000;

function capOutput(text: string): string {
  if (text.length <= OUTPUT_CAP) return text;
  const head = Math.floor(OUTPUT_CAP * 0.4);
  const tail = OUTPUT_CAP - head;
  return `${text.slice(0, head)}\n…[output cut]…\n${text.slice(-tail)}`;
}

export function runShell(
  command: string,
  cwd: string,
  options: { timeoutSec?: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv } = {},
): Promise<ShellResult> {
  return new Promise((resolve) => {
    // A gate running under `node --test` must not leak NODE_TEST_CONTEXT into
    // the project's own test run: a nested runner so marked skips its files
    // and exits 0, which would read as a pass that proved nothing.
    const env = { ...(options.env ?? process.env) };
    delete env.NODE_TEST_CONTEXT;
    const child = spawn("bash", ["-c", command], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let settled = false;
    const finish = (exitCode: number) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({ exitCode, output: capOutput(output) });
    };
    const onAbort = () => {
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 2_000).unref();
      finish(130);
    };
    const timer =
      options.timeoutSec && options.timeoutSec > 0
        ? setTimeout(onAbort, options.timeoutSec * 1_000)
        : undefined;
    if (options.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }
    child.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr?.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.on("error", (e) => {
      output += `\n${String(e)}`;
      finish(127);
    });
    child.on("close", (code) => finish(code ?? 128));
  });
}

/** One git invocation in `cwd`; rejects on a non-zero exit unless `allowFail`. */
export function git(
  cwd: string,
  args: string[],
  options: { allowFail?: boolean; timeoutSec?: number } = {},
): Promise<{ exitCode: number; stdout: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      { cwd, timeout: (options.timeoutSec ?? 60) * 1_000, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" },
      (error, stdout) => {
        const exitCode = error ? ((error as { code?: unknown }).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? 124 : 1) : 0;
        if (error && !options.allowFail && exitCode !== 124) {
          reject(new Error(`git ${args[0] ?? ""} failed: ${String(error.message).slice(0, 300)}`));
          return;
        }
        resolve({ exitCode, stdout: String(stdout ?? "") });
      },
    );
  });
}

export async function headSha(cwd: string): Promise<string | null> {
  const { exitCode, stdout } = await git(cwd, ["rev-parse", "HEAD"], { allowFail: true });
  const sha = stdout.trim();
  return exitCode === 0 && /^[0-9a-f]{7,40}$/.test(sha) ? sha : null;
}

/** Files git itself counts as the worktree: tracked, plus untracked-and-not-ignored. */
export async function listedFiles(cwd: string): Promise<string[]> {
  const { stdout } = await git(cwd, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { allowFail: true });
  return stdout.split("\0").filter(Boolean);
}

/**
 * Paths changed against `baseSha` (or the whole tree when it is null),
 * contract state excluded: tracked changes from the diff against the base,
 * plus every untracked-and-not-ignored file. (A per-file `git diff --quiet
 * base -- <path>` reports untracked files as clean, which once made every
 * newly created file invisible to the gate and to commit.)
 */
export async function changedFiles(cwd: string, baseSha: string | null): Promise<string[]> {
  if (!baseSha) {
    return (await listedFiles(cwd)).filter((f) => !f.startsWith(".pi/contract/"));
  }
  const changed = new Set<string>();
  const { stdout } = await git(cwd, ["diff", "--name-only", "-z", baseSha], { allowFail: true });
  for (const file of stdout.split("\0").filter(Boolean)) changed.add(file);
  const untracked = await git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"], { allowFail: true });
  for (const file of untracked.stdout.split("\0").filter(Boolean)) changed.add(file);
  return [...changed].filter((f) => !f.startsWith(".pi/contract/"));
}

/** File content at a revision, or null when the path did not exist there. */
export async function readAt(cwd: string, sha: string, rel: string): Promise<string | null> {
  const { exitCode, stdout } = await git(cwd, ["show", `${sha}:${rel}`], { allowFail: true });
  return exitCode === 0 ? stdout : null;
}

/** Link every `node_modules` under `src` (depth-limited) into `dest` at the same path. */
export function linkInstalls(src: string, dest: string): void {
  const walk = (dir: string, depth: number): void => {
    if (depth > 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const from = path.join(dir, entry.name);
      if (entry.name === "node_modules") {
        const to = path.join(dest, path.relative(src, from));
        try {
          fs.mkdirSync(path.dirname(to), { recursive: true });
          fs.symlinkSync(from, to, "dir");
        } catch {
          /* already linked or raced */
        }
        continue;
      }
      walk(from, depth + 1);
    }
  };
  walk(src, 0);
}

/**
 * Copy the listed worktree files from `src` to `dest`, with installs linked
 * rather than copied. Ignored build output stays behind; a link inside the
 * tree is followed only when its target is a file under `src`.
 */
export function copyWorktree(src: string, dest: string, files: readonly string[]): void {
  fs.mkdirSync(dest, { recursive: true });
  const root = fs.realpathSync(src);
  for (const rel of files) {
    const from = path.join(src, rel);
    const to = path.join(dest, rel);
    try {
      const stat = fs.lstatSync(from);
      if (stat.isSymbolicLink()) {
        const target = fs.realpathSync(from);
        if (!target.startsWith(`${root}${path.sep}`)) continue;
        if (!fs.statSync(target).isFile()) continue;
        const realRel = path.relative(root, target);
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(target, to);
        void realRel;
      } else if (stat.isFile()) {
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(from, to);
      }
    } catch {
      /* vanished between listing and copying: the copy is a snapshot, not a lock */
    }
  }
  linkInstalls(src, dest);
}
