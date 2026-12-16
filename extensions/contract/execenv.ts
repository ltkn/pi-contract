/**
 * Execution hygiene for every shell Contract runs — and nothing more.
 *
 * Contract deliberately runs NO OS sandbox: judged code (gate/ct_try
 * scripts, trier shells) executes as the user, in a disposable copy,
 * with a scrubbed environment and private tool caches. A hand-rolled
 * seatbelt/bwrap policy was tried for twenty iterations and kept
 * losing to the platforms' delegation surfaces (LaunchServices/mach
 * on macOS, user-bus//proc on Linux) while claiming confinement it
 * did not have. This module is the honest residue that was never
 * confinement: the one env allowlist, the cache redirects that keep
 * judged builds out of the developer's real ~/.m2/.gradle/.npm by
 * default, and the private temp/cache roots those redirects point at.
 * What protects the real tree is copy semantics plus the gate's
 * before/after tripwires (gate.ts), not a kernel jail — README says
 * so plainly.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { landingPath, realPathOrSelf, shellQuote } from "./git.ts";

export { shellQuote };

/**
 * The one environment allowlist for every shell Contract spawns
 * (gate commands build their env from it in gate.ts; attended/trier
 * shells get it via `envScrubPrefix`): toolchain/locale plumbing by
 * exact name only — no prefixes beyond LC_*. A captured prefix
 * namespace (`NPM_CONFIG_*`, `CARGO_*`, …) reads as allowlisted and
 * smuggles documented secret spellings (`CARGO_REGISTRIES_X_TOKEN`)
 * through with the plumbing, so every additional name is enumerated.
 * Secret-shaped names are stripped even if a future edit allowlists
 * them by mistake; only an explicit caller-supplied extra (attended
 * shells' SSH_AUTH_SOCK, config `gateEnv` for the gate) overrides.
 */
export const ENV_ALLOW_NAMES = new Set([
  "PATH", "HOME", "TMPDIR", "TEMP", "TMP", "LANG", "LANGUAGE", "TERM", "SHELL", "USER", "LOGNAME",
  "NODE_ENV", "CARGO_HOME", "CARGO_TARGET_DIR", "RUSTUP_HOME", "RUSTC_WRAPPER", "RUSTFLAGS",
  "GOPATH", "GOROOT", "GOCACHE", "GOPROXY", "GOSUMDB", "GOFLAGS", "GOPRIVATE", "GONOSUMDB", "GONOSUMCHECK", "GONOPROXY",
  "JAVA_HOME", "JDK_HOME", "ANDROID_HOME", "ANDROID_SDK_ROOT", "DOTNET_ROOT", "DOTNET_CLI_HOME",
  "GRADLE_USER_HOME", "MAVEN_OPTS", "MAVEN_USER_HOME", "PNPM_HOME",
  "PIP_CACHE_DIR", "UV_CACHE_DIR", "PRE_COMMIT_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
  "GEM_HOME", "BUNDLE_PATH", "VIRTUAL_ENV", "CONDA_PREFIX", "PYTHONPATH",
  "LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH", "LIBRARY_PATH", "CPATH",
  "AWS_REGION", "AWS_DEFAULT_REGION", "DISPLAY",
  "NPM_CONFIG_CACHE", "NPM_CONFIG_LOGLEVEL", "NUGET_PACKAGES", "NUGET_HTTP_CACHE_PATH",
]);
export const ENV_ALLOW_PREFIXES = ["LC_"];

/** Names an attended (builder/planner) shell may additionally inherit: the ssh agent (git ops the human approved) and the human's editor/pager. Unattended surfaces (gate, ct_try) get none of these. */
export const ATTENDED_ENV_EXTRA: readonly string[] = ["SSH_AUTH_SOCK", "EDITOR", "VISUAL", "PAGER", "LESS"];

/** Secret-shaped variable names: never inherited, whatever the allowlist says (explicit caller extras excepted). */
const SECRET_ENV_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|CREDENTIAL|PRIVATE_?KEY)/i;

/** One table for every private-cache variable: the allowlist and the redirect prefix derive from it, so they cannot drift. */
const CACHE_ENV_DIRS = [
  ["CARGO_HOME", "cargo"],
  ["GOPATH", "go"],
  ["GOCACHE", "go-build"],
  ["GRADLE_USER_HOME", "gradle"],
  ["MAVEN_USER_HOME", "maven"],
  ["NPM_CONFIG_CACHE", "npm"],
  ["XDG_DATA_HOME", "xdg-data"],
  ["YARN_CACHE_FOLDER", "yarn-cache"],
  ["BUN_INSTALL_CACHE_DIR", "bun-cache"],
  ["PIP_CACHE_DIR", "pip"],
  ["UV_CACHE_DIR", "uv"],
  ["PRE_COMMIT_HOME", "pre-commit"],
  ["XDG_CACHE_HOME", "xdg"],
  ["NUGET_PACKAGES", "nuget"],
  ["GEM_HOME", "gem"],
  ["BUNDLE_PATH", "bundler"],
] as const;
const CACHE_ENV_NAMES = new Set<string>([...CACHE_ENV_DIRS.map(([name]) => name), "MAVEN_OPTS"]);

export function envNameAllowed(name: string, extra: readonly string[] = []): boolean {
  if (extra.includes(name)) return true;
  if (SECRET_ENV_NAME.test(name)) return false;
  return ENV_ALLOW_NAMES.has(name) || CACHE_ENV_NAMES.has(name) || ENV_ALLOW_PREFIXES.some((p) => name.startsWith(p));
}

/**
 * `unset …; ` for every variable in this process's environment the
 * allowlist does not name. Prepended to attended and trier shells so
 * script-file code (`node probe.mjs` reading process.env) never sees
 * the host's secrets merely because the shell itself was judged
 * clean. Gate commands get the same allowlist at spawn instead
 * (`gateCommandEnv` in gate.ts).
 */
export function envScrubPrefix(extra: readonly string[] = []): string {
  const names = Object.keys(process.env).filter((k) => !envNameAllowed(k, extra));
  return names.length > 0 ? `unset ${names.map(shellQuote).join(" ")}; ` : "";
}

/**
 * The temp roots Contract treats as scratch space: `os.tmpdir()` plus
 * the canonical `/tmp` (on macOS a symlink to `/private/tmp`).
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
 * This process's private scratch root under the temp directory:
 * cache redirects and sandbox-era temp grants pointed here, and it
 * remains the one temp root attended shells are handed for caches,
 * so one run's scratch is never another's cache.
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
 * Private build-tool cache homes under one root, redirected by env:
 * judged builds write there instead of the developer's real
 * ~/.npm, ~/.gradle or DerivedData. Only path-valued entries are
 * directories to create: MAVEN_OPTS carries a `-D…` property string.
 */
export function cacheEnvFor(cacheRoot: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, dir] of CACHE_ENV_DIRS) env[name] = path.join(cacheRoot, dir);
  env.MAVEN_OPTS = `-Dmaven.repo.local=${path.join(cacheRoot, "maven", "repository")}`;
  return env;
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

/** `export K=V …; ` from one cache env map. */
export function cacheEnvPrefix(cacheEnv: Readonly<Record<string, string>>): string {
  const entries = Object.entries(cacheEnv);
  if (entries.length === 0) return "";
  return `export ${entries.map(([k, v]) => `${k}=${shellQuote(v)}`).join(" ")}; `;
}

/** `export K=V …; ` prefix redirecting tool caches to a private root. */
export function cacheRedirectPrefix(cacheRoot: string): string {
  return cacheEnvPrefix(cacheEnvFor(cacheRoot));
}

/**
 * The one hygiene prefix for an attended/trier shell: scrub the host
 * environment first, then export private caches. The order is
 * load-bearing — the scrub unsets every host variable the allowlist does
 * not name, so exporting after it guarantees a host `YARN_CACHE_FOLDER`
 * or `BUN_INSTALL_CACHE_DIR` cannot wipe the redirect just set.
 */
export function hygienePrefixWithCacheEnv(cacheEnv: Readonly<Record<string, string>>, extra: readonly string[] = []): string {
  return `${envScrubPrefix(extra)}${cacheEnvPrefix(cacheEnv)}`;
}

/** The one hygiene prefix for attended shells, from a private cache root. */
export function hygienePrefix(cacheRoot: string, extra: readonly string[] = []): string {
  return hygienePrefixWithCacheEnv(cacheEnvFor(cacheRoot), extra);
}

function inTempTree(p: string): boolean {
  return tempRoots().some((t) => {
    const real = realPathOrSelf(t);
    return p === real || p.startsWith(`${real}${path.sep}`);
  });
}

/**
 * Whether an absolute target lands inside a sibling checkout beside
 * the project that is not one of the declared roots — a directory
 * beside the project (under a temp root) carrying `.git`. Temp is
 * scratch space, but not other projects' scratch space: edits there
 * never reach the gate. The one derivation behind the file-tool
 * guard and the shell judge's temp handling.
 */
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
