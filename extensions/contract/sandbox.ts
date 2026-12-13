/**
 * The OS sandbox the machine actually has, proven by one probe at load:
 * `sandbox-exec` on macOS, `bwrap` on Linux. `undefined` where neither
 * works — callers then judge write targets from the command text instead.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { INSTALL_SEGMENTS, PROTECTED_SEGMENTS, landingPath, realPathOrSelf, shellQuote } from "./git.ts";

export { shellQuote };

export type SandboxKind = "seatbelt" | "bwrap";

/**
 * The one environment allowlist for every shell Contract wraps (gate,
 * ct_try, attended): toolchain/locale plumbing only. This replaces the
 * credential-name *denylist* scrub (`CREDENTIAL_ENV_NAME`): a denylist
 * misses every secret whose name nobody guessed (`REDIS_URL`,
 * `MONGO_URI`, `SESSION_COOKIE`, … all sailed through both the scrub and
 * the env-leak judge). An allowlist fails closed on the next name.
 * Gate commands get exactly this plus config `gateEnv`
 * (`gateCommandEnv`); attended shells add `ATTENDED_ENV_EXTRA`.
 */
export const ENV_ALLOW_NAMES = new Set([
  "PATH", "HOME", "TMPDIR", "TEMP", "TMP", "LANG", "LANGUAGE", "TERM", "SHELL", "USER", "LOGNAME",
  "NODE_ENV", "CARGO_HOME", "CARGO_TARGET_DIR", "RUSTUP_HOME", "RUSTC_WRAPPER",
  "GOPATH", "GOROOT", "GOCACHE", "GOPROXY", "GOSUMDB", "GOFLAGS", "GOPRIVATE", "GONOSUMDB", "GONOSUMCHECK", "GONOPROXY",
  "JAVA_HOME", "JDK_HOME", "ANDROID_HOME", "ANDROID_SDK_ROOT", "DOTNET_ROOT",
  "GRADLE_USER_HOME", "MAVEN_OPTS", "MAVEN_USER_HOME", "PNPM_HOME",
  "PIP_CACHE_DIR", "UV_CACHE_DIR", "PRE_COMMIT_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
  "GEM_HOME", "BUNDLE_PATH", "VIRTUAL_ENV", "CONDA_PREFIX", "PYTHONPATH",
  "LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH", "LIBRARY_PATH", "CPATH",
  "AWS_REGION", "AWS_DEFAULT_REGION", "DISPLAY",
]);
export const ENV_ALLOW_PREFIXES = ["LC_", "NPM_CONFIG_", "CARGO_", "RUST_", "DOTNET_", "NUGET_", "MAVEN_"];

/** Names an attended (builder/planner) shell may additionally inherit: the ssh agent (git ops the human approved) and the human's editor/pager. Unattended surfaces (gate, ct_try) get none of these. */
export const ATTENDED_ENV_EXTRA: readonly string[] = ["SSH_AUTH_SOCK", "EDITOR", "VISUAL", "PAGER", "LESS"];

export function envNameAllowed(name: string, extra: readonly string[] = []): boolean {
  return ENV_ALLOW_NAMES.has(name) || extra.includes(name) || ENV_ALLOW_PREFIXES.some((p) => name.startsWith(p));
}

/**
 * `unset …; ` for every variable in this process's environment the
 * allowlist does not name. Shared by `sandboxCommand` (scrubbed wrapped
 * shells) and the attended guards' unwrapped approved path, so an
 * approved command never runs with the host's secret-shaped variables
 * merely because it runs outside the sandbox wrapper.
 */
export function envScrubPrefix(extra: readonly string[] = []): string {
  const names = Object.keys(process.env).filter((k) => !envNameAllowed(k, extra));
  return names.length > 0 ? `unset ${names.map(shellQuote).join(" ")}; ` : "";
}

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
    // Empirical: the profile must actually deny a write outside its root
    // (and allow one inside) — a binary that exists but does not confine
    // is no sandbox, and callers fail closed on `undefined`.
    if (probe.status === 0) {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "contract-sbx-probe-"));
      const outside = `${root}-outside-${process.pid}`;
      try {
        const p2 = spawnSync(
          "/usr/bin/sandbox-exec",
          [
            "-p",
            `(version 1)(allow default)(deny file-write*)(allow file-write* (subpath ${JSON.stringify(realPathOrSelf(root))}))`,
            "/bin/bash",
            "-c",
            `touch ${shellQuote(path.join(root, "ok"))} && touch ${shellQuote(outside)}`,
          ],
          { stdio: "ignore", timeout: 10_000 },
        );
        if (p2.status !== 0 && fs.existsSync(path.join(root, "ok"))) probed = "seatbelt";
      } catch {
        /* probe root unusable: stays undefined (fail closed) */
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(outside, { force: true });
      }
    }
  } else if (process.platform === "linux" && trueBin) {
    const probe = spawnSync(
      "bwrap",
      ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", trueBin],
      { stdio: "ignore", timeout: 10_000 },
    );
    if (probe.status === 0) {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "contract-sbx-probe-"));
      const outside = `${root}-outside-${process.pid}`;
      try {
        const p2 = spawnSync(
          "bwrap",
          [
            "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc",
            "--bind", root, root,
            "bash", "-c", `touch ${shellQuote(path.join(root, "ok"))} && touch ${shellQuote(outside)}`,
          ],
          { stdio: "ignore", timeout: 10_000 },
        );
        if (p2.status !== 0 && fs.existsSync(path.join(root, "ok"))) probed = "bwrap";
      } catch {
        /* stays undefined (fail closed) */
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(outside, { force: true });
      }
    }
  }
  return probed;
}

/**
 * Credential stores a sandboxed shell must not read, whatever the text
 * says: the sandbox confines reads here because lexical judging cannot
 * see code in files/heredocs that opens them. ~/.npmrc is deliberately
 * NOT denied (registry auth legitimately lives there; project .npmrc is
 * workspace-readable via the file-tool guard's own rules).
 */
function credentialDenyPaths(): { path: string; dir: boolean }[] {
  const home = os.homedir();
  const dirs = [".ssh", ".aws", ".gnupg", ".kube", ".docker", path.join(".config", "gh"), path.join("Library", "Keychains")];
  // gradle.properties / Maven settings.xml are the documented homes of
  // repository credentials, and both sit inside toolchain roots builds
  // legitimately read — deny those exact files in-kernel (re-emitted
  // after the read allows) rather than the whole toolchain home.
  const files = [".netrc", ".pgpass", path.join(".gradle", "gradle.properties"), path.join(".m2", "settings.xml")];
  return [
    ...dirs.map((d) => ({ path: realPathOrSelf(path.join(home, d)), dir: true })),
    ...files.map((f) => ({ path: realPathOrSelf(path.join(home, f)), dir: false })),
  ];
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
 * This process's private scratch root — the temp grant sandboxed commands
 * get by default. Blanket-granting all of os.tmpdir() made every sibling
 * scratch tree under it writable by copy code: a gate/fail-before/ct_try
 * copy rooted in a sandbox could write (or read-modify) a concurrent
 * run's copy, and tools hardcoding /tmp paths reached the machine's
 * shared scratch. One per-process root names the same problem away at
 * the derivation seam: sandboxed commands share only disposable scratch
 * this process owns, never another run's tree. TMPDIR is redirected
 * here inside the sandbox, so TMPDIR-honouring tools keep working.
 */
let privateTemp: string | undefined;
export function privateTempRoot(): string {
  if (privateTemp) return privateTemp;
  try {
    privateTemp = fs.mkdtempSync(path.join(os.tmpdir(), `contract-sbx-${process.pid}-`));
  } catch {
    privateTemp = os.tmpdir();
  }
  return privateTemp;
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
    // NuGet's global packages folder and HTTP cache: without them a
    // sandboxed dotnet restore extracting a changed dependency dies
    // EPERM in the gate copy (ct_try already redirects NUGET_PACKAGES
    // to its private cache; the gate path was missed).
    env.NUGET_PACKAGES || path.join(home, ".nuget", "packages"),
    env.NUGET_HTTP_CACHE_PATH || path.join(home, "Library", "Caches", "NuGet"),
    path.join(xdgData, "NuGet", "http-cache"),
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

/**
 * Private build-tool cache homes under one root, redirected by env: the
 * real caches stay untouched (a sandboxed shell must never write — still
 * less `rm -rf` — the user's real ~/.npm, ~/.gradle or DerivedData), and
 * every mainstream tool has somewhere writable to lock/download. The one
 * list for ct_try and the attended shells alike. Only path-valued entries
 * are directories to create: MAVEN_OPTS carries a `-D…` property string.
 */
export function cacheEnvFor(cacheRoot: string): Record<string, string> {
  return {
    CARGO_HOME: path.join(cacheRoot, "cargo"),
    GOPATH: path.join(cacheRoot, "go"),
    GOCACHE: path.join(cacheRoot, "go-build"),
    GRADLE_USER_HOME: path.join(cacheRoot, "gradle"),
    MAVEN_USER_HOME: path.join(cacheRoot, "maven"),
    MAVEN_OPTS: `-Dmaven.repo.local=${path.join(cacheRoot, "maven", "repository")}`,
    NPM_CONFIG_CACHE: path.join(cacheRoot, "npm"),
    XDG_DATA_HOME: path.join(cacheRoot, "xdg-data"),
    YARN_CACHE_FOLDER: path.join(cacheRoot, "yarn-cache"),
    BUN_INSTALL_CACHE_DIR: path.join(cacheRoot, "bun-cache"),
    PIP_CACHE_DIR: path.join(cacheRoot, "pip"),
    UV_CACHE_DIR: path.join(cacheRoot, "uv"),
    PRE_COMMIT_HOME: path.join(cacheRoot, "pre-commit"),
    XDG_CACHE_HOME: path.join(cacheRoot, "xdg"),
    NUGET_PACKAGES: path.join(cacheRoot, "nuget"),
    GEM_HOME: path.join(cacheRoot, "gem"),
    BUNDLE_PATH: path.join(cacheRoot, "bundler"),
  };
}

let privateCache: string | undefined;
/** This process's private cache root (under the private temp root), created with its env dirs. */
export function privateCacheRoot(): string {
  if (privateCache) return privateCache;
  privateCache = path.join(privateTempRoot(), "caches");
  try {
    for (const dir of Object.values(cacheEnvFor(privateCache))) {
      if (path.isAbsolute(dir)) fs.mkdirSync(dir, { recursive: true });
    }
  } catch {
    /* unwritable temp: the prefix is still harmless, tools fall back */
  }
  return privateCache;
}

/** `export K=V …; ` prefix redirecting tool caches to a private root (ct_try and attended shells share this one construction). */
export function cacheRedirectPrefix(cacheRoot: string): string {
  return `export ${Object.entries(cacheEnvFor(cacheRoot))
    .map(([k, v]) => `${k}=${shellQuote(v)}`)
    .join(" ")}; `;
}

/**
 * Home-relative toolchain/version-manager dirs an unattended judged
 * command may read under read confinement (below): the interpreter and
 * package-manager homes builds legitimately exec and read config from.
 * Deliberately not `~/.config`, `~/Library` at large, or any credential
 * store — those stay unreadable to gate/ct_try code.
 */
function toolchainReadRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = os.homedir();
  const goPath = (env.GOPATH || path.join(home, "go")).split(path.delimiter)[0];
  const dirs = [
    env.RUSTUP_HOME,
    env.GOROOT,
    env.CARGO_HOME || path.join(home, ".cargo"),
    path.join(home, ".rustup"),
    goPath,
    path.join(home, ".m2"),
    path.join(home, ".gradle"),
    path.join(home, ".nuget"),
    path.join(home, ".nvm"),
    path.join(home, ".volta"),
    path.join(home, ".fnm"),
    path.join(home, ".pyenv"),
    path.join(home, ".rbenv"),
    path.join(home, ".asdf"),
    path.join(home, ".mise"),
    path.join(home, ".local", "share", "mise"),
    path.join(home, ".bun"),
    path.join(home, ".deno"),
    path.join(home, ".sdkman"),
    path.join(home, ".jenv"),
    path.join(home, "Library", "Java"),
    path.join(home, ".local", "bin"),
  ];
  return [...new Set(dirs.filter((d): d is string => Boolean(d)))];
}

/** System prefixes every confined process may read (OS + dev tools under /usr/local, /opt/homebrew). `/var/select` is the `xcode-select` developer-dir symlink the linker reads on every Rust/C compile. */
const SYSTEM_READ_ROOTS = ["/usr", "/bin", "/sbin", "/System", "/Library", "/opt", "/dev", "/private/tmp", "/etc", "/var/select", "/Applications"];

function seatbeltProfile(
  writableRoots: readonly string[],
  unprotectTemp = false,
  denyRoots: readonly string[] = [],
  denyInstallRoots: readonly string[] = [],
  opts: { denyCredentialReads?: boolean; denyNetwork?: boolean; restrictReads?: boolean; readableRoots?: readonly string[] } = {},
): string {
  const parts = ["(version 1)", "(allow default)", "(deny file-write*)"];
  // Read confinement (unattended profiles): default-allow reads with a
  // credential denylist let judged code read ~/.npmrc, browser profiles
  // and every other project on the machine. Flip it: deny reads, then
  // allow the writable roots, the caller's readable roots (sibling
  // mirrors), system prefixes and toolchain homes at the end (last
  // matching rule wins in SBPL, so the credential deny is re-emitted
  // after those allows). bwrap keeps its ro-bind-/ posture with masked
  // credential stores — selective read binds are not expressible there
  // without binding the world anyway.
  if (opts.restrictReads) parts.push("(deny file-read*)");
  // osascript hands execution to applications running outside the
  // sandbox (AppleEvents to Terminal/Finder/… execute shell commands in
  // those unsandboxed processes): no file-write rule can contain it, so
  // the verb itself is denied here. Attended sessions judge osascript as
  // a sandbox-incompatible risk and run an approved one unwrapped;
  // anything reaching this profile is by construction unapproved or
  // unattended (a gate script, a trier) and must not exec through it.
  parts.push('(deny process-exec (literal "/usr/bin/osascript"))');
  for (const root of writableRoots) {
    const real = realPathOrSelf(root);
    parts.push(isFileRoot(real) ? `(allow file-write* (literal ${JSON.stringify(real)}))` : `(allow file-write* (subpath ${JSON.stringify(real)}))`);
  }
  const protectedDirs = protectedEntries(writableRoots, unprotectTemp).map((e) => e.path);
  parts.push(`(deny file-write* ${protectedDirs.map((p) => `(subpath ${JSON.stringify(p)})`).join(" ")})`);
  // Install subpaths of writable roots, for non-installer commands: the
  // gate links the real installs into its copy, so a shell write there
  // (spelled with a variable the text judge cannot read, inside a
  // script) passes tests against patched library code and never ships.
  if (denyInstallRoots.length > 0) {
    parts.push(`(deny file-write* ${denyInstallRoots.map((p) => `(subpath ${JSON.stringify(realPathOrSelf(p))})`).join(" ")})`);
    // Tool caches legitimately live at node_modules/.cache (webpack,
    // babel): re-allow that one subpath after the deny, so builds keep
    // their cache while dependency code stays unwritable.
    for (const p of denyInstallRoots) {
      if (path.basename(p) === "node_modules") {
        parts.push(`(allow file-write* (subpath ${JSON.stringify(path.join(realPathOrSelf(p), ".cache"))}))`);
      }
    }
  }
  // Explicit deny roots (sibling checkouts of the project under a temp
  // root): appended after the allows, so they win over a temp grant.
  if (denyRoots.length > 0) {
    parts.push(`(deny file-write* ${denyRoots.map((p) => `(subpath ${JSON.stringify(realPathOrSelf(p))})`).join(" ")})`);
  }
  // Standard stream redirections are not file writes to confine: scripts
  // routinely tee/log to /dev/stdout and /dev/stderr.
  parts.push('(allow file-write* (literal "/dev/null") (literal "/dev/stdout") (literal "/dev/stderr"))');
  const credentialReadDeny = (): string | undefined => {
    if (!opts.denyCredentialReads) return undefined;
    const denied = credentialDenyPaths();
    const filters = denied.map((d) => (d.dir ? `(subpath ${JSON.stringify(d.path)})` : `(literal ${JSON.stringify(d.path)})`));
    return filters.length > 0 ? `(deny file-read* ${filters.join(" ")})` : undefined;
  };
  if (!opts.restrictReads) {
    const deny = credentialReadDeny();
    if (deny) parts.push(deny);
  }
  if (opts.denyNetwork) {
    // Outbound/inbound denied except loopback TCP (verified against
    // sandbox-exec: filtered allows beat the wildcard deny; `network-outgoing`
    // is not an operation in this dialect).
    parts.push('(deny network*)(allow network* (remote tcp "localhost:*"))(allow network* (local tcp "localhost:*"))');
  }
  if (opts.restrictReads) {
    const rawReadRoots = [
      ...writableRoots,
      ...(opts.readableRoots ?? []),
      ...SYSTEM_READ_ROOTS,
      ...toolchainReadRoots(),
    ];
    const unique = [...new Set(rawReadRoots.map(realPathOrSelf))];
    // Both spellings as subpaths: filters match resolved vnode paths
    // (hence `unique` above), but firmlinked roots (/etc → private/etc
    // on macOS) are reported under their spelled path — /etc/hosts read
    // EPERM under resolved-only subpaths (verified). Emitting both
    // spellings costs nothing: a subpath grant names the same subtree.
    const subpathRoots = [...new Set([...unique, ...rawReadRoots])];
    // Git config files are exact-path reads: git treats EPERM on
    // ~/.gitconfig as fatal (missing is fine), so read confinement
    // must admit these two files by literal or every git invocation
    // in a confined copy dies. They carry no secret values themselves.
    const readFiles = [
      path.join(os.homedir(), ".gitconfig"),
      path.join(os.homedir(), ".config", "git", "config"),
      // npm needs its user config to resolve registries/auth for installs;
      // exact-path only, like the gitconfig files above (the credential
      // deny does not list it — the attended text judge still refuses to
      // *print* it, and the gate's env/read posture keeps tests off it).
      path.join(os.homedir(), ".npmrc"),
      // xcode-select's fallback developer-dir link (the linker reads it
      // on every Rust/C compile; EPERM reads as "no developer tools").
      "/var/db/xcode_select_link",
    ].map(realPathOrSelf);
    // Ancestor literals are load-bearing (verified): path resolution
    // itself lstat()s every ancestor (`/` at startup — without it the
    // sandboxed process aborts — then `/Users`, `/Users/<name>`, … as
    // Node's loader realpaths the entry point). Literal (exact-path)
    // allows grant traversal of those directories only, never reads
    // of their other contents — a subpath allow on an ancestor would
    // re-open everything beneath it.
    const literals = new Set<string>(["/"]);
    // Both spellings: tools lstat ancestors as spelled (`/var/folders/…`
    // from TMPDIR/CARGO_TARGET_DIR) while filters match resolved paths
    // (`/private/var/…`) — ancestors of each spelling need literals.
    for (const root of [...unique, ...rawReadRoots, ...readFiles]) {
      const segs = root.split(path.sep).filter(Boolean);
      let prefix = "";
      for (const seg of segs) {
        prefix += `/${seg}`;
        if (prefix !== root) literals.add(prefix);
      }
    }
    parts.push(
      `(allow file-read* ${[...literals].map((p) => `(literal ${JSON.stringify(p)})`).join(" ")} ${subpathRoots.map((p) => `(subpath ${JSON.stringify(p)})`).join(" ")} ${readFiles.map((p) => `(literal ${JSON.stringify(p)})`).join(" ")})`,
    );
    const deny = credentialReadDeny();
    if (deny) parts.push(deny);
  }
  return parts.join("");
}

/**
 * Whether a command plainly needs the network (fetch/exec-family tools,
 * git fetch/pull/clone) — the attended shells' network-deny lift for
 * verbs whose whole purpose is fetching. Segment-wise (a compound
 * command's later segments count), skipping leading assignments and the
 * `export K=V …;` cache-redirect prefix Contract itself prepends.
 */
export function commandNeedsNetwork(command: string): boolean {
  for (const segment of command.split(/[;&|]/)) {
    const words = segment.trim().split(/\s+/).filter(Boolean);
    let i = 0;
    while (words[i] && (words[i] === "export" || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]))) i++;
    const verb = (words[i] ?? "").replace(/.*\//, "");
    if (["curl", "wget", "npx", "bunx", "uvx"].includes(verb)) return true;
    if (["npm", "pnpm", "yarn", "bun"].includes(verb) && ["dlx", "exec"].includes(words[i + 1] ?? "")) return true;
    if (verb === "git" && ["fetch", "pull", "clone", "ls-remote"].includes(words[i + 1] ?? "")) return true;
  }
  return false;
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
  options: {
    caches?: boolean;
    unprotectTemp?: boolean;
    denyRoots?: readonly string[];
    denyInstalls?: boolean;
    tempRoot?: string;
    /** Deny reads of credential stores (~/.ssh, ~/.aws, …) in-kernel. */
    denyCredentialReads?: boolean;
    /** Deny network egress (loopback TCP stays allowed on seatbelt; bwrap loses loopback too). */
    denyNetwork?: boolean;
    /** Unset credential-shaped variables from the wrapped shell's environment. */
    scrubEnv?: boolean;
    /** Seatbelt only: deny reads outside writable/readable/system/toolchain roots (unattended profiles). */
    restrictReads?: boolean;
    /** Additional read roots under `restrictReads` (sibling mirrors beside the copy). */
    readableRoots?: readonly string[];
    /** Extra env names the scrub keeps (attended shells only; see ATTENDED_ENV_EXTRA). */
    envAllowExtra?: readonly string[];
  } = {},
): string {
  if (!kind) return command;
  const caches = options.caches !== false ? cacheRoots() : [];
  // The temp grant is a private root (this process's, or the caller's
  // per-run one), never all of os.tmpdir(): another run's copy under the
  // same TMPDIR must not be writable from inside this sandbox. Tools
  // keep working through the TMPDIR redirect applied below.
  const tempGrant = options.tempRoot ?? privateTempRoot();
  const roots = [...new Set([...writableRoots, tempGrant, ...caches])];
  const denyRoots = (options.denyRoots ?? []).filter((r) => {
    try {
      return fs.statSync(r).isDirectory();
    } catch {
      return false;
    }
  });
  const installDenyRoots = options.denyInstalls
    ? writableRoots.flatMap((r) => INSTALL_SEGMENTS.map((seg) => path.join(realPathOrSelf(r), seg)))
    : [];
  // Allowlist scrub (deny-by-default): unset every host variable the
  // allowlist does not name, not just credential-shaped ones.
  const scrubPrefix = options.scrubEnv ? envScrubPrefix(options.envAllowExtra ?? []) : "";
  // Read-confined shells get empty global/system git config: git
  // follows include.path chains out of ~/.gitconfig into files the
  // read confinement denies, and git treats that EPERM as fatal
  // (a missing config is fine). Copies carry their own local identity.
  const gitConfigPrefix = options.restrictReads ? "export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null; " : "";
  const wrapped = `${scrubPrefix}${gitConfigPrefix}export TMPDIR=${shellQuote(tempGrant)}; ${command}`;
  if (kind === "seatbelt") {
    return `/usr/bin/sandbox-exec -p ${shellQuote(
      seatbeltProfile(roots, options.unprotectTemp, denyRoots, installDenyRoots, {
        denyCredentialReads: options.denyCredentialReads,
        denyNetwork: options.denyNetwork,
        restrictReads: options.restrictReads,
        readableRoots: options.readableRoots,
      }),
    )} bash -c ${shellQuote(wrapped)}`;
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
  // Read confinement on bwrap: `--ro-bind / /` alone exposes the whole
  // filesystem, which made `restrictReads` a seatbelt-only policy (the
  // same gate/ct_try command was read-confined on macOS and read-all on
  // Linux). Under restrictReads, cover $HOME with a tmpfs and bind back
  // only the allowlisted subpaths (writable roots rw; readable/toolchain
  // roots and the exact config files ro) — everything else in home reads
  // as absent, the same missing-file semantics seatbelt gives. Later
  // binds in `args` (writable roots, protected dirs) still overlay.
  const homeMaskArgs: string[] = [];
  if (options.restrictReads) {
    const home = realPathOrSelf(os.homedir());
    if (home !== "/") {
      const seen = new Set<string>();
      const bindUnderHome = (p: string, rw: boolean): void => {
        const r = realPathOrSelf(p);
        if (seen.has(r) || !(r === home || r.startsWith(`${home}${path.sep}`))) return;
        seen.add(r);
        try {
          if (!fs.existsSync(r)) return;
        } catch {
          return;
        }
        homeMaskArgs.push(...(rw ? ["--bind", r, r] : ["--ro-bind", r, r]));
      };
      homeMaskArgs.push("--tmpfs", home);
      for (const r of roots) bindUnderHome(r, true);
      for (const r of options.readableRoots ?? []) bindUnderHome(r, false);
      for (const r of toolchainReadRoots()) bindUnderHome(r, false);
      for (const f of [path.join(home, ".gitconfig"), path.join(home, ".config", "git", "config"), path.join(home, ".npmrc")]) bindUnderHome(f, false);
    }
  }
  const systemMaskArgs: string[] = [];
  for (const p of ["/etc/shadow", "/etc/gshadow"]) {
    try {
      if (fs.existsSync(p)) systemMaskArgs.push("--ro-bind", "/dev/null", p);
    } catch {
      /* absent: nothing to mask */
    }
  }
  const args = [
    "bwrap",
    ...(options.denyNetwork ? ["--unshare-net"] : []),
    "--ro-bind", "/", "/",
    "--dev", "/dev",
    "--proc", "/proc",
    "--tmpfs", "/tmp",
    ...systemMaskArgs,
    ...homeMaskArgs,
    ...roots.flatMap((root) => ["--bind", root, root]),
    // Existing protected dirs bind read-only; a missing one gets a tmpfs so
    // creating it inside the sandbox is denied rather than bindable.
    ...protectedEntries(roots, options.unprotectTemp).flatMap((e) => (e.exists ? ["--ro-bind", e.path, e.path] : ["--tmpfs", e.path])),
    // Explicit deny roots bind read-only over any temp grant.
    ...denyRoots.flatMap((r) => ["--ro-bind", r, r]),
    // Existing install trees bind read-only for non-installer commands
    // (a missing one cannot be bound; the text judge covers its creation
    // spellings on this backend).
    ...installDenyRoots.filter((p) => {
      try {
        return fs.statSync(p).isDirectory();
      } catch {
        return false;
      }
    }).flatMap((p) => ["--ro-bind", p, p]),
    // Credential stores: mask existing ones (bwrap can only overlay paths
    // that exist — a missing store holds no credentials to read anyway).
    ...(options.denyCredentialReads
      ? credentialDenyPaths().flatMap((d) => {
          try {
            fs.lstatSync(d.path);
          } catch {
            return [];
          }
          return d.dir ? ["--tmpfs", d.path] : ["--ro-bind", "/dev/null", d.path];
        })
      : []),
    // The node_modules/.cache carve-out (see the seatbelt profile).
    ...installDenyRoots.filter((p) => {
      if (path.basename(p) !== "node_modules") return false;
      try {
        return fs.statSync(path.join(p, ".cache")).isDirectory();
      } catch {
        return false;
      }
    }).flatMap((p) => ["--bind", path.join(p, ".cache"), path.join(p, ".cache")]),
    "--chdir", cwd,
    "bash", "-c", wrapped,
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
