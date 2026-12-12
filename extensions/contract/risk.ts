/**
 * The one rule for which shell commands need a human (or are refused in a
 * scratch run): a remote write, a tool acting with the user's logins,
 * privilege elevation, a script piped into a shell, an install, a credential
 * file, hidden characters, or a literal write target outside the writable
 * roots. A write target spelled with a variable, glob, `~`, or brace
 * expansion is also named — its landing place cannot be read from the text.
 * This is a heuristic over shell text, never a sandbox; where an OS sandbox
 * wraps the command, only what a sandbox cannot contain is named.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hasProtectedSegment, landingPath, realPathOrSelf } from "./git.ts";

export interface Risk {
  reason: string;
}

const HIDDEN_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;

export function hasHiddenControl(text: string): boolean {
  return HIDDEN_CONTROL.test(text);
}

export interface RiskOptions {
  cwd: string;
  /** Roots a literal write target may land in. */
  writableRoots: readonly string[];
  /** True when an OS sandbox already bounds writes: write targets are not re-read from text. */
  sandboxed?: boolean;
}

const CREDENTIAL_PATTERNS: RegExp[] = [
  /\.env(\.\w+)?\b/,
  /\.ssh\b/,
  /\bid_rsa\b/,
  /\bid_ed25519\b/,
  /\.aws\//,
  /\.gnupg\//,
  /(^|[\s/])credentials(\.json)?\b/,
  /\bauth\.json\b/,
  /service-account[^/\s]*\.json/,
];

const REMOTE_WRITE =
  /(^|[\s;&|])ssh\s|\bscp\s|\bgit\s+(push|remote\s+(add|set-url|remove))\b|\bkubectl\s+(apply|delete|create|replace)\b|\bterraform\s+(apply|destroy)\b|\bdocker\s+(push|rmi)\b|\baws\s+\S+\s+\S*(create|delete|update|put|apply|deploy)\b/;

const INSTALL =
  /\b(npm|pnpm|yarn|bun)\s+(install|add|i|dlx)\b|\bpip3?\s+install\b|\bcargo\s+add\b|\bapt(-get)?\s+install\b|\bbrew\s+install\b/;

const PIPE_TO_SHELL = /\b(curl|wget)\b[^|]*\|\s*(sudo\s+)?(bash|sh|zsh|fish)\b/;
const ELEVATION = /(^|[;&|]\s*)sudo\b/;

/** Split a command into simple segments on shell separators, respecting quotes. */
function segments(command: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote: string | undefined;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      current += ch;
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ";" || ch === "&" || ch === "|" || ch === "\n") {
      if (current.trim()) out.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

/** Whitespace-split one segment, keeping quoted runs as one word. */
function words(segment: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote: string | undefined;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote) {
      if (ch === quote) quote = undefined;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) out.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (current) out.push(current);
  return out;
}

const UNREADABLE_TARGET = /[$`~*{?[]/;

/** Literal write targets named by one segment: redirects, `tee`, `sed -i` files, and writer operands. */
function writeTargets(ws: string[]): string[] {
  const targets: string[] = [];
  for (let i = 0; i < ws.length; i++) {
    const word = ws[i];
    if (word === ">" || word === ">>") {
      const next = ws[i + 1];
      if (next && !next.startsWith("&")) targets.push(next);
    } else if (/^>>?\S/.test(word) && word.length > 1) {
      targets.push(word.replace(/^>>?/, ""));
    }
  }
  const verb = ws.find((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
  if (verb === "tee") {
    for (const w of ws.slice(ws.indexOf("tee") + 1)) if (!w.startsWith("-")) targets.push(w);
  }
  if ((verb === "sed" || verb === "perl") && ws.some((w) => w === "-i" || w.startsWith("-i"))) {
    const last = ws[ws.length - 1];
    if (last && last !== verb) targets.push(last);
  }
  if (verb && ["cp", "mv", "rm", "mkdir", "touch", "install", "ln", "chmod", "chown"].includes(verb)) {
    for (const w of ws.slice(ws.indexOf(verb) + 1)) if (!w.startsWith("-")) targets.push(w);
  }
  return targets.filter((t) => !t.startsWith("&") && t !== "/dev/null");
}

const CREDENTIAL_VAR = /\$(?:\{)?[A-Za-z_][A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWD|PASSWORD|CREDENTIAL|AUTH)[A-Za-z0-9_]*\}?/i;
const ENV_READ = /\b(environ|getenv|process\.env)\b/;
const ENV_PRINT_WORD = /\b(print|echo|console|puts|pprint|log)\b/;

/**
 * Would this command *print* the environment (or a credential value from it)
 * rather than merely use it? Using a key — `curl -H "Authorization: Bearer
 * $API_KEY"` — is allowed; `env`, `printenv`, `echo $API_KEY`,
 * `python -c "print(os.environ)"` are not. In a shared process this is a
 * speed bump, not a boundary: it keeps credential values out of transcripts
 * and answers without scrubbing the environment commands legitimately use.
 */
export function envLeakReason(command: string): string | undefined {
  for (const segment of segments(command)) {
    const ws = words(segment);
    let verbIndex = 0;
    while (verbIndex < ws.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(ws[verbIndex]) || ws[verbIndex] === "command")) verbIndex++;
    const verb = ws[verbIndex];
    const rest = ws.slice(verbIndex + 1);

    if (verb === "printenv") return "would print the environment (which may include credentials)";
    if (verb === "env") {
      let i = 0;
      while (i < rest.length) {
        const word = rest[i];
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word) || word === "-i" || word === "-0" || word === "--ignore-environment" || word === "--") {
          i++;
        } else if (word === "-u" || word === "--unset" || word === "-C" || word === "--chdir") {
          i += 2;
        } else {
          break;
        }
      }
      if (i >= rest.length) return "would print the environment (which may include credentials)";
    }
    if (verb === "set" && rest.length === 0) return "would print shell variables";
    if ((verb === "export" || verb === "declare" || verb === "typeset") && rest.some((w) => /^-[a-z]*[px]/.test(w))) {
      return "would print exported shell variables";
    }
    if (verb === "compgen" && rest.some((w) => /^-[a-z]+$/.test(w) && (w.includes("e") || w.includes("v")))) {
      return "would list shell variable names";
    }
    if (verb === "ps" && rest.some((w) => /^-?[a-z]+$/.test(w) && w.replace("-", "").includes("e"))) {
      return "would print process environments (which may include credentials)";
    }
    if (/\$\{!/.test(segment)) return "would expand variable names indirectly";
    if (/\/[^\s]*environ\b/.test(segment)) return "would read a process environment file";
    if (CREDENTIAL_VAR.test(segment) && verb && ["echo", "printf", "cat", "head", "tail", "less", "more", "tee"].includes(verb)) {
      return "would print a credential variable's value";
    }
    if (ENV_READ.test(segment) && ENV_PRINT_WORD.test(segment)) {
      return "would print environment values (which may include credentials)";
    }
  }
  return undefined;
}

type WriteVerdict = "ok" | "outside" | "protected";

/**
 * Judge a write target where its bytes land: symlinks followed, roots
 * resolved alike. A target inside a repository root but under its `.git` or
 * `.pi` is protected even though the root is writable — hooks, git config
 * and Contract's state are never a shell's to write. The temp roots are
 * exempt (a scratch copy's own `.git` is the scratch's), but a real
 * repository root wins over the exemption when a repo sits under the temp
 * directory: the first matching non-temp root decides.
 */
function writeVerdict(target: string, cwd: string, roots: readonly string[]): WriteVerdict {
  const absolute = landingPath(cwd, target);
  if (absolute === "/dev/null") return "ok";
  const under = (root: string) => absolute === root || absolute.startsWith(`${root}${path.sep}`);
  const tempRoots = new Set([fsRealTmp(), realPathOrSelf("/tmp")]);
  for (const root of roots) {
    const real = realPathOrSelf(root);
    if (tempRoots.has(real)) continue;
    if (under(real)) return hasProtectedSegment(path.relative(real, absolute)) ? "protected" : "ok";
  }
  if (roots.some((root) => tempRoots.has(realPathOrSelf(root)) && under(realPathOrSelf(root)))) return "ok";
  return under(fsRealTmp()) ? "ok" : "outside";
}

let cachedTmp: string | undefined;
function fsRealTmp(): string {
  cachedTmp ??= (() => {
    try {
      return fs.realpathSync(os.tmpdir());
    } catch {
      return os.tmpdir();
    }
  })();
  return cachedTmp;
}

export function commandRisk(command: string, options: RiskOptions): Risk | undefined {
  if (hasHiddenControl(command)) return { reason: "contains hidden control or bidi characters" };
  if (PIPE_TO_SHELL.test(command)) return { reason: "pipes a downloaded script into a shell" };
  if (ELEVATION.test(command)) return { reason: "uses sudo" };
  if (INSTALL.test(command)) return { reason: "installs software" };
  if (CREDENTIAL_PATTERNS.some((pattern) => pattern.test(command))) return { reason: "touches a credential file" };
  const envLeak = envLeakReason(command);
  if (envLeak) return { reason: envLeak };
  if (REMOTE_WRITE.test(command)) return { reason: "writes somewhere remote (not this machine)" };
  if (options.sandboxed) return undefined;
  // After a cd/pushd/popd segment the command's directory is unknown (each
  // segment is judged from its text alone), so a later relative target
  // cannot be judged where it lands — ask, like an unreadable spelling.
  let directoryKnown = true;
  for (const segment of segments(command)) {
    const ws = words(segment);
    const verbIndex = ws.findIndex((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
    const verb = (verbIndex >= 0 ? ws[verbIndex] : "").replace(/^\(+/, "");
    if (["cd", "pushd", "popd"].includes(verb) || (verb === "builtin" && ws[verbIndex + 1] === "cd")) {
      directoryKnown = false;
      continue;
    }
    for (const target of writeTargets(ws)) {
      if (UNREADABLE_TARGET.test(target)) {
        return { reason: `writes to a path spelled with a variable or glob (${target})` };
      }
      if (!directoryKnown && !path.isAbsolute(target)) {
        return { reason: `writes to a relative path after cd, whose directory is unknown (${target})` };
      }
      const verdict = writeVerdict(target, options.cwd, options.writableRoots);
      if (verdict === "protected") {
        return { reason: `writes into a repository's .git or .pi (${target})` };
      }
      if (verdict === "outside") {
        return { reason: `writes outside the allowed folders (${target})` };
      }
    }
  }
  return undefined;
}
