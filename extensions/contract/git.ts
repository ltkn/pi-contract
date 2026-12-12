/**
 * Git and shell plumbing for Contract: listing the worktree the way git sees
 * it, copying it for the gate and for ct_try, and running one bounded shell
 * command. No state lives here; callers keep their own.
 */
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface ShellResult {
  exitCode: number;
  output: string;
  /** The command was killed by the timeout, not by failing. */
  timedOut?: boolean;
  /** The command was killed by the caller's abort signal. */
  aborted?: boolean;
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
    let timedOut = false;
    let aborted = false;
    const finish = (exitCode: number) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({
        exitCode,
        output: capOutput(output),
        ...(timedOut ? { timedOut: true } : {}),
        ...(aborted ? { aborted: true } : {}),
      });
    };
    const kill = () => {
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 2_000).unref();
    };
    // Timeout and abort are interruptions, not failures: exit 130 alone must
    // never be read as "the command failed" (a proof by interruption).
    const onAbort = () => {
      aborted = true;
      kill();
      finish(130);
    };
    const onTimeout = () => {
      timedOut = true;
      kill();
      finish(130);
    };
    const timer =
      options.timeoutSec && options.timeoutSec > 0
        ? setTimeout(onTimeout, options.timeoutSec * 1_000)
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

/** The git blob id of `content` (sha1 of the blob header plus the bytes). */
function blobId(content: Buffer): string {
  return createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
}

/**
 * Paths changed against `baseSha` (or the whole tree when it is null),
 * contract state excluded: tracked changes from the diff against the base,
 * plus every untracked-and-not-ignored file — minus anything whose on-disk
 * content is byte-identical to the base blob. That last step matters when
 * the base is a freeze snapshot of a dirty tree: files the snapshot holds
 * but the real index never did show up in both the diff (as apparent
 * deletions) and the untracked list, yet are unchanged. (A per-file
 * `git diff --quiet base -- <path>` reports untracked files as clean,
 * which once made every newly created file invisible to the gate and to
 * commit.)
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

  const tree = await git(cwd, ["ls-tree", "-r", "-z", baseSha], { allowFail: true });
  const baseBlobs = new Map<string, { blob: string; mode: string }>();
  for (const entry of tree.stdout.split("\0").filter(Boolean)) {
    const tab = entry.indexOf("\t");
    const meta = entry.slice(0, tab).split(" ");
    if (meta[1] === "blob" && meta[2] && meta[0]) baseBlobs.set(entry.slice(tab + 1), { blob: meta[2], mode: meta[0] });
  }
  for (const file of [...changed]) {
    const baseEntry = baseBlobs.get(file);
    if (!baseEntry) continue;
    try {
      // Byte-equality is not tree-equality: the exec bit and link-ness are
      // committed content too, so a mode-only change (chmod +x, file↔link
      // swap) must stay changed — otherwise the gate judges it, the commit
      // offer drops it, and the fix never ships.
      const at = path.join(cwd, file);
      const stat = fs.lstatSync(at);
      const mode = stat.isSymbolicLink() ? "120000" : (stat.mode & 0o111) !== 0 ? "100755" : "100644";
      if (mode !== baseEntry.mode) continue;
      const bytes = stat.isSymbolicLink() ? Buffer.from(fs.readlinkSync(at)) : fs.readFileSync(at);
      if (blobId(bytes) === baseEntry.blob) changed.delete(file);
    } catch {
      /* absent on disk: a real deletion, stays changed */
    }
  }
  return [...changed].filter((f) => !f.startsWith(".pi/contract/"));
}

function gitEnv(cwd: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, env, timeout: 120_000, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" }, (error, stdout) => {
      if (error) reject(new Error(`git ${args[0] ?? ""} failed: ${String(error.message).slice(0, 200)}`));
      else resolve(String(stdout ?? ""));
    });
  });
}

/**
 * The base a contract freezes at: HEAD when the tree is clean. When the user
 * already has uncommitted work, a snapshot commit of the current tree
 * (built through a temporary index, working tree and real index untouched),
 * so pre-existing changes are part of the base — never counted as the
 * contract's changes or swept into its commit. The dirty paths are returned
 * so the freeze can name them. Any failure to read or snapshot the tree
 * throws: there is no safe fallback base.
 */
export async function freezeBase(cwd: string): Promise<{ sha: string | null; dirtyFiles: string[] }> {
  const head = await headSha(cwd);
  const status = await git(cwd, ["status", "--porcelain", "-z"], { allowFail: true });
  // A status that could not run is not a clean tree: falling back to HEAD
  // would silently count the human's uncommitted work as this contract's
  // changes. Failure is the caller's to refuse on, never a base to freeze at.
  if (status.exitCode !== 0) throw new Error(`git status failed in ${cwd}`);
  const { stdout } = status;
  const dirtyFiles: string[] = [];
  const tokens = stdout.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!/^[ MARCU?!]{2} /.test(token)) {
      // A rename/copy entry's source path follows as its own token.
      continue;
    }
    const rel = token.slice(3);
    if (/[RC]/.test(token.slice(0, 2))) i++;
    if (rel && !rel.startsWith(".pi/contract/")) dirtyFiles.push(rel);
  }
  if (dirtyFiles.length === 0) return { sha: head, dirtyFiles };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-idx-"));
  const tmpIndex = path.join(tmpDir, "index");
  try {
    const gitDirOut = await git(cwd, ["rev-parse", "--git-dir"], { allowFail: true });
    const gitDir = path.resolve(cwd, gitDirOut.stdout.trim());
    const realIndex = path.join(gitDir, "index");
    if (fs.existsSync(realIndex)) fs.copyFileSync(realIndex, tmpIndex);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_INDEX_FILE: tmpIndex,
      GIT_AUTHOR_NAME: "Contract",
      GIT_AUTHOR_EMAIL: "contract@local",
      GIT_COMMITTER_NAME: "Contract",
      GIT_COMMITTER_EMAIL: "contract@local",
    };
    await gitEnv(cwd, ["add", "-A"], env);
    const tree = (await gitEnv(cwd, ["write-tree"], env)).trim();
    const commit = (await gitEnv(cwd, ["commit-tree", tree, "-m", "Contract base snapshot at freeze"], env)).trim();
    if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`snapshot commit in ${cwd} produced no revision`);
    return { sha: commit, dirtyFiles };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Where a write to `target` actually lands: the absolute path with the
 * parent directory (and a symlink target itself) resolved through links.
 * Guards judge this, never the spelled path — a link inside the project
 * must not stand for a file outside it.
 */
export function landingPath(cwd: string, target: string, depth = 0): string {
  const absolute = path.isAbsolute(target) ? path.normalize(target) : path.resolve(cwd, target);
  try {
    return fs.realpathSync(absolute);
  } catch {
    /* missing, or a broken link: resolve what can be resolved */
  }
  try {
    const stat = fs.lstatSync(absolute);
    if (stat.isSymbolicLink() && depth < 5) {
      const linkTarget = fs.readlinkSync(absolute);
      return landingPath(cwd, path.isAbsolute(linkTarget) ? linkTarget : path.resolve(path.dirname(absolute), linkTarget), depth + 1);
    }
  } catch {
    /* no file there yet */
  }
  // Resolve the deepest existing ancestor (following links), then rejoin
  // the not-yet-existing remainder below it.
  const remainder: string[] = [];
  let existing = path.dirname(absolute);
  remainder.push(path.basename(absolute));
  for (;;) {
    try {
      return path.join(fs.realpathSync(existing), ...remainder.reverse());
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) return absolute;
      remainder.push(path.basename(existing));
      existing = parent;
    }
  }
}

/** The canonical spelling of `p` (links resolved), or `p` itself when it does not exist yet. */
export function realPathOrSelf(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * Whether a repository-relative path touches VCS or agent internals: a `.git`
 * segment (hooks and config execute on the human's next git command) or a
 * `.pi` segment (Contract's state, and Pi extensions the next launch loads).
 * No writer — file tool or shell — may land there; judged on the path where
 * the bytes land, relative to the repository root.
 */
/** The protected segment names, in canonical lowercase. */
export const PROTECTED_SEGMENTS: readonly string[] = [".git", ".pi"];

export function hasProtectedSegment(repoRelPath: string): boolean {
  // Case-insensitive: on a case-insensitive filesystem `.GIT/config` lands in
  // the real `.git`; on a case-sensitive one refusing it costs nothing.
  return repoRelPath.split(path.sep).some((segment) => PROTECTED_SEGMENTS.includes(segment.toLowerCase()));
}

/** Refuse copies past this size: a gate or scratch copy of gigabytes helps nobody. */
export const MAX_COPY_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * Total bytes of `files` under `root`, stopping early past `cap`. A submodule
 * entry (a directory with its own `.git`) counts its working files — the
 * copy carries them, so the cap must too; a symlink's target is counted at
 * its real path, never twice. Git metadata never counts.
 */
export function worktreeBytes(root: string, files: readonly string[], cap: number = MAX_COPY_BYTES): number {
  let total = 0;
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (total > cap) return;
      if (entry.name === ".git") continue;
      const at = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(at);
      else if (entry.isFile()) {
        try {
          total += fs.statSync(at).size;
        } catch {
          /* vanished mid-walk */
        }
      }
    }
  };
  for (const rel of files) {
    try {
      const stat = fs.lstatSync(path.join(root, rel));
      if (stat.isFile()) total += stat.size;
      else if (stat.isDirectory()) walk(path.join(root, rel));
    } catch {
      /* vanished: counts as nothing */
    }
    if (total > cap) return total;
  }
  return total;
}

/** Every path present at a revision (blobs and submodule entries). */
export async function filesAt(cwd: string, sha: string): Promise<Set<string>> {
  const { stdout } = await git(cwd, ["ls-tree", "-r", "-z", "--name-only", sha], { allowFail: true });
  return new Set(stdout.split("\0").filter(Boolean));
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
 * rather than copied. Ignored build output stays behind. A link inside the
 * tree is followed only when its target is under `src`: a file link becomes
 * a regular copy, a directory link is recreated pointing at the copied
 * target. A submodule entry is copied as its own working files (no git
 * metadata), recursively a few levels deep — `listedFiles` names the
 * gitlink, never its contents.
 */
export async function copyWorktree(src: string, dest: string, files: readonly string[], depth = 0): Promise<void> {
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
        const targetStat = fs.statSync(target);
        fs.mkdirSync(path.dirname(to), { recursive: true });
        if (targetStat.isFile()) {
          fs.copyFileSync(target, to);
        } else if (targetStat.isDirectory()) {
          fs.symlinkSync(path.join(dest, path.relative(root, target)), to, "dir");
        }
        continue;
      }
      if (stat.isFile()) {
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(from, to);
        continue;
      }
      if (stat.isDirectory() && depth < 3 && fs.existsSync(path.join(from, ".git"))) {
        await copyWorktree(from, to, await listedFiles(from), depth + 1);
      }
    } catch {
      /* vanished between listing and copying: the copy is a snapshot, not a lock */
    }
  }
  linkInstalls(src, dest);
}

/**
 * POSIX single-quoting: the value reaches the next shell literally, with no
 * expansion of `$(…)`, backticks, or `$VAR` by the outer shell. (Double
 * quotes would let the outer, unsandboxed shell expand substitutions
 * before `sandbox-exec`/`bwrap` starts — the sandbox escape this prevents.)
 */
export const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * Content hash of one path, for binding a gate verdict to the tree it judged:
 * a file hashes its mode plus its bytes (streamed); a link hashes its target
 * text; a directory — a submodule gitlink in the changed list — hashes its
 * HEAD plus the content of whatever `git status` reports dirty inside it, so
 * submodule edits move the hash without hashing the whole checkout. Absent
 * is its own value. Deterministic: the same tree always hashes the same way.
 */
export async function hashFileContent(file: string): Promise<string> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(file);
  } catch {
    return "<absent>";
  }
  if (stat.isSymbolicLink()) {
    const target = await fs.promises.readlink(file);
    return createHash("sha256").update(`link\0${target}`).digest("hex").slice(0, 32);
  }
  if (stat.isDirectory()) {
    const head = (await git(file, ["rev-parse", "HEAD"], { allowFail: true })).stdout.trim();
    const status = (await git(file, ["status", "--porcelain", "-z"], { allowFail: true })).stdout;
    const dirty: string[] = [];
    const tokens = status.split("\0");
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (!/^[ MARCU?!]{2} /.test(token)) continue;
      if (/[RC]/.test(token.slice(0, 2))) i++;
      if (token.slice(3)) dirty.push(token.slice(3));
    }
    const parts: string[] = [`head:${head}`];
    for (const rel of dirty.sort()) parts.push(`${rel}\0${await hashFileContent(path.join(file, rel))}`);
    return createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 32);
  }
  if (!stat.isFile()) return "<present>";
  const hash = createHash("sha256");
  // Mode is part of the judged tree: a chmod after the gate must move the
  // hash exactly like a byte change does.
  hash.update((stat.mode & 0o111) !== 0 ? "file:100755\0" : "file:100644\0");
  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(file);
    stream.on("data", (chunk: Buffer) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", resolve);
  });
  return hash.digest("hex").slice(0, 32);
}

/**
 * Fill the submodule directories of an extracted base tree with the content
 * at the commits the base records (`git archive` leaves gitlinks empty).
 * The recorded commit is read from the superproject's tree at `sha`; content
 * comes from the live submodule's object store, so uncommitted edits in the
 * working submodule never leak into the base. Nested submodules included.
 */
export async function materialiseSubmodulesAt(superRoot: string, destRoot: string, sha: string, depth = 0): Promise<void> {
  if (depth > 3) return;
  const { stdout } = await git(superRoot, ["ls-tree", "-z", sha], { allowFail: true });
  for (const entry of stdout.split("\0").filter(Boolean)) {
    const tab = entry.indexOf("\t");
    const meta = entry.slice(0, tab).split(" ");
    if (meta[0] !== "160000" || meta[1] !== "commit" || !/^[0-9a-f]{1,64}$/.test(meta[2] ?? "")) continue;
    const rel = entry.slice(tab + 1);
    const recorded = meta[2];
    const live = path.join(superRoot, rel);
    if (!fs.existsSync(path.join(live, ".git"))) continue;
    const dest = path.join(destRoot, rel);
    fs.mkdirSync(dest, { recursive: true });
    const r = await runShell(`git -C ${shellQuote(live)} archive ${shellQuote(recorded)} | tar -x -C ${shellQuote(dest)}`, superRoot, { timeoutSec: 120 });
    if (r.exitCode === 0) await materialiseSubmodulesAt(live, dest, recorded, depth + 1);
  }
}
