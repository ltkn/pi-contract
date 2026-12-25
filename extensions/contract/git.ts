/**
 * Git and shell plumbing for Contract: listing the worktree the way git sees
 * it, copying it for the gate and for ct_try, and running one bounded shell
 * command. No state lives here; callers keep their own.
 */
import { execFile, spawn, spawnSync } from "node:child_process";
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

/**
 * The directory names that are a project's Python environment, wherever
 * they sit at a repo root. The one inventory: stack detection picks an
 * interpreter from exactly these, and copy mirroring (`mirrorInstalls`)
 * mirrors exactly these per entry — detection must never name an
 * interpreter the copy does not carry.
 */
export const PYTHON_VENV_DIRS = [".venv", "venv", "env"] as const;

/** Output cap for one command's captured text; the tail is kept, the middle cut. */
const OUTPUT_CAP = 200_000;

function capOutput(text: string): string {
  if (text.length <= OUTPUT_CAP) return text;
  const head = Math.floor(OUTPUT_CAP * 0.4);
  const tail = OUTPUT_CAP - head;
  return `${text.slice(0, head)}\n…[output cut]…\n${text.slice(-tail)}`;
}

/** Throw an AbortError when the caller's signal has fired (long copy/setup loops check between steps). */
export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const err = new Error("aborted");
    err.name = "AbortError";
    throw err;
  }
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
    // Detached into its own process group so timeout/abort can kill the
    // whole tree (shell + children), not just the bash that spawned them —
    // a surviving grandchild would keep writing after we stopped watching
    // (a formatter runs in a gate copy).
    const child = spawn("bash", ["-c", command], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    let output = "";
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let terminating = false;
    const append = (chunk: Buffer): void => {
      output += chunk.toString();
      // Cap during the run, not just at the end: a spewing command must not
      // grow memory without bound inside the timeout window.
      if (output.length > OUTPUT_CAP * 2) {
        const head = Math.floor(OUTPUT_CAP * 0.4);
        output = `${output.slice(0, head)}\n…[output cut]…\n${output.slice(-(OUTPUT_CAP - head))}`;
      }
    };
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
    const killGroup = (sig: NodeJS.Signals): void => {
      try {
        if (process.platform !== "win32" && child.pid) process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          /* already gone */
        }
      }
    };
    // Kill the group and wait (bounded) for it to actually die before
    // resolving: timeout/abort must mean "stopped", not "unwatched".
    const terminate = async (): Promise<void> => {
      killGroup("SIGTERM");
      await new Promise<void>((res) => {
        if (child.exitCode !== null) {
          res();
          return;
        }
        const t = setTimeout(() => {
          killGroup("SIGKILL");
          res();
        }, 2_000);
        const done = (): void => {
          clearTimeout(t);
          res();
        };
        child.once("close", done);
        child.once("error", done);
      });
    };
    // Timeout and abort are interruptions, not failures: exit 130 alone must
    // never be read as "the command failed" (a proof by interruption).
    const onAbort = () => {
      if (settled || terminating) return;
      aborted = true;
      terminating = true;
      void terminate().then(() => finish(130));
    };
    const onTimeout = () => {
      if (settled || terminating) return;
      timedOut = true;
      terminating = true;
      void terminate().then(() => finish(130));
    };
    const timer =
      options.timeoutSec && options.timeoutSec > 0
        ? setTimeout(onTimeout, options.timeoutSec * 1_000)
        : undefined;
    if (options.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    child.on("error", (e) => {
      output += `\n${String(e)}`;
      finish(127);
    });
    child.on("close", (code) => {
      if (!terminating) finish(code ?? 128);
    });
  });
}

/** One git invocation in `cwd`; rejects on a non-zero exit unless `allowFail`. `env`/`input` support temp-index plumbing (commit) and stdin-fed object writes. */
export function git(
  cwd: string,
  args: string[],
  options: { allowFail?: boolean; timeoutSec?: number; env?: NodeJS.ProcessEnv; input?: string | Buffer } = {},
): Promise<{ exitCode: number; stdout: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      // `input` is absent from this @types/node ExecFileOptions; execFile forwards it to spawn.
      { cwd, env: options.env, input: options.input, timeout: (options.timeoutSec ?? 60) * 1_000, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" } as never,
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

/** The work-tree top level of `root`, or undefined when it is in no work tree. Synchronous: rev-parse is a few milliseconds and config validation is synchronous. */
export function worktreeTopLevel(root: string): string | undefined {
  try {
    const r = spawnSync("git", ["-C", root, "rev-parse", "--show-toplevel"], { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] });
    const top = r.status === 0 ? String(r.stdout ?? "").trim() : "";
    return top ? realPathOrSelf(top) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Why `root` cannot serve as a Contract repository — missing, not a
 * directory, not a git work tree, or merely a subdirectory of one — or
 * undefined when it can. Contract's listings, copies and state all assume
 * the project *is* a repository root: from a subdirectory, `ls-files`
 * scopes to the subtree while `diff` answers root-relative, and the gate
 * would judge (and possibly PASS) the wrong tree. Refusing by name at
 * this one predicate — consumed by config notes, ct_try copies, planning
 * and freeze alike — replaces that silent incoherence with one message.
 */
export function repoRootProblem(root: string): string | undefined {
  try {
    if (!fs.statSync(root).isDirectory()) return `${root} is not a directory`;
  } catch {
    return `${root} does not exist`;
  }
  const top = worktreeTopLevel(root);
  if (!top) return `${root} is not a git work tree`;
  if (top !== realPathOrSelf(root)) {
    return `${root} is not a repository root (the work tree root is ${top}) — launch Pi at the repository root`;
  }
  return undefined;
}

export async function repoProblem(root: string): Promise<string | undefined> {
  return repoRootProblem(root);
}

/**
 * Files git itself counts as the worktree: tracked, plus untracked-and-not-ignored.
 * Throws when git cannot list them: "empty because git failed" must never
 * read as "empty tree" — every caller would quietly judge/commit nothing.
 */
export async function listedFiles(cwd: string): Promise<string[]> {
  const r = await git(cwd, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { allowFail: true });
  if (r.exitCode !== 0) {
    const problem = await repoProblem(cwd);
    throw new Error(problem ? `git ls-files failed in ${cwd} (${problem})` : `git ls-files failed in ${cwd}`);
  }
  return r.stdout.split("\0").filter(Boolean);
}

/** Run a listing git command, throwing (named) on failure — the one seam every listing goes through. */
async function gitListed(cwd: string, args: string[]): Promise<string[]> {
  const r = await git(cwd, args, { allowFail: true });
  if (r.exitCode !== 0) {
    const problem = await repoProblem(cwd);
    throw new Error(problem ? `git ${args[0]} failed in ${cwd} (${problem})` : `git ${args[0]} failed in ${cwd}`);
  }
  return r.stdout.split("\0").filter(Boolean);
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
  // --no-renames everywhere Contract diffs: a rename must surface as
  // deletion + addition, or the commit offer
  // would pair the old path away and never see either side of the move.
  for (const file of await gitListed(cwd, ["diff", "--name-only", "--no-renames", "-z", baseSha])) changed.add(file);
  for (const file of await gitListed(cwd, ["ls-files", "--others", "--exclude-standard", "-z"])) changed.add(file);

  // Base blobs only for the candidate paths: a full-tree listing scales
  // with the repository (and overflows the exec buffer on a big monorepo),
  // not with the change.
  const baseBlobs = await baseEntriesAt(cwd, baseSha, [...changed]);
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
      // One safe reader: only a regular file (size-capped) is read whole. A
      // FIFO/socket/device at a tracked path would block readFileSync forever
      // (synchronously — Esc/deadlines frozen), and a multi-GB file would OOM;
      // both simply stay "changed" (fail closed toward judging/committing).
      if (!stat.isSymbolicLink() && (!stat.isFile() || stat.size > 64 * 1024 * 1024)) continue;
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
  // One predicate for every entry point: a subdirectory launch snapshots a
  // subtree-scoped tree and the gate's listings would disagree with it.
  const rootProblem = repoRootProblem(cwd);
  if (rootProblem) throw new Error(`${rootProblem} — Contract cannot snapshot a base there`);
  const head = await headSha(cwd);
  const status = await git(cwd, ["status", "--porcelain", "-z"], { allowFail: true });
  // A status that could not run is not a clean tree: falling back to HEAD
  // would silently count the human's uncommitted work as this contract's
  // changes. Failure is the caller's to refuse on, never a base to freeze at.
  if (status.exitCode !== 0) {
    const problem = await repoProblem(cwd);
    throw new Error(
      problem
        ? `git status failed in ${cwd} (${problem}) — run \`git init\` there and commit (or stash) the work, then freeze again`
        : `git status failed in ${cwd}`,
    );
  }
  // Dirty = everything git says differs from HEAD (staged or not, deletions
  // and typechanges included) plus untracked files — derived from the same
  // listing primitives changedFiles trusts, never from hand-parsed
  // porcelain XY codes (a class that once missed `D`/`T`, so a tree whose
  // only dirt was a deletion froze at HEAD and landed the deletion under
  // the contract). `status` above stays the can-it-run check.
  void status;
  const dirty = new Set<string>();
  if (head) {
    for (const f of await gitListed(cwd, ["diff", "--name-only", "--no-renames", "-z", "HEAD"])) dirty.add(f);
  } else {
    for (const f of await listedFiles(cwd)) dirty.add(f);
  }
  for (const f of await gitListed(cwd, ["ls-files", "--others", "--exclude-standard", "-z"])) dirty.add(f);
  const dirtyFiles = [...dirty].filter((f) => !f.startsWith(".pi/contract/"));
  // A dirty submodule cannot be represented in a base: freeze snapshots
  // gitlinks by commit, so uncommitted submodule content would be lost
  // from the snapshot yet still surface as contract change (and could
  // never be committed by gitlink). Fail closed, by name, where the
  // content can still be committed or stashed inside the submodule.
  for (const entry of await gitListed(cwd, ["ls-files", "--stage", "-z"])) {
    const tab = entry.indexOf("\t");
    if (tab <= 0 || !entry.slice(0, tab).startsWith("160000 ")) continue;
    const rel = entry.slice(tab + 1);
    const live = path.join(cwd, rel);
    if (!fs.existsSync(path.join(live, ".git"))) continue;
    if (await submoduleContentDirty(live)) {
      throw new Error(
        `submodule ${rel} has uncommitted changes — commit or stash inside ${rel} first, then freeze again. Contract snapshots a submodule by its gitlink commit, so dirty content cannot be represented in the base: freezing now would silently turn your submodule work into contract change that no commit can carry.`,
      );
    }
  }
  // A zero-commit repository has no HEAD to base on, but needs a base
  // object all the same (an empty/all-listed snapshot): fall through to
  // the snapshot path instead of returning a null base the gate can
  // never prove against.
  if (dirtyFiles.length === 0 && head) return { sha: head, dirtyFiles };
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
    // Anchor the snapshot: an unreferenced commit-tree object is pruned by
    // routine `git gc`, which would destroy the recorded base permanently.
    // The sha-named ref is deleted by deleteBaseRefs when the contract is re-frozen, committed or abandoned.
    const anchored = await git(cwd, ["update-ref", `refs/contract/base-${commit}`, commit], { allowFail: true });
    if (anchored.exitCode !== 0) throw new Error(`could not anchor the base snapshot in ${cwd} (git update-ref failed) — the base could be pruned by git gc`);
    return { sha: commit, dirtyFiles };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** Delete exactly these contracts' snapshot-anchor refs — never every anchor in the repo (a successor contract's anchors are not this contract's to sweep). */
export async function deleteBaseRefs(cwd: string, shas: readonly string[]): Promise<void> {
  for (const sha of new Set(shas.filter((s) => /^[0-9a-f]{7,64}$/.test(s)))) {
    await git(cwd, ["update-ref", "-d", `refs/contract/base-${sha}`], { allowFail: true });
  }
}

/**
 * Give a gate/base copy a git identity — one snapshot commit, no source
 * history, hooks or config — so builds that shell to git (version-from-git
 * plugins, `git describe` stamping) work in the copy as they do in the
 * real tree. The derived version comes from the snapshot commit; exact
 * describe parity with the source would require importing its history.
 */
export async function initSnapshotRepo(dir: string, signal?: AbortSignal): Promise<void> {
  // Signing disabled and exits checked: inheriting the user's global
  // `commit.gpgsign=true` would invoke gpg/pinentry (hangs or GUI prompts)
  // inside a copy nobody will ever push from.
  const init = await runShell("git init -q && git config user.email contract@local && git config user.name contract", dir, { timeoutSec: 60, signal });
  if (init.exitCode !== 0) throw new Error(`git init failed in the copy: ${init.output.trim().slice(-300)}`);
  const snap = await runShell("git add -A && git -c core.hooksPath=/dev/null -c commit.gpgsign=false commit -q --no-verify -m snapshot --allow-empty", dir, { timeoutSec: 120, signal });
  if (snap.exitCode !== 0) throw new Error(`snapshot commit failed in the copy: ${snap.output.trim().slice(-300)}`);
}

/**
 * Where a write to `target` actually lands, judged the way the receiving
 * tool or shell will resolve it: Pi's path semantics first (leading `@`
 * stripped, `file://` unwrapped, `~` expanded — the file tools do all
 * three), then a component-wise walk that follows symlinks *before*
 * applying each `..`. Collapsing `..` lexically first is how
 * `linkdir/../evil` judged inside while the shell wrote it outside.
 * Missing tails are appended against the resolved prefix, so a later `..`
 * still pops the right component.
 */
export function landingPath(cwd: string, target: string): string {
  let spelled = target;
  if (spelled.startsWith("@")) spelled = spelled.slice(1);
  if (/^file:\/\//i.test(spelled)) {
    try {
      spelled = decodeURIComponent(new URL(spelled).pathname);
    } catch {
      /* keep the raw spelling */
    }
  }
  if (spelled === "~") spelled = os.homedir();
  else if (spelled.startsWith("~/")) spelled = path.join(os.homedir(), spelled.slice(2));

  let parts: string[];
  let queue: string[];
  if (path.isAbsolute(spelled)) {
    parts = [];
    queue = spelled.split("/").filter(Boolean);
  } else {
    let base = cwd;
    try {
      base = fs.realpathSync(cwd);
    } catch {
      /* keep the spelled cwd */
    }
    parts = base.split("/").filter(Boolean);
    queue = spelled.split("/").filter(Boolean);
  }
  let links = 0;
  while (queue.length > 0) {
    const comp = queue.shift() as string;
    if (comp === ".") continue;
    if (comp === "..") {
      parts.pop();
      continue;
    }
    const cur = `/${[...parts, comp].join("/")}`;
    let stat: fs.Stats | undefined;
    try {
      stat = fs.lstatSync(cur);
    } catch {
      stat = undefined;
    }
    if (stat?.isSymbolicLink() && links++ < 40) {
      const linkTarget = fs.readlinkSync(cur);
      if (path.isAbsolute(linkTarget)) parts = [];
      queue = [...linkTarget.split("/").filter(Boolean), ...queue];
      continue;
    }
    parts.push(comp);
  }
  return `/${parts.join("/")}`;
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

/**
 * Directory segments that hold installed dependencies, never contract
 * source: installs are excluded from the gate's changed set, so an edit
 * there proves the gate against edited library code and then never
 * ships. The one list behind the file-tool guard (build.ts) and the
 * shell judge (risk.ts) — two derivations of one fact drifted into two
 * different answers before.
 */
export const INSTALL_SEGMENTS: readonly string[] = ["node_modules", ".venv", "venv", "env", "site-packages"];

export function hasInstallSegment(repoRelPath: string): boolean {
  return repoRelPath.split(path.sep).some((segment) => INSTALL_SEGMENTS.includes(segment.toLowerCase()));
}

/**
 * Poetry's default out-of-project venv for the project at `dirAbs`, if one
 * stands in its cache (env `POETRY_VIRTUALENVS_PATH`, then the platform
 * cache roots). The canonical macOS Poetry user has no in-tree venv at
 * all — detection and copy mirroring share this one derivation so the
 * interpreter a copy carries is the one detection names. Evidence-only
 * until mirroring carries it; `mirrorInstalls` mirrors it in as `.venv`.
 */
export function poetryVenvRootFor(dirAbs: string): string | undefined {
  const project = path.basename(dirAbs).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const roots = [
    ...(process.env.POETRY_VIRTUALENVS_PATH ? [process.env.POETRY_VIRTUALENVS_PATH] : []),
    path.join(os.homedir(), ".cache", "pypoetry", "virtualenvs"),
    path.join(os.homedir(), "Library", "Caches", "pypoetry", "virtualenvs"),
  ];
  for (const root of roots) {
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(root).sort();
    } catch {
      continue;
    }
    for (const name of entries) {
      if (project && !name.toLowerCase().startsWith(`${project}-`)) continue;
      if (fs.existsSync(path.join(root, name, "bin", "python")) || fs.existsSync(path.join(root, name, "Scripts", "python.exe"))) {
        return path.join(root, name);
      }
    }
  }
  return undefined;
}

/** Whether a submodule worktree carries uncommitted content (its gitlink commit cannot represent it). */
export async function submoduleContentDirty(dirAbs: string): Promise<boolean> {
  const r = await git(dirAbs, ["status", "--porcelain"], { allowFail: true });
  return r.exitCode === 0 && r.stdout.trim().length > 0;
}

/** Refuse copies past this size: a gate or scratch copy of gigabytes helps nobody. */
export const MAX_COPY_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * Total bytes the copy of `files` under `root` will hold, measured with the
 * same rules the copy uses (`copyWorktree`): submodule entries recurse
 * through their own listed files (ignored build output inside a submodule
 * is neither copied nor counted), and symlinks cost nothing themselves —
 * the copy recreates them, and their targets are counted at their real
 * paths. Stops early past `cap`. Git metadata never counts.
 */
export async function worktreeBytes(root: string, files: readonly string[], cap: number = MAX_COPY_BYTES): Promise<number> {
  let total = 0;
  const walkListed = async (dir: string, rels: readonly string[], depth: number): Promise<void> => {
    for (const rel of rels) {
      if (total > cap) return;
      const at = path.join(dir, rel);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(at);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isFile()) {
        total += stat.size;
      } else if (stat.isDirectory() && depth < 3 && fs.existsSync(path.join(at, ".git"))) {
        await walkListed(at, await listedFiles(at), depth + 1);
      }
    }
  };
  await walkListed(root, files, 0);
  return total;
}

/** Which of these paths are present at a revision (path-scoped: no whole-tree listing). */
export async function pathsAt(cwd: string, sha: string, paths: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>();
  const unique = [...new Set(paths)].sort();
  for (let i = 0; i < unique.length; i += 200) {
    const batch = unique.slice(i, i + 200);
    const { stdout } = await git(cwd, ["--literal-pathspecs", "ls-tree", "-z", "--name-only", sha, "--", ...batch], { allowFail: true });
    for (const entry of stdout.split("\0").filter(Boolean)) out.add(entry);
  }
  return out;
}

/** Base blob/mode entries for only the candidate paths (batched, path-scoped). */
async function baseEntriesAt(cwd: string, sha: string, paths: readonly string[]): Promise<Map<string, { blob: string; mode: string }>> {
  const out = new Map<string, { blob: string; mode: string }>();
  const unique = [...new Set(paths)].sort();
  for (let i = 0; i < unique.length; i += 200) {
    const batch = unique.slice(i, i + 200);
    const { exitCode, stdout } = await git(cwd, ["--literal-pathspecs", "ls-tree", "-z", sha, "--", ...batch], { allowFail: true });
    if (exitCode !== 0) continue;
    for (const entry of stdout.split("\0").filter(Boolean)) {
      const tab = entry.indexOf("\t");
      if (tab < 0) continue;
      const meta = entry.slice(0, tab).split(" ");
      if (meta[1] === "blob" && meta[2] && meta[0]) out.set(entry.slice(tab + 1), { blob: meta[2], mode: meta[0] });
    }
  }
  return out;
}

/** File content at a revision, or null when the path did not exist there. */
export async function readAt(cwd: string, sha: string, rel: string): Promise<string | null> {
  const { exitCode, stdout } = await git(cwd, ["show", `${sha}:${rel}`], { allowFail: true });
  return exitCode === 0 ? stdout : null;
}

/**
 * Claim a directory for a bounded walk by real path, inside the root:
 * the first logical path to a real directory wins, later paths to the
 * same place (symlink loops `loop -> .`) are refused, and descent
 * outside the root's real path is refused outright (an ancestor link
 * `up -> ..` must not re-enter the tree or wander into siblings — a
 * visited-set alone still descends through it into unclaimed outside
 * dirs). A symlinked venv *leaf* is still named/mirrored by the caller;
 * only descent is contained. Without this, stat-following walks mint
 * phantom nested venvs through every loop iteration and can name
 * interpreters outside the tree.
 */
/**
 * The name a claimed venv is reported/mirrored under: its real-relative
 * path when the real directory is inside the root (`shared/.venv`, not
 * whichever alias `alias1 -> shared` the walk happened to reach first),
 * else the logical path (a symlinked venv pointing outside keeps its
 * in-tree name). Detection, enumeration, and mirroring must agree on
 * this name or detection names an interpreter no copy carries — the
 * first-logical-path alias claims of iteration 8 broke exactly that
 * when the alias won the claim but the real path was never created in
 * the copy (dangling recreated symlink, venv mirrored nowhere).
 */
function canonicalRel(rootReal: string, logicalRel: string, targetAbs: string): string {
  const rel = path.relative(rootReal, realPathOrSelf(targetAbs));
  return rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) ? rel.split(path.sep).join("/") : logicalRel;
}

function claimWalkDir(seen: Set<string>, dir: string, rootReal: string): boolean {
  const real = realPathOrSelf(dir);
  if (real !== rootReal && !real.startsWith(`${rootReal}${path.sep}`)) return false;
  if (seen.has(real)) return false;
  seen.add(real);
  return true;
}

/** Whether `dir` is a real Python venv (its `pyvenv.cfg` is the marker — a source folder that happens to be named `env` is not). */
export function isVenvDir(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory() && fs.existsSync(path.join(dir, "pyvenv.cfg"));
  } catch {
    return false;
  }
}

/**
 * The venv roots in a tree, relative paths at any depth (bounded walk).
 * The one enumeration behind interpreter selection and copy mirroring:
 * detection must never name an interpreter the copy does not carry, and
 * mirroring must never carry a venv detection cannot name.
 */
export function venvRootRels(src: string): string[] {
  // No dist/build skip: a venv there is real (mirroring carries it), and
  // skipping it here made detection fall back to system python3 while
  // copies carried the venv — four columns disagreeing. The evidence
  // walk in stack.ts keeps its own skip set for conftest discovery.
  const skip = new Set(["node_modules", ".git", "__pycache__", ".tox", ".mypy_cache", ".pytest_cache"]);
  const out: string[] = [];
  const seen = new Set<string>();
  const rootReal = realPathOrSelf(src);
  const walk = (dir: string, rel: string, depth: number): void => {
    if (depth > 4 || !claimWalkDir(seen, dir, rootReal)) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (skip.has(e.name)) continue;
      const full = path.join(dir, e.name);
      // Stat-follow: a symlinked venv (shared/worktree layouts) is a
      // Dirent non-directory, and detection names its interpreter —
      // the enumeration must agree or the copy never carries it.
      let isDir = false;
      try {
        isDir = fs.statSync(full).isDirectory();
      } catch {
        continue;
      }
      if (!isDir) continue;
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if ((PYTHON_VENV_DIRS as readonly string[]).includes(e.name) && isVenvDir(full)) {
        out.push(canonicalRel(rootReal, childRel, full));
        continue;
      }
      walk(full, childRel, depth + 1);
    }
  };
  walk(src, "", 0);
  // A direct-leaf symlink and its real path enumerate the same venv
  // twice under one canonical name — dedupe so consumers see it once.
  return [...new Set(out)];
}

/**
 * Mirror every `node_modules` under `src` (depth-limited) into `dest` at the same path.
 * With `remap` (real root → scratch mirror), installs are mirrored per
 * entry instead: absolute links pointing at a real root are repointed at
 * its scratch mirror, and `.pth` files are copied with root prefixes
 * rewritten — otherwise a linked install resolves editable code back in
 * the real tree and the copy answers about the wrong code.
 *
 * Entries are CLONED (COW copy), never symlinked at the real tree:
 * Contract runs no OS sandbox, so a symlink into the real install would
 * let judged code read — and write — the developer's actual
 * dependencies, and a gate PASS could rest on tampered library code
 * that never ships. Clones make the copy's installs its own (APFS/
 * reflink filesystems make this near-free; elsewhere it is a plain
 * copy). Links that stay inside the mirrored tree are recreated;
 * links escaping it (absolute store links, interpreter binaries) are
 * dereferenced and cloned at the destination.
 */
const CLONE_FLAGS = fs.constants.COPYFILE_FICLONE ?? 0;

function cloneMirroredFile(from: string, to: string): void {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  // Unlink first: copyFileSync onto an existing destination symlink follows
  // it and would write judged bytes outside the copy (host as deputy).
  try {
    if (fs.lstatSync(to).isSymbolicLink()) fs.rmSync(to, { force: true });
  } catch {
    /* absent dest: nothing to unlink */
  }
  fs.copyFileSync(from, to, CLONE_FLAGS);
  try {
    fs.chmodSync(to, fs.lstatSync(from).mode & 0o777);
  } catch {
    /* mode is best-effort beside the bytes */
  }
}

interface MirrorCtx {
  remap?: ReadonlyMap<string, string>;
  rootReal: string;
  rootDest: string;
}

function mirrorEntryAt(from: string, to: string, ctx: MirrorCtx, depth: number, seen: Set<string>): void {
  try {
    const stat = fs.lstatSync(from);
    if (stat.isSymbolicLink()) {
      const text = fs.readlinkSync(from);
      const landed = landingPath(path.dirname(from), text);
      // A link into another repository of the same copy (absolute
      // editable install) is recreated at its scratch mirror.
      if (ctx.remap) {
        for (const [s, d] of ctx.remap) {
          const rs = realPathOrSelf(s);
          if (landed === rs || landed.startsWith(`${rs}${path.sep}`)) {
            fs.mkdirSync(path.dirname(to), { recursive: true });
            try {
              fs.symlinkSync(path.join(d, path.relative(rs, landed)), to);
            } catch {
              /* already linked */
            }
            return;
          }
        }
      }
      const insideRoot = landed === ctx.rootReal || landed.startsWith(`${ctx.rootReal}${path.sep}`);
      if (insideRoot) {
        // Recreate pointing at the copy's own counterpart: relative
        // text resolves inside the copy by construction; absolute
        // text is rewritten onto the destination root.
        fs.mkdirSync(path.dirname(to), { recursive: true });
        try {
          fs.symlinkSync(path.isAbsolute(text) ? path.join(ctx.rootDest, path.relative(ctx.rootReal, landed)) : text, to);
        } catch {
          /* already linked */
        }
        return;
      }
      // Escapes the mirrored tree (absolute store/interpreter link):
      // dereference and clone the target so the copy never points
      // back at writable host paths. Cycles keep the original text.
      const realTarget = realPathOrSelf(landed);
      if (depth > 6 || seen.has(realTarget)) {
        fs.mkdirSync(path.dirname(to), { recursive: true });
        try {
          fs.symlinkSync(text, to);
        } catch {
          /* already linked */
        }
        return;
      }
      seen.add(realTarget);
      try {
        mirrorEntryAt(landed, to, ctx, depth + 1, seen);
      } finally {
        seen.delete(realTarget);
      }
      return;
    }
    if (stat.isDirectory()) {
      fs.mkdirSync(to, { recursive: true });
      for (const name of fs.readdirSync(from)) mirrorEntryAt(path.join(from, name), path.join(to, name), ctx, depth + 1, seen);
      return;
    }
    if (!stat.isFile()) return;
    // `.pth` files and PEP 660 editable finders (`__editable__.*_finder.py`,
    // whose MAPPING is an absolute real-tree path) are copied with root
    // prefixes rewritten — symlinked whole, imports resolve back into the
    // real tree and the copy answers about the wrong code.
    if (from.endsWith(".pth") || /(^|\/)__editable__[^/]*\.py$/.test(from)) {
      let content = fs.readFileSync(from, "utf8");
      if (ctx.remap) {
        for (const [s, d] of ctx.remap) {
          for (const prefix of new Set([s, realPathOrSelf(s)])) {
            content = content.split(`${prefix}/`).join(`${d}/`).split(`${prefix}\n`).join(`${d}\n`);
          }
        }
      }
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.writeFileSync(to, content);
      return;
    }
    cloneMirroredFile(from, to);
  } catch {
    /* already mirrored or raced */
  }
}

function mirrorDirAt(fromDir: string, toDir: string, remap?: ReadonlyMap<string, string>): void {
  try {
    fs.mkdirSync(toDir, { recursive: true });
    const ctx: MirrorCtx = { remap, rootReal: realPathOrSelf(fromDir), rootDest: toDir };
    for (const name of fs.readdirSync(fromDir)) mirrorEntryAt(path.join(fromDir, name), path.join(toDir, name), ctx, 0, new Set());
  } catch {
    /* vanished */
  }
}

export function mirrorInstalls(src: string, dest: string, remap?: ReadonlyMap<string, string>): void {
  // A Python environment is the project's install, mirrored per entry —
  // never linked whole. A whole-venv (or whole-`bin`) link lets the
  // interpreter resolve its prefix through the link into the *real* venv,
  // so editable installs in the copy import the real tree and a gate or
  // trier copy silently judges the wrong code. Cloned entries plus a
  // real `pyvenv.cfg` keep prefix resolution in the copy (verified
  // against CPython's getpath); site-packages mirrors per entry so
  // `.pth`/PEP 660 finders can be repointed at the copy.
  const mirrorVenv = (from: string, to: string): void => {
    try {
      fs.mkdirSync(to, { recursive: true });
      const ctx: MirrorCtx = { remap, rootReal: realPathOrSelf(from), rootDest: to };
      const entry = (eFrom: string, eTo: string): void => mirrorEntryAt(eFrom, eTo, ctx, 0, new Set());
      for (const name of fs.readdirSync(from)) {
        const entryFrom = path.join(from, name);
        const entryTo = path.join(to, name);
        if (name === "pyvenv.cfg") {
          try {
            cloneMirroredFile(entryFrom, entryTo);
          } catch {
            entry(entryFrom, entryTo);
          }
          continue;
        }
        if (name === "bin" || name === "Scripts") {
          fs.mkdirSync(entryTo, { recursive: true });
          for (const binEntry of fs.readdirSync(entryFrom)) entry(path.join(entryFrom, binEntry), path.join(entryTo, binEntry));
          continue;
        }
        if (name !== "lib" && name !== "lib64" && name !== "Lib") {
          entry(entryFrom, entryTo);
          continue;
        }
        fs.mkdirSync(entryTo, { recursive: true });
        for (const sub of fs.readdirSync(entryFrom)) {
          const subFrom = path.join(entryFrom, sub);
          const subTo = path.join(entryTo, sub);
          if (!sub.startsWith("python")) {
            entry(subFrom, subTo);
            continue;
          }
          fs.mkdirSync(subTo, { recursive: true });
          for (const inner of fs.readdirSync(subFrom)) {
            if (inner === "site-packages") mirrorDirAt(path.join(subFrom, inner), path.join(subTo, inner), remap);
            else entry(path.join(subFrom, inner), path.join(subTo, inner));
          }
        }
      }
    } catch {
      /* absent or already mirrored */
    }
  };
  // Berry/PnP projects carry no node_modules: the PnP loader files are
  // gitignored, so the listed copy never has them and every `yarn run`
  // in it dies. They are generated text, copied by bytes.
  try {
    fs.mkdirSync(dest, { recursive: true });
    for (const f of [".pnp.cjs", ".pnp.loader.mjs"]) {
      const at = path.join(src, f);
      if (fs.existsSync(at) && fs.statSync(at).isFile()) cloneMirroredFile(at, path.join(dest, f));
    }
  } catch {
    /* unreadable loader: yarn in the copy fails named by its own error */
  }
  const seen = new Set<string>();
  const rootReal = realPathOrSelf(src);
  const walk = (dir: string, depth: number): void => {
    if (depth > 4 || !claimWalkDir(seen, dir, rootReal)) return;
    // A Poetry project whose venv lives in the user cache (the canonical
    // macOS Poetry layout — no in-tree venv at all): mirror that venv in
    // as this project's `.venv`, the exact name detection selects. The
    // per-entry venv mirroring keeps prefix resolution in the copy.
    try {
      const pyproject = path.join(dir, "pyproject.toml");
      if (
        fs.existsSync(pyproject) &&
        /\[tool\.poetry[\].]/.test(fs.readFileSync(pyproject, "utf8")) &&
        !(PYTHON_VENV_DIRS as readonly string[]).some((d) => isVenvDir(path.join(dir, d)))
      ) {
        const poetryRoot = poetryVenvRootFor(dir);
        if (poetryRoot) mirrorVenv(poetryRoot, path.join(dest, path.relative(src, dir), ".venv"));
      }
    } catch {
      /* absent or raced: detection falls back as it did before */
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const from = path.join(dir, entry.name);
      // Stat-follow directory entries: Dirent.isDirectory() is false
      // for a symlinked dir, which silently dropped symlinked venvs
      // (and node_modules) that detection happily names.
      let entryIsDir = false;
      try {
        entryIsDir = fs.statSync(from).isDirectory();
      } catch {
        continue;
      }
      if (!entryIsDir) continue;
      // Venvs mirror per entry at any depth (a nested backend/.venv is
      // its stack's install, exactly like a root one); a same-named
      // source dir without pyvenv.cfg is ordinary code, descended into.
      if ((PYTHON_VENV_DIRS as readonly string[]).includes(entry.name) && isVenvDir(from)) {
        const logical = path.relative(src, from);
        mirrorVenv(from, path.join(dest, canonicalRel(rootReal, logical, from)));
        continue;
      }
      // Yarn Berry's zero-install cache is gitignored and never listed:
      // mirror `.yarn` per entry (cache zips cloned, the rest cloned as
      // entries), so `yarn run` in a copy resolves the same packages the
      // real tree does instead of dying on an empty cache.
      if (entry.name === ".yarn") {
        const yarnTo = path.join(dest, path.relative(src, from));
        mirrorDirAt(from, yarnTo, remap);
        continue;
      }
      if (entry.name === "node_modules") {
        const to = path.join(dest, path.relative(src, from));
        mirrorDirAt(from, to, remap);
        continue;
      }
      walk(from, depth + 1);
    }
  };
  walk(src, 0);
}

/**
 * Copy the listed worktree files from `src` to `dest`, with installs linked
 * rather than copied. Ignored build output stays behind. Every entry is
 * containment-checked where its bytes actually come from (a parent
 * directory replaced by a link out of the tree must not smuggle outside
 * content in). Links inside the tree — file, directory, or broken — are
 * recreated pointing at the copied target, preserving link semantics the
 * judged suite may assert; links escaping the root are skipped. A
 * submodule entry is copied as its own working files (no git metadata),
 * recursively a few levels deep — `listedFiles` names the gitlink, never
 * its contents. Throws AbortError when `options.signal` fires between files.
 */
export async function copyWorktree(
  src: string,
  dest: string,
  files: readonly string[],
  depth = 0,
  options: { signal?: AbortSignal; remap?: ReadonlyMap<string, string> } = {},
): Promise<void> {
  fs.mkdirSync(dest, { recursive: true });
  const root = fs.realpathSync(src);
  const insideRoot = (p: string): boolean => p === root || p.startsWith(`${root}${path.sep}`);
  let copied = 0;
  for (const rel of files) {
    throwIfAborted(options.signal);
    // Yield periodically: the per-file copies are synchronous, so a long
    // listing would otherwise block the event loop (and Esc) for the
    // whole copy. APFS copyfile already clones where it can.
    if (++copied % 200 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    const from = path.join(src, rel);
    const to = path.join(dest, rel);
    try {
      const stat = fs.lstatSync(from);
      if (stat.isSymbolicLink()) {
        const linkText = fs.readlinkSync(from);
        const landed = landingPath(path.dirname(from), linkText);
        // A link into another repository of the same copy (absolute
        // editable install) is recreated at its scratch mirror when a
        // remap is given; otherwise out-of-root links are skipped.
        let remapped: string | undefined;
        if (!insideRoot(landed) && options.remap) {
          for (const [s, d] of options.remap) {
            const rs = realPathOrSelf(s);
            if (landed === rs || landed.startsWith(`${rs}${path.sep}`)) {
              remapped = path.join(d, path.relative(rs, landed));
              break;
            }
          }
        }
        if (!insideRoot(landed) && !remapped) continue;
        fs.mkdirSync(path.dirname(to), { recursive: true });
        const destText = path.isAbsolute(linkText) ? (remapped ?? path.join(dest, path.relative(root, landed))) : linkText;
        try {
          fs.symlinkSync(destText, to);
        } catch {
          /* already linked */
        }
        continue;
      }
      if (stat.isFile()) {
        if (!insideRoot(fs.realpathSync(from))) continue;
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(from, to, CLONE_FLAGS);
        continue;
      }
      if (stat.isDirectory() && depth < 3 && fs.existsSync(path.join(from, ".git"))) {
        if (!insideRoot(fs.realpathSync(from))) continue;
        await copyWorktree(from, to, await listedFiles(from), depth + 1, options);
      }
    } catch (err) {
      if ((err as { name?: string }).name === "AbortError") throw err;
      // A vanished file is a snapshot racing the tree — tolerated. Anything
      // else (disk full, permission) means the copy is silently incomplete:
      // surface it instead of judging a truncated tree.
      const code = (err as { code?: string }).code;
      if (code && code !== "ENOENT") throw err;
      /* vanished between listing and copying: the copy is a snapshot, not a lock */
    }
  }
  mirrorInstalls(src, dest, options.remap);
}

/**
 * POSIX single-quoting: the value reaches the next shell literally, with no
 * expansion of `$(…)`, backticks, or `$VAR` by the outer shell. (Double
 * quotes would let an outer shell expand substitutions in a path or
 * value before the command ever runs.)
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
      if (!/^[ MARCUDT?!]{2} /.test(token)) continue;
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
export async function materialiseSubmodulesAt(
  superRoot: string,
  destRoot: string,
  sha: string,
  depth = 0,
  options: { signal?: AbortSignal } = {},
): Promise<void> {
  if (depth > 3) return;
  // Recursive: a gitlink at any depth (libs/sub, not just the root) counts.
  const entries = await gitListed(superRoot, ["ls-tree", "-r", "-z", sha]);
  for (const entry of entries) {
    throwIfAborted(options.signal);
    const tab = entry.indexOf("\t");
    const meta = entry.slice(0, tab).split(" ");
    if (meta[0] !== "160000" || meta[1] !== "commit" || !/^[0-9a-f]{1,64}$/.test(meta[2] ?? "")) continue;
    const rel = entry.slice(tab + 1);
    const recorded = meta[2];
    const live = path.join(superRoot, rel);
    if (!fs.existsSync(path.join(live, ".git"))) continue;
    const dest = path.join(destRoot, rel);
    fs.mkdirSync(dest, { recursive: true });
    // pipefail: BSD tar exits 0 on the empty stdin a failed `git archive`
    // leaves it, so without it a missing recorded commit materialises as an
    // empty directory posing as the authentic base tree.
    const r = await runShell(`set -o pipefail; git -C ${shellQuote(live)} archive ${shellQuote(recorded)} | tar -x -C ${shellQuote(dest)}`, superRoot, { timeoutSec: 120, signal: options.signal });
    if (r.exitCode !== 0) {
      throw new Error(`could not materialise submodule ${rel} at ${recorded}: ${r.output.trim().slice(-300)}`);
    }
    await materialiseSubmodulesAt(live, dest, recorded, depth + 1, options);
  }
}
