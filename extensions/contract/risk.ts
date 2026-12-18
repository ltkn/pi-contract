/**
 * Which shell commands need a human (or are refused in a scratch run): a
 * short hard-class table, deliberately not a shell-safety proof.
 *
 * Contract runs on the developer's trusted machine, attended shells with a
 * scrubbed environment (execenv.ts). This judge names the irreversible /
 * outside-this-machine classes a human would want to see — privilege
 * elevation, remote writes, installs, mutating git, credential paths,
 * literal writes into .git/.pi or outside the writable roots, code piped
 * or spelled into an executor, hidden characters — and stays silent on
 * everything else, script files included. That residual is accepted and
 * documented: a builder shell is the user's own terminal-speed tool, the
 * workspace is git-recoverable, and the human watches the builder tab.
 * (The previous 2,000-line parity judge — full bash/BSD-env/wrapper
 * emulation — was deleted: adjacent ordinary spellings bypassed every
 * sub-mechanism, so it cost complexity to sell reassurance it did not
 * provide. See CHANGELOG.)
 */
import path from "node:path";
import { hasInstallSegment, hasProtectedSegment, landingPath, realPathOrSelf } from "./git.ts";
import { inSiblingCheckout, tempRoots } from "./execenv.ts";

export interface Risk {
  reason: string;
  /** Every distinct reason across the command's segments, in order. */
  reasons?: string[];
  /** Typed scope for dialog kind-memory (install local/global/system, git destructive/normal). */
  scope?: string;
  /** Every distinct scope across a compound command's segments. */
  scopes?: string[];
  /** One simple command: single segment, no pipe/heredoc/substitution/payload. Kind-grant eligible shape. */
  simple?: boolean;
}

/** The dialog kind key's scope part: every segment's scope, sorted. */
export function riskKindScope(risk: Risk): string {
  const scopes = [...new Set(risk.scopes ?? (risk.scope ? [risk.scope] : []))].sort();
  return scopes.join(",") || "plain";
}

const HIDDEN_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;

export function hasHiddenControl(text: string): boolean {
  return HIDDEN_CONTROL.test(text);
}

export interface RiskOptions {
  cwd: string;
  /** Roots a literal write target may land in. */
  writableRoots: readonly string[];
}

/* ============================ credential naming ============================ */

const CREDENTIAL_GLOB_REPRESENTATIVES = [
  ".env",
  ".env.local",
  ".env.production",
  ".env.development",
  ".env.test",
  ".envrc",
  ".netrc",
  ".pgpass",
  ".npmrc",
  "credentials",
  "credentials.json",
  "auth.json",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
];

function globSegmentMatchesCredential(segment: string): boolean {
  const re = new RegExp(`^${segment.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
  return CREDENTIAL_GLOB_REPRESENTATIVES.some((name) => re.test(name));
}

/** Whether a word (or one path segment of it) names a credential file. */
export function isCredentialWord(word: string): boolean {
  const lower = word.toLowerCase();
  const segments = lower.split(/[/\s'";:]+/).filter(Boolean);
  const last = segments[segments.length - 1] ?? "";
  if ((last.includes("*") || last.includes("?")) && globSegmentMatchesCredential(last)) return true;
  for (const s of segments) {
    if (s === ".envrc" || s === ".netrc" || s === ".pgpass" || s === ".npmrc") return true;
    if (s === ".env") return true;
    if (s.startsWith(".env.") && !s.startsWith(".env.example") && !s.startsWith(".env.sample") && !s.startsWith(".env.template")) return true;
    if (s === ".ssh" || s === ".aws" || s === ".gnupg") return true;
    if (s.startsWith("id_rsa") || s.startsWith("id_ed25519") || s.startsWith("id_ecdsa") || s.startsWith("id_dsa")) return true;
    if (s === "credentials" || s === "credentials.json" || s === "auth.json") return true;
    if (/^service-account[^/]*\.json$/.test(s)) return true;
  }
  if (lower.includes("/.docker/") && segments.includes("config.json")) return true;
  if (lower.includes("/.kube/") && segments.includes("config")) return true;
  if (lower.includes("/gh/") && segments.includes("hosts.yml")) return true;
  return false;
}

/**
 * The read-guard credential rule, judged where bytes land: the raw spelling
 * OR its symlink-resolved landing path naming a credential file blocks.
 */
export function namesCredentialFile(cwd: string, target: string): boolean {
  if (!target) return false;
  if (isCredentialWord(target)) return true;
  try {
    return isCredentialWord(landingPath(cwd, target));
  } catch {
    return false;
  }
}

/** Whether a grep `glob` input (string or list) names a credential file. */
export function globNamesCredential(glob: unknown): boolean {
  const parts = Array.isArray(glob) ? glob : glob === undefined || glob === null ? [] : [glob];
  return parts.some((g) => typeof g === "string" && isCredentialWord(g));
}

/* ================================ lexer ================================ */

interface Segment {
  words: string[];
  redirects: { op: string; target?: string }[];
  heredoc: boolean;
  /** This segment pipes into the next (`|`, `|&`). */
  pipeToNext: boolean;
  /** Inner texts of `$(…)`, backticks, `<(…)`, `>(…)` found in this segment. */
  subs: string[];
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Scan `input` into simple commands. Quotes are removed/concatenated,
 * `${IFS}` separates words, substitutions are captured (balanced) for
 * recursive judging, heredoc bodies are skipped as data unless the segment
 * itself is an executor (judged at the segment level). Delimiters are
 * `;`, newline, `&`, `&&`, `||`, `|`.
 */
function parseSegments(input: string): Segment[] {
  const segments: Segment[] = [];
  let words: string[] = [];
  let redirects: Segment["redirects"] = [];
  let subs: string[] = [];
  let heredoc = false;
  let word = "";
  let wordStarted = false;
  let pendingRedirect: string | undefined;
  let heredocDelim: string | undefined;
  let heredocStripTabs = false;
  const flushWord = (): void => {
    if (!wordStarted) return;
    if (pendingRedirect !== undefined) {
      redirects.push({ op: pendingRedirect, target: word });
      pendingRedirect = undefined;
    } else {
      words.push(word);
    }
    word = "";
    wordStarted = false;
  };
  const flushSegment = (pipeToNext: boolean): void => {
    flushWord();
    if (pendingRedirect !== undefined) {
      redirects.push({ op: pendingRedirect });
      pendingRedirect = undefined;
    }
    if (words.length > 0 || redirects.length > 0 || subs.length > 0 || heredoc) {
      segments.push({ words, redirects, heredoc, pipeToNext, subs });
    }
    words = [];
    redirects = [];
    subs = [];
    heredoc = false;
  };
  let i = 0;
  const n = input.length;
  const captureBalanced = (start: number, open: string, close: string): { text: string; next: number } => {
    let depth = 0;
    let j = start;
    let quote = "";
    while (j < n) {
      const c = input[j];
      if (quote) {
        if (c === quote && input[j - 1] !== "\\") quote = "";
      } else if (c === "'" || c === '"') quote = c;
      else if (c === open) depth++;
      else if (c === close) {
        depth--;
        if (depth === 0) return { text: input.slice(start + 1, j), next: j + 1 };
      }
      j++;
    }
    return { text: input.slice(start + 1), next: n };
  };
  while (i < n) {
    const c = input[i];
    // Heredoc body: consume lines until the delimiter line.
    if (heredocDelim !== undefined && !wordStarted) {
      let j = input.indexOf("\n", i);
      if (j < 0) j = n;
      const line = input.slice(i, j).replace(heredocStripTabs ? /^\t+/ : /^/, "");
      i = j < n ? j + 1 : n;
      if (line.trim() === heredocDelim) heredocDelim = undefined;
      continue;
    }
    if (c === "'") {
      const end = input.indexOf("'", i + 1);
      word += end < 0 ? input.slice(i + 1) : input.slice(i + 1, end);
      wordStarted = true;
      i = end < 0 ? n : end + 1;
      continue;
    }
    if (c === '"') {
      i++;
      while (i < n && input[i] !== '"') {
        if (input[i] === "\\" && i + 1 < n && '"$`\\\n'.includes(input[i + 1])) {
          if (input[i + 1] !== "\n") word += input[i + 1];
          i += 2;
        } else if (input[i] === "$" && input[i + 1] === "(") {
          const cap = captureBalanced(i + 1, "(", ")");
          subs.push(cap.text);
          word += "$()";
          i = cap.next;
        } else {
          word += input[i];
          i++;
        }
      }
      i++;
      wordStarted = true;
      continue;
    }
    if (c === "\\") {
      if (i + 1 < n && input[i + 1] !== "\n") word += input[i + 1];
      wordStarted = true;
      i += 2;
      continue;
    }
    if (c === "$" && input[i + 1] === "(") {
      const cap = captureBalanced(i + 1, "(", ")");
      subs.push(cap.text);
      word += "$()";
      wordStarted = true;
      i = cap.next;
      continue;
    }
    if (c === "`") {
      const end = input.indexOf("`", i + 1);
      subs.push(end < 0 ? input.slice(i + 1) : input.slice(i + 1, end));
      word += "$()";
      wordStarted = true;
      i = end < 0 ? n : end + 1;
      continue;
    }
    if ((c === "<" || c === ">") && input[i + 1] === "(") {
      const cap = captureBalanced(i + 1, "(", ")");
      subs.push(cap.text);
      word += "$()";
      wordStarted = true;
      i = cap.next;
      continue;
    }
    // Unquoted ${IFS} / $IFS separates words.
    if (c === "$" && (input.startsWith("${IFS}", i) || input.startsWith("$IFS", i))) {
      flushWord();
      i += input.startsWith("${IFS}", i) ? 6 : 4;
      continue;
    }
    // Comment to end of line.
    if (c === "#" && !wordStarted) {
      const end = input.indexOf("\n", i);
      i = end < 0 ? n : end;
      continue;
    }
    // Redirects: [fd]>, [fd]>>, [fd]<, <<[-]DELIM, <<<, >|, &>, [fd]<>.
    if (c === "<" || c === ">" || (c === "&" && input[i + 1] === ">")) {
      let op = "";
      if (c === "&") {
        op = "&>";
        i += 2;
        if (input[i] === ">") {
          op = "&>>";
          i++;
        }
      } else {
        // A lone digit word immediately before is the fd — drop it.
        if (wordStarted && /^\d+$/.test(word)) {
          word = "";
          wordStarted = false;
        }
        flushWord();
        op = c;
        i++;
        if (input[i] === c) {
          op += c;
          i++;
          if (c === "<" && input[i] === "<") {
            op += "<";
            i++;
          }
        } else if (input[i] === "|" || input[i] === "&") {
          op += input[i];
          i++;
        }
      }
      if (op.startsWith("<<") && op !== "<<<") {
        heredoc = true;
        pendingRedirect = op;
        // Delimiter is the next word; consume it here and arm line skipping.
        let j = i;
        while (j < n && (input[j] === " " || input[j] === "\t")) j++;
        let delim = "";
        if (input[j] === "'" || input[j] === '"') {
          const q = input[j];
          const end = input.indexOf(q, j + 1);
          delim = end < 0 ? input.slice(j + 1) : input.slice(j + 1, end);
          j = end < 0 ? n : end + 1;
        } else {
          while (j < n && !/[\s;&|<>]/.test(input[j])) {
            delim += input[j];
            j++;
          }
        }
        heredocDelim = delim;
        heredocStripTabs = op === "<<-";
        redirects.push({ op, target: delim });
        pendingRedirect = undefined;
        i = j;
        continue;
      }
      pendingRedirect = op;
      continue;
    }
    if (c === ";" || c === "\n") {
      flushSegment(false);
      i++;
      continue;
    }
    if (c === "&" || c === "|") {
      const isPipe = c === "|";
      i += input[i + 1] === c ? 2 : 1;
      if (isPipe && input[i] === "&") i++;
      flushSegment(isPipe);
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") {
      flushWord();
      i++;
      continue;
    }
    if (c === "(" || c === ")") {
      flushSegment(false);
      i++;
      continue;
    }
    word += c;
    wordStarted = true;
    i++;
  }
  flushSegment(false);
  return segments;
}

/* ================================ peel ================================ */

interface Peeled {
  verb: string;
  verbWord: string;
  args: string[];
  elevation: boolean;
  /** -C/--git-dir/--work-tree redirection seen while peeling `git` wrappers. */
  chdirTo?: string;
  /** `executable` payload text for `-c/-e/-r` interpreters and `bash -c`. */
  payload?: string;
  unreadableVerb: boolean;
}

const KEYWORDS = new Set(["if", "then", "else", "elif", "while", "until", "do", "!", "{", "}", "coproc"]);
// `time` is peeled as a wrapper (below), not a keyword: `time -p sudo …`
// must reach the sudo, not stop at `-p` as the judged verb.

/** Skip one option's value when present (attached `=`/`-uNAME` forms never skip). */
function skipOpt(words: string[], j: number, optsWithValue: ReadonlySet<string>): number {
  const w = words[j];
  if (w.includes("=")) return j + 1;
  if (optsWithValue.has(w)) return j + 2;
  if (w.length > 2 && w.startsWith("-") && !w.startsWith("--") && optsWithValue.has(w.slice(0, 2))) return j + 1;
  return j + 1;
}

function splitWordsSimple(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  let started = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "'" || c === '"') {
      const end = text.indexOf(c, i + 1);
      cur += end < 0 ? text.slice(i + 1) : text.slice(i + 1, end);
      started = true;
      i = end < 0 ? text.length : end;
    } else if (c === " " || c === "\t") {
      if (started) {
        out.push(cur);
        cur = "";
        started = false;
      }
    } else {
      cur += c;
      started = true;
    }
  }
  if (started) out.push(cur);
  return out;
}

/** One small option/operand split: `--opt=value`, `--opt value`, `-Xvalue`, short clusters and `--`. */
interface ParsedVerbArgs {
  flags: { name: string; value?: string }[];
  operands: string[];
}

function parsedVerbArgs(args: readonly string[], valueFlags: ReadonlySet<string>): ParsedVerbArgs {
  const flags: { name: string; value?: string }[] = [];
  const operands: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      operands.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith("--") && a.length > 2) {
      const eq = a.indexOf("=");
      const name = eq >= 0 ? a.slice(0, eq) : a;
      if (eq >= 0) flags.push({ name, value: a.slice(eq + 1) });
      else if (valueFlags.has(name) && i + 1 < args.length) flags.push({ name, value: args[++i] });
      else flags.push({ name });
      continue;
    }
    if (a.startsWith("-") && a.length > 1 && a !== "-") {
      if (valueFlags.has(a) && i + 1 < args.length) {
        flags.push({ name: a, value: args[++i] });
        continue;
      }
      if (a.includes("=")) {
        const eq = a.indexOf("=");
        flags.push({ name: a.slice(0, eq), value: a.slice(eq + 1) });
        continue;
      }
      let k = 1;
      while (k < a.length) {
        const name = `-${a[k]}`;
        if (valueFlags.has(name)) {
          const rest = a.slice(k + 1);
          const value = rest.length > 0 ? rest : i + 1 < args.length ? args[++i] : undefined;
          flags.push(value !== undefined ? { name, value } : { name });
          break;
        }
        flags.push({ name });
        k++;
      }
      continue;
    }
    operands.push(a);
  }
  return { flags, operands };
}

function flagValues(parsed: ParsedVerbArgs, names: readonly string[]): string[] {
  return parsed.flags.filter((f) => names.includes(f.name) && f.value !== undefined).map((f) => f.value as string);
}

function hasFlag(parsed: ParsedVerbArgs, names: readonly string[]): boolean {
  return parsed.flags.some((f) => names.includes(f.name));
}

const CURL_VALUE_FLAGS = new Set([
  "-X", "--request", "-d", "--data", "--data-raw", "--data-binary", "--data-urlencode", "--data-ascii", "--json",
  "-F", "--form", "--form-string", "-T", "--upload-file", "-o", "--output", "-H", "--header", "-u", "--user",
  "-A", "--user-agent", "-e", "--referer", "-b", "--cookie", "-c", "--cookie-jar", "-m", "--max-time",
  "--connect-timeout", "-w", "--write-out", "-x", "--proxy", "-K", "--config", "--url", "--retry", "-E", "--cert",
  "--key", "--cacert", "--capath", "-r", "--range", "-y", "--speed-time", "-Y", "--speed-limit",
]);
const WGET_VALUE_FLAGS = new Set([
  "-O", "--output-document", "-o", "--output-file", "-P", "--directory-prefix", "--post-data", "--post-file",
  "--body-data", "--body-file", "-U", "--user-agent", "--header", "--user", "--password", "-t", "--tries",
  "-T", "--timeout", "-w", "--wait", "-Q", "--quota", "--method",
]);
const GH_VALUE_FLAGS = new Set(["-X", "--method", "-f", "--raw-field", "-F", "--field", "--input", "-H", "--header", "--hostname", "-q", "--jq", "-t", "--template", "--cache", "-p", "--preview"]);
const GIT_VALUE_FLAGS = new Set([
  "-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env", "--super-prefix", "--attr-source",
  "-m", "--message", "-F", "--file", "--author", "--date", "--format", "--pretty", "--grep", "--since", "--until",
  "-n", "--max-count", "--trailer", "-t", "--template", "--reuse-message", "--reedit-message", "--fixup", "--squash",
  "-u", "--local-user", "--pathspec-from-file", "--chmod",
]);
const GREP_VALUE_FLAGS = new Set([
  "-e", "--regexp", "-f", "--file", "-m", "--max-count", "-A", "--after-context", "-B", "--before-context", "-C", "--context",
  "--include", "--exclude", "--exclude-dir", "--label", "--color", "--colour", "-g", "--glob", "--type", "-T", "--binary-files",
]);
const RG_VALUE_FLAGS = new Set([
  ...GREP_VALUE_FLAGS, "-E", "--encoding", "--sort", "--sortr", "--path-separator", "--type-not", "--iglob", "-d", "--max-depth",
  "-j", "--threads", "-M", "--max-columns", "--color", "--colors", "--engine", "--pre", "--pre-glob",
]);
const SED_VALUE_FLAGS = new Set(["-e", "--expression", "-f", "--file", "-l", "--line-length"]);
const AWK_VALUE_FLAGS = new Set(["-F", "--field-separator", "-v", "--assign", "-f", "--file", "-e", "--source"]);
const WRITE_COPY_VALUE_FLAGS = new Set(["-t", "--target-directory", "-S", "--suffix", "-m", "--mode", "-o", "--owner", "-g", "--group", "--backup", "--context"]);
const MKDIR_VALUE_FLAGS = new Set(["-m", "--mode", "-Z", "--context"]);
const TOUCH_VALUE_FLAGS = new Set(["-d", "--date", "-r", "--reference", "-t"]);
const TRUNCATE_VALUE_FLAGS = new Set(["-s", "--size", "-r", "--reference", "--block-size"]);
const CHMOD_VALUE_FLAGS = new Set(["--reference"]);
const CHOWN_VALUE_FLAGS = new Set(["--reference", "--from"]);
const RSYNC_VALUE_FLAGS = new Set([
  "-e", "--rsh", "--rsync-path", "--exclude", "--include", "--exclude-from", "--include-from", "--filter", "-f",
  "--files-from", "--log-file", "--password-file", "--port", "--bwlimit", "--timeout", "--chmod", "--chown",
  "-T", "--temp-dir", "--partial-dir", "--backup-dir", "--suffix", "-B", "--block-size", "--max-size", "--min-size",
  "-M", "--remote-option",
]);
const TAR_VALUE_FLAGS = new Set(["-C", "--directory", "-f", "--file", "-T", "--files-from", "-X", "--exclude-from", "-b", "--blocking-factor", "--strip-components", "--transform", "--owner", "--group"]);
const UNZIP_VALUE_FLAGS = new Set(["-d", "--destination", "-x", "-P", "--password", "-I", "--zip-file"]);
const INSTALL_VALUE_FLAGS = new Set(["--prefix", "--location", "--registry", "--cache", "--tag", "--save-prefix", "--workspace", "--filter", "--dir", "--cwd"]);
const READ_PATH_VERBS = new Set(["cat", "head", "tail", "less", "more", "view", "nl", "wc", "file", "stat", "ls", "realpath", "readlink", "du", "diff", "cmp", "md5", "md5sum", "shasum", "sha1sum", "sha256sum", "strings", "hexdump", "xxd", "od", "source", ".", "open", "pbcopy", "base64", "gzip", "gunzip", "sort", "uniq", "cut", "tr", "jq", "yq"]);
const TEXT_ONLY_VERBS = new Set(["echo", "printf", "true", "false", "exit", "return", "set", "export", "declare", "local", "readonly", "typeset", "alias", "unalias", "sleep", "yes", "seq", "date", "wait", "trap"]);

function valueFlagsFor(verb: string): ReadonlySet<string> {
  switch (verb) {
    case "curl": return CURL_VALUE_FLAGS;
    case "wget": return WGET_VALUE_FLAGS;
    case "git": return GIT_VALUE_FLAGS;
    case "gh": return GH_VALUE_FLAGS;
    case "grep": case "egrep": case "fgrep": return GREP_VALUE_FLAGS;
    case "rg": return RG_VALUE_FLAGS;
    case "sed": return SED_VALUE_FLAGS;
    case "awk": case "gawk": case "mawk": return AWK_VALUE_FLAGS;
    case "cp": case "mv": case "ln": case "install": return WRITE_COPY_VALUE_FLAGS;
    case "mkdir": return MKDIR_VALUE_FLAGS;
    case "touch": return TOUCH_VALUE_FLAGS;
    case "truncate": return TRUNCATE_VALUE_FLAGS;
    case "chmod": return CHMOD_VALUE_FLAGS;
    case "chown": return CHOWN_VALUE_FLAGS;
    case "rsync": return RSYNC_VALUE_FLAGS;
    case "tar": return TAR_VALUE_FLAGS;
    case "unzip": return UNZIP_VALUE_FLAGS;
    default: return new Set<string>();
  }
}

/**
 * The words that name files for the credential rule: redirects, write
 * destinations, and the path-role operands of the verb — never free text
 * (commit messages, grep patterns, echo arguments) and never option values
 * that contain whitespace.
 */
function credentialTargetsFor(peeled: Peeled, seg: Segment): string[] {
  const targets: string[] = [];
  for (const r of seg.redirects) if (r.target) targets.push(r.target);
  targets.push(...writeTargetsFor(peeled, seg));
  const verb = peeled.verb;
  if (TEXT_ONLY_VERBS.has(verb)) return targets;
  const parsed = parsedVerbArgs(peeled.args, valueFlagsFor(verb));
  const values = parsed.flags.map((f) => f.value).filter((v): v is string => typeof v === "string");
  if (verb === "grep" || verb === "egrep" || verb === "fgrep" || verb === "rg") {
    const patternFlag = hasFlag(parsed, ["-e", "--regexp", "-f", "--file"]);
    targets.push(...(patternFlag ? parsed.operands : parsed.operands.slice(1)));
  } else if (verb === "sed" || verb === "awk" || verb === "gawk" || verb === "mawk") {
    const scriptFlag = hasFlag(parsed, ["-e", "--expression", "-f", "--file", "--source"]);
    targets.push(...(scriptFlag ? parsed.operands : parsed.operands.slice(1)));
  } else if (verb === "git") {
    const sub = parsed.operands[0] ?? "";
    const rest = parsed.operands.slice(1);
    if (sub === "grep") {
      const patternFlag = hasFlag(parsed, ["-e", "--regexp", "-f", "--file"]);
      targets.push(...(patternFlag ? rest : rest.slice(1)));
    } else if (sub === "config") {
      // The key is named; the value it sets is data, not a path.
      targets.push(...rest.slice(0, 1));
    } else if (["checkout", "switch", "branch", "tag", "remote", "stash"].includes(sub)) {
      targets.push(...rest.filter((a) => a.includes("/") || a.startsWith(".") || a.includes(":")));
    } else {
      targets.push(...rest);
    }
  } else if (READ_PATH_VERBS.has(verb)) {
    targets.push(...parsed.operands, ...values);
  } else if (verb === "find") {
    targets.push(...parsed.operands);
  } else {
    targets.push(...parsed.operands.filter((a) => !/\s/.test(a) && (a.includes("/") || a.startsWith(".") || isCredentialWord(a))));
    targets.push(...values.filter((v) => !/\s/.test(v)));
  }
  return targets;
}

/**
 * Reduce a segment's words to the command that will actually run: leading
 * assignments and shell keywords aside, common wrappers peel (`env`,
 * `timeout`, `nice`, `stdbuf`, `nohup`, `setsid`, `command`, `exec`,
 * `builtin`, `xargs`, `busybox`, `ionice`, `taskset`, `flock`), and
 * `sudo`/`doas` record elevation. Unknown wrappers are *not* recursed —
 * the residual is accepted (trusted machine), not chased.
 */
function peelVerb(rawWords: string[]): Peeled {
  let words = rawWords;
  let i = 0;
  let elevation = false;
  let chdirTo: string | undefined;
  let payload: string | undefined;
  const skipKeywords = (): void => {
    for (;;) {
      const w = words[i];
      if (w === undefined) break;
      if (KEYWORDS.has(w)) {
        i++;
        continue;
      }
      if (w === "function") {
        i += 2;
        continue;
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*\(\)$/.test(w)) {
        i++;
        continue;
      }
      break;
    }
  };
  while (i < words.length && ASSIGNMENT.test(words[i])) i++;
  skipKeywords();
  for (let guard = 0; guard < 24; guard++) {
    const w = words[i];
    if (w === undefined) break;
    const base = w.split("/").pop() ?? w;
    const rest = words.slice(i + 1);
    switch (base) {
      case "sudo":
      case "doas": {
        elevation = true;
        let j = i + 1;
        while (j < words.length && words[j].startsWith("-") && words[j] !== "--") {
          j = skipOpt(words, j, new Set(["-u", "-g", "-h", "-p", "-C", "-T", "-n", "-c", "-k"]));
        }
        if (words[j] === "--") j++;
        i = j;
        break;
      }
      case "pkexec":
      case "runuser": {
        elevation = true;
        let j = i + 1;
        while (j < words.length && words[j].startsWith("-") && words[j] !== "--") {
          j = skipOpt(words, j, new Set(["-u", "--user", "-g", "--group"]));
        }
        if (words[j] === "--") j++;
        i = j;
        break;
      }
      case "su":
      case "sg": {
        elevation = true;
        const cAt = rest.findIndex((a) => a === "-c" || (a.startsWith("-") && !a.startsWith("--") && a.includes("c")));
        if (cAt >= 0 && rest[cAt] === "-c") payload = rest[cAt + 1];
        else if (cAt >= 0) payload = rest[cAt].slice(rest[cAt].indexOf("c") + 1) || rest[cAt + 1];
        i = words.length;
        break;
      }
      case "env": {
        let j = i + 1;
        let spliced = false;
        while (j < words.length) {
          const a = words[j];
          if (ASSIGNMENT.test(a) || a === "-i" || a === "--ignore-environment" || a === "-0" || a === "-v") {
            j++;
          } else if (a === "-u" || a === "--unset") {
            j = skipOpt(words, j, new Set(["-u", "--unset"]));
          } else if (a.startsWith("-u") && a.length > 2 && !a.startsWith("--")) {
            j++;
          } else if (a === "-C" || a === "--chdir") {
            chdirTo = words[j + 1];
            j = skipOpt(words, j, new Set(["-C", "--chdir"]));
          } else if (a.startsWith("--chdir=")) {
            chdirTo = a.slice("--chdir=".length);
            j++;
          } else if (a === "-S" || a === "--split-string") {
            const parts = splitWordsSimple(words[j + 1] ?? "");
            words = [...words.slice(0, j), ...parts, ...words.slice(j + 2)];
            spliced = true;
            j = i + 1;
            break;
          } else if (a.startsWith("-") && a.length > 1 && a[1] !== "-") {
            // Short cluster: walk chars; u/C consume a value, S splices.
            let consumed = false;
            for (let k = 1; k < a.length; k++) {
              const ch = a[k];
              if (ch === "u" || ch === "C" || ch === "P") {
                if (ch === "C") chdirTo = a.slice(k + 1) || words[j + 1];
                if (k === a.length - 1) consumed = true;
                break;
              }
              if (ch === "S") {
                const restOfWord = a.slice(k + 1);
                const parts = splitWordsSimple(restOfWord || (words[j + 1] ?? ""));
                words = [...words.slice(0, j), ...parts, ...(restOfWord ? words.slice(j + 1) : words.slice(j + 2))];
                spliced = true;
                j = i + 1;
                break;
              }
            }
            if (spliced) break;
            j += consumed ? 2 : 1;
          } else if (a === "--") {
            j++;
            break;
          } else {
            break;
          }
        }
        if (spliced) {
          i = j - 1;
          // Re-peel from the spliced command position.
          i = words.findIndex((x, idx) => idx >= i && !ASSIGNMENT.test(x));
          if (i < 0) i = words.length;
        } else if (j >= words.length) {
          i = i; // bare `env`: no command follows — verb stays env (bare-print class below)
        } else {
          i = j;
        }
        break;
      }
      case "timeout": {
        let j = i + 1;
        while (j < words.length && words[j].startsWith("-") && words[j] !== "--") {
          j = skipOpt(words, j, new Set(["-k", "-s", "--kill-after", "--signal"]));
        }
        if (words[j] === "--") j++;
        i = j + 1; // duration word
        break;
      }
      case "nice": {
        let j = i + 1;
        while (j < words.length && words[j].startsWith("-") && words[j] !== "--") {
          j = skipOpt(words, j, new Set(["-n", "--adjustment"]));
        }
        if (words[j] === "--") j++;
        i = j;
        break;
      }
      case "stdbuf": {
        let j = i + 1;
        while (j < words.length && words[j].startsWith("-") && words[j] !== "--") j = skipOpt(words, j, new Set(["-i", "-o", "-e"]));
        if (words[j] === "--") j++;
        i = j;
        break;
      }
      case "ionice": {
        let j = i + 1;
        while (j < words.length && words[j].startsWith("-") && words[j] !== "--") {
          j = skipOpt(words, j, new Set(["-c", "-n", "-p", "-t"]));
          if (words[j - 1] === "-p") break; // -p names a pid; following words are not a command template — stop peeling
        }
        if (words[j] === "--") j++;
        i = j;
        break;
      }
      case "time": {
        let j = i + 1;
        while (j < words.length && words[j].startsWith("-") && words[j] !== "--") {
          j = skipOpt(words, j, new Set(["-f", "--format"]));
        }
        if (words[j] === "--") j++;
        i = j;
        break;
      }
      case "taskset": {
        let j = i + 1;
        let sawCpuList = false;
        while (j < words.length && words[j].startsWith("-") && words[j] !== "--") {
          if (words[j] === "-c" || words[j] === "--cpu-list" || (words[j].startsWith("-c") && words[j].length > 2 && !words[j].startsWith("--"))) sawCpuList = true;
          j = skipOpt(words, j, new Set(["-c", "--cpu-list", "-a"]));
        }
        if (words[j] === "--") j++;
        // The mask word is present only when -c did not already consume the list.
        i = sawCpuList ? j : j + 1;
        break;
      }
      case "flock": {
        const cAt = rest.findIndex((a) => a === "-c" || a === "--command");
        if (cAt >= 0) {
          payload = rest[cAt + 1];
          i = words.length;
        } else {
          let j = i + 1;
          while (j < words.length && words[j].startsWith("-") && words[j] !== "--") {
            j = skipOpt(words, j, new Set(["-w", "-x", "-s", "-n", "-o", "--timeout"]));
          }
          if (words[j] === "--") j++;
          i = j + 1; // lockfile word
        }
        break;
      }
      case "nohup":
      case "setsid":
      case "command":
      case "builtin": {
        i = i + 1;
        if (words[i] === "-v" || words[i] === "-V") i = words.length;
        break;
      }
      case "exec": {
        let j = i + 1;
        while (j < words.length && words[j].startsWith("-") && words[j] !== "--") {
          j = skipOpt(words, j, new Set(["-a"]));
        }
        if (words[j] === "--") j++;
        i = j;
        break;
      }
      case "xargs": {
        let j = i + 1;
        while (j < words.length && words[j].startsWith("-") && words[j] !== "--") {
          j = skipOpt(words, j, new Set(["-I", "-i", "-n", "-P", "-L", "-a", "-d", "-E", "-s", "-x", "-t", "-r", "-0", "-p", "-e"]));
        }
        if (words[j] === "--") j++;
        i = j;
        break;
      }
      case "busybox": {
        i = i + 1;
        break;
      }
      default: {
        guard = 24;
      }
    }
    while (i < words.length && ASSIGNMENT.test(words[i])) i++;
    skipKeywords();
  }
  const verbWord = words[i] ?? "";
  const verb = verbWord.split("/").pop() ?? verbWord;
  return {
    verb,
    verbWord,
    args: words.slice(i + 1),
    elevation,
    chdirTo,
    payload,
    unreadableVerb: verbWord.includes("$") || verbWord.includes("`") || verbWord.includes("$()"),
  };
}

/** The `bash -c '<payload>'` text in a peeled segment, if any. */
function shellPayload(peeled: Peeled): string | undefined {
  if (peeled.payload) return peeled.payload;
  const { verb, args } = peeled;
  if (!["bash", "sh", "zsh", "fish", "dash", "ksh"].includes(verb)) return undefined;
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (a === "--") continue;
    if (a.startsWith("-") && !a.startsWith("--") && a.includes("c")) {
      const at = a.indexOf("c");
      return at < a.length - 1 ? a.slice(at + 1) : args[k + 1];
    }
    if (!a.startsWith("-")) break;
  }
  return undefined;
}

/** First non-option words (subcommand-shaped), skipping common value-taking flags (option-aware). */
const SUBCOMMAND_VALUE_OPTS = new Set(["-C", "-c", "-u", "-g", "-h", "-p", "-f", "-t", "-n", "-k", "-w", "-j", "-a", "-d", "-L", "-m", "-P", "--git-dir", "--work-tree", "--namespace", "--context", "--profile", "--region", "--kubeconfig", "--output", "-o", "--token", "--hostname", "--account", "--project", "--zone", "--prefix", "--filter", "--cwd", "--dir", "--workspace", "-chdir", "--chdir"]);
function subcommandWords(args: readonly string[]): string[] {
  return parsedVerbArgs(args, SUBCOMMAND_VALUE_OPTS).operands.slice(0, 3);
}

/** git's own global options, and where they redirect the effective repo dir. */
function gitSubcommand(args: readonly string[]): { sub: string; rest: string[]; effectiveDir?: string } {
  let effectiveDir: string | undefined;
  let k = 0;
  while (k < args.length) {
    const a = args[k];
    if (a === "-C") {
      effectiveDir = args[k + 1] ?? effectiveDir;
      k += 2;
    } else if (a.startsWith("-C") && a.length > 2) {
      effectiveDir = a.slice(2);
      k++;
    } else if (a === "--git-dir") {
      effectiveDir = args[k + 1] ? path.dirname(args[k + 1]) : effectiveDir;
      k += 2;
    } else if (a.startsWith("--git-dir=")) {
      effectiveDir = path.dirname(a.slice("--git-dir=".length));
      k++;
    } else if (a === "--work-tree") {
      effectiveDir = args[k + 1] ?? effectiveDir;
      k += 2;
    } else if (a.startsWith("--work-tree=")) {
      effectiveDir = a.slice("--work-tree=".length);
      k++;
    } else if (a === "-c" || a === "--namespace") {
      k += 2;
    } else if (a.startsWith("-")) {
      k++;
    } else {
      break;
    }
  }
  return { sub: args[k] ?? "", rest: args.slice(k + 1), effectiveDir };
}

/* ================================ judge ================================ */

const SHELL_VERBS = new Set(["bash", "sh", "zsh", "fish", "dash", "ksh", "csh", "tcsh"]);
const INTERPRETERS = new Set(["node", "deno", "bun", "python", "python3", "py", "ruby", "perl", "php", "lua", "osascript"]);
const FETCH_VERBS = new Set(["curl", "wget"]);
const MUTATING_GIT_SUBS = new Set([
  "add", "commit", "checkout", "switch", "reset", "rebase", "merge", "cherry-pick", "revert",
  "rm", "fetch", "pull", "gc", "prune", "repack", "update-index", "maintenance", "restore", "checkout-index",
]);
const INERT_GIT_CONFIG_KEYS = new Set([
  "user.name", "user.email", "init.defaultbranch", "pull.rebase", "pull.ff",
  "fetch.prune", "color.ui", "color.diff", "color.status", "merge.conflictstyle", "advice.detachedhead",
]);

function gitDestructive(sub: string, rest: readonly string[]): boolean {
  if (rest.some((a) => a === "--hard")) return true;
  if (sub === "clean" && rest.some((a) => /^-[a-z]*[fdx]/.test(a))) return true;
  if ((sub === "checkout" || sub === "restore" || sub === "switch") && rest.includes("--")) return true;
  if (sub === "stash" && ["push", "pop", "drop", "clear", "apply"].includes(rest.find((a) => !a.startsWith("-")) ?? "push")) return true;
  if (sub === "branch" && rest.some((a) => ["-d", "-D", "--delete"].includes(a) || /^-[dD]/.test(a))) return true;
  // A tree-ish pathspec (`git restore .`) discards far more than one named
  // file: scope it destructive so a file-scoped grant never resurrects it.
  if ((sub === "restore" || sub === "checkout") && rest.some((a) => a === "." || a === "./" || a === "*" || a === ":/" || a === ":.")) return true;
  return false;
}

interface JudgeContext {
  cwd: string;
  writableRoots: readonly string[];
}

function underAny(absolute: string, roots: readonly string[]): string | undefined {
  return roots.map(realPathOrSelf).find((r) => absolute === r || absolute.startsWith(`${r}${path.sep}`));
}

type WriteVerdict = "ok" | "outside" | "protected" | "install";
function writeVerdict(target: string, ctx: JudgeContext): WriteVerdict {
  const absolute = landingPath(ctx.cwd, target);
  const root = underAny(absolute, ctx.writableRoots);
  if (root) {
    const rel = path.relative(root, absolute);
    if (hasProtectedSegment(rel)) return "protected";
    if (hasInstallSegment(rel)) return "install";
    return "ok";
  }
  // Temp is scratch — except another project's sibling checkout under a
  // temp parent, which the gate never sees.
  if (underAny(absolute, tempRoots())) {
    return inSiblingCheckout(absolute, ctx.cwd, ctx.writableRoots) ? "outside" : "ok";
  }
  return "outside";
}

const UNREADABLE_TARGET = /[$`]/;
function judgeWriteTarget(target: string, ctx: JudgeContext): Risk | undefined {
  if (UNREADABLE_TARGET.test(target)) return { reason: `writes to a path spelled with a variable or glob (${target})` };
  const verdict = writeVerdict(target, ctx);
  if (verdict === "protected") return { reason: `writes into a repository's .git or .pi (${target})` };
  if (verdict === "install") return { reason: `writes into installed dependencies (${target})` };
  if (verdict === "outside") return { reason: `writes outside the allowed folders (${target})` };
  return undefined;
}

/** Literal destination operands for the common writer verbs (option-aware; `mv` sources are write targets too). */
function writeTargetsFor(peeled: Peeled, seg: Segment): string[] {
  const targets: string[] = [];
  for (const r of seg.redirects) {
    if (r.op.includes(">") && r.target && r.target !== "/dev/null" && !r.target.startsWith("&")) targets.push(r.target);
  }
  const { verb, args } = peeled;
  const copyTargets = (parsed: ParsedVerbArgs): void => {
    const targetDir = flagValues(parsed, ["-t", "--target-directory"]).at(-1);
    if (targetDir) targets.push(targetDir);
    else if (parsed.operands.length > 0) targets.push(parsed.operands[parsed.operands.length - 1]);
  };
  switch (verb) {
    case "cp":
    case "install":
    case "ln": {
      copyTargets(parsedVerbArgs(args, WRITE_COPY_VALUE_FLAGS));
      break;
    }
    case "mv": {
      const parsed = parsedVerbArgs(args, WRITE_COPY_VALUE_FLAGS);
      copyTargets(parsed);
      // mv removes its sources: moving a file out of the allowed roots is a
      // write outside them, judged like any other destination.
      const targetDir = flagValues(parsed, ["-t", "--target-directory"]).at(-1);
      targets.push(...(targetDir ? parsed.operands : parsed.operands.slice(0, -1)));
      break;
    }
    case "tee":
    case "touch":
    case "mkdir":
    case "rmdir":
    case "truncate":
    case "rm": {
      // Per-verb value flags: `rm -r path` removes path, it does not pass it to `-r`.
      targets.push(...parsedVerbArgs(args, valueFlagsFor(verb)).operands);
      break;
    }
    case "chmod":
    case "chown": {
      const parsed = parsedVerbArgs(args, valueFlagsFor(verb));
      // `--reference` replaces the mode/owner operand: every operand is a target.
      targets.push(...(hasFlag(parsed, ["--reference"]) ? parsed.operands : parsed.operands.slice(1)));
      break;
    }
    case "dd": {
      const of = args.find((a) => a.startsWith("of="));
      if (of) targets.push(of.slice(3));
      break;
    }
    case "rsync": {
      const parsed = parsedVerbArgs(args, RSYNC_VALUE_FLAGS);
      if (parsed.operands.length > 0) targets.push(parsed.operands[parsed.operands.length - 1]);
      break;
    }
    case "sed": {
      const parsed = parsedVerbArgs(args, SED_VALUE_FLAGS);
      const inPlace = hasFlag(parsed, ["-i", "--in-place"]);
      if (inPlace) {
        const scriptFlag = hasFlag(parsed, ["-e", "--expression", "-f", "--file"]);
        targets.push(...(scriptFlag ? parsed.operands : parsed.operands.slice(1)));
      }
      break;
    }
    case "curl": {
      const parsed = parsedVerbArgs(args, CURL_VALUE_FLAGS);
      targets.push(...flagValues(parsed, ["-o", "--output"]));
      break;
    }
    case "wget": {
      const parsed = parsedVerbArgs(args, WGET_VALUE_FLAGS);
      targets.push(...flagValues(parsed, ["-O", "--output-document"]));
      break;
    }
    case "tar": {
      const parsed = parsedVerbArgs(args, TAR_VALUE_FLAGS);
      targets.push(...flagValues(parsed, ["-C", "--directory"]));
      break;
    }
    case "unzip": {
      const parsed = parsedVerbArgs(args, UNZIP_VALUE_FLAGS);
      targets.push(...flagValues(parsed, ["-d", "--destination"]));
      break;
    }
    case "git": {
      const { sub, rest } = gitSubcommand(args);
      if (sub === "clone") {
        const ops = rest.filter((a) => !a.startsWith("-"));
        if (ops.length > 1) targets.push(ops[ops.length - 1]);
        else if (ops.length === 1 && /^[^/\s]+:/.test(ops[0]) === false) targets.push(ops[0]);
      } else if (sub === "init") {
        const ops = rest.filter((a) => !a.startsWith("-"));
        if (ops.length > 0) targets.push(ops[ops.length - 1]);
      }
      break;
    }
  }
  return targets;
}

const REMOTE_SUBCOMMANDS: Record<string, Set<string>> = {
  kubectl: new Set(["apply", "create", "delete", "replace", "patch", "edit", "scale", "cp", "exec"]),
  terraform: new Set(["apply", "destroy"]),
  docker: new Set(["push", "rmi"]),
  podman: new Set(["push", "rmi"]),
  helm: new Set(["install", "upgrade", "uninstall", "delete", "rollback"]),
};

function remoteReason(peeled: Peeled): string | undefined {
  const { verb, args } = peeled;
  const firstArg = subcommandWords(args)[0] ?? "";
  if (verb === "git") {
    const { sub, rest } = gitSubcommand(args);
    if (sub === "push") return "writes somewhere remote (not this machine)";
    const subSub = rest.find((a) => !a.startsWith("-")) ?? "";
    if (sub === "remote" && ["add", "set-url", "remove", "rm"].includes(subSub)) return "writes somewhere remote (not this machine)";
    return undefined;
  }
  if (verb === "ssh" || verb === "scp") return "writes somewhere remote (not this machine)";
  if (verb === "rsync") {
    const parsed = parsedVerbArgs(args, RSYNC_VALUE_FLAGS);
    const dest = parsed.operands[parsed.operands.length - 1] ?? "";
    if (/^[^/\s]+:/.test(dest)) return "writes somewhere remote (not this machine)";
  }
  if (REMOTE_SUBCOMMANDS[verb]?.has(firstArg)) return "writes somewhere remote (not this machine)";
  if (verb === "kubectl" && firstArg === "rollout" && ["restart", "undo", "pause", "resume"].includes(subcommandWords(args)[1] ?? "")) {
    return "writes somewhere remote (not this machine)";
  }
  if (verb === "aws") {
    const words = subcommandWords(args);
    if (words[0] === "s3" && ["cp", "mv", "rm", "sync"].includes(words[1] ?? "") && args.some((a) => /^(s3|gs):\/\//.test(a))) {
      return "writes somewhere remote (not this machine)";
    }
    if (words.slice(0, 2).some((w) => /(create|delete|update|put|apply|deploy|sync|terminate|remove|modify|register|start|stop|send|publish|invoke)/.test(w))) {
      return "writes somewhere remote (not this machine)";
    }
    return undefined;
  }
  if ((verb === "npm" || verb === "pnpm" || verb === "yarn" || verb === "bun") && firstArg === "publish") return "writes somewhere remote (not this machine)";
  if (verb === "cargo" && firstArg === "publish") return "writes somewhere remote (not this machine)";
  if (verb === "gem" && firstArg === "push") return "writes somewhere remote (not this machine)";
  if (verb === "twine" && firstArg === "upload") return "writes somewhere remote (not this machine)";
  if (verb === "gh") {
    const parsed = parsedVerbArgs(args, GH_VALUE_FLAGS);
    const words = parsed.operands.slice(0, 3);
    const joined = words.join(" ");
    if (words[0] === "api") {
      const method = flagValues(parsed, ["-X", "--method"]).at(-1)?.toUpperCase();
      const writesBody = hasFlag(parsed, ["-f", "--raw-field", "-F", "--field", "--input"]);
      if (writesBody || (method !== undefined && method !== "GET")) return "writes somewhere remote (not this machine)";
    }
    if (/(release upload|release delete|pr merge|pr close|issue (close|delete|comment)|repo delete|gist delete)/.test(joined)) {
      return "writes somewhere remote (not this machine)";
    }
    return undefined;
  }
  if (verb === "curl") {
    const parsed = parsedVerbArgs(args, CURL_VALUE_FLAGS);
    const method = flagValues(parsed, ["-X", "--request"]).at(-1)?.toUpperCase();
    const uploads = hasFlag(parsed, ["-d", "--data", "--data-raw", "--data-binary", "--data-urlencode", "--data-ascii", "--json", "-F", "--form", "--form-string", "-T", "--upload-file"]);
    if (uploads || (method !== undefined && ["POST", "PUT", "PATCH", "DELETE"].includes(method))) return "writes somewhere remote (not this machine)";
    return undefined;
  }
  if (verb === "wget") {
    const parsed = parsedVerbArgs(args, WGET_VALUE_FLAGS);
    const method = flagValues(parsed, ["--method"]).at(-1)?.toUpperCase();
    if (hasFlag(parsed, ["--post-data", "--post-file", "--body-data", "--body-file"]) || (method !== undefined && method !== "GET")) {
      return "writes somewhere remote (not this machine)";
    }
  }
  return undefined;
}

function installRisk(peeled: Peeled): Risk | undefined {
  // `python3 -m pip install …` / `-m venv …` peel to the module as verb.
  if ((peeled.verb === "python" || peeled.verb === "python3" || peeled.verb === "py") && peeled.args[0] === "-m") {
    const mod = peeled.args[1];
    if (mod === "pip" || mod === "venv") return installRisk({ ...peeled, verb: mod, args: peeled.args.slice(2) });
  }
  const { verb, args } = peeled;
  const words = subcommandWords(args);
  const first = words[0] ?? "";
  const second = words[1] ?? "";
  const userland = (): Risk => ({ reason: `installs software (${verb})`, scope: "local" });
  const payload = (): Risk => ({ reason: `installs software (${verb})`, scope: "global" });
  // --user / --system / --prefix outside the tree are scored as global so
  // scope never claims "local" for an install that lands elsewhere.
  const globalFlag = hasFlag(parsedVerbArgs(args, INSTALL_VALUE_FLAGS), ["-g", "--global", "--user", "--system", "--prefix"]);
  const execFamily = verb === "npx" || verb === "bunx" || verb === "uvx" || ((verb === "npm" || verb === "pnpm" || verb === "yarn" || verb === "bun") && (first === "dlx" || first === "exec"));
  if (execFamily) return userland();
  if ((verb === "npm" || verb === "pnpm" || verb === "yarn" || verb === "bun") && ["install", "add", "i", "ci"].includes(first)) return globalFlag ? payload() : userland();
  if ((verb === "pip" || verb === "pip3") && first === "install") return globalFlag ? payload() : userland();
  if (verb === "uv" && ((first === "pip" && second === "install") || first === "add" || first === "sync" || first === "tool" )) return globalFlag ? payload() : userland();
  if (verb === "pipx" && first === "install") return payload();
  if (verb === "venv") return userland();
  if (verb === "poetry" && (first === "add" || first === "install")) return userland();
  if (verb === "cargo" && first === "add") return userland();
  if (verb === "cargo" && first === "install") return payload();
  if (verb === "go" && first === "install") return payload();
  if (verb === "deno" && (first === "install" || first === "add")) return globalFlag ? payload() : userland();
  if ((verb === "apt" || verb === "apt-get" || verb === "brew" || verb === "gem") && first === "install") {
    return { reason: `installs software (${verb})`, scope: "system" };
  }
  if ((verb === "dnf" || verb === "yum" || verb === "pacman") && (["install", "add"].includes(first) || args.includes("-S"))) {
    return { reason: `installs software (${verb})`, scope: "system" };
  }
  return undefined;
}

function mutatingGitReason(peeled: Peeled, ctx: JudgeContext): Risk | undefined {
  if (peeled.verb !== "git") return undefined;
  const { sub, rest, effectiveDir } = gitSubcommand(peeled.args);
  // Disposable-copy exemption (ct_try scratch): git there is the experiment.
  // Keyed on the *effective* repo dir — `-C`/`--git-dir`/`--work-tree`/
  // `env -C` redirections are resolved, so `git -C /real/repo reset --hard`
  // from a scratch cwd is judged like the destructive command it is.
  const eff = peeled.chdirTo ?? effectiveDir;
  // Canonicalise via the parent (which exists) so a not-yet-created scratch
  // leaf still compares equal to its temp root (/var vs /private/var).
  const effAbs = eff ? landingPath(ctx.cwd, eff) : landingPath(path.dirname(ctx.cwd), path.basename(ctx.cwd));
  // Exempt only in disposable temp (a scratch copy): the builder's own repo
  // is a writable root but its git state is the human's history — judged.
  const exempt = underAny(effAbs, tempRoots()) !== undefined;
  // `git config --global` and friends act outside any repo: never exempt.
  const outsideRepo = rest.some((a) => ["--global", "--system", "--file"].includes(a) || a.startsWith("--file="));
  if (exempt && !outsideRepo) return undefined;
  const gitState = (what: string): Risk => ({
    reason: `modifies git state in the repository (${what})`,
    scope: `${sub}:${gitDestructive(sub, rest) ? "destructive" : "normal"}`,
  });
  if (sub === "config") {
    const nonOpts = rest.filter((a) => !a.startsWith("-"));
    const mutating =
      rest.some((a) => ["--unset", "--unset-all", "--remove-section", "--rename-section", "--add"].includes(a)) || nonOpts.length >= 2;
    if (!mutating) return undefined;
    const key = (nonOpts[0] ?? "").toLowerCase();
    if (outsideRepo || !INERT_GIT_CONFIG_KEYS.has(key)) {
      return { reason: `sets persistent git config ${key || "(global)"} (executes on future git commands)` };
    }
    return { reason: "writes into a repository's .git/config (git config)", scope: "config:repo-inert" };
  }
  if (sub === "branch" && rest.some((a) => ["-d", "-D", "-m", "-M", "-c", "-C", "--delete", "--move", "--copy"].includes(a) || /^-[dDmMcC]/.test(a))) {
    return gitState("git branch");
  }
  if (sub === "stash") {
    const ss = rest.find((a) => !a.startsWith("-")) ?? "";
    return ["list", "show"].includes(ss) ? undefined : gitState("git stash");
  }
  if (sub === "clean") {
    const dryRun = rest.some((a) => a === "--dry-run" || /^-[a-z]*n/.test(a));
    return dryRun ? undefined : gitState("git clean");
  }
  if (sub === "tag") {
    const creating = rest.some((a) => ["-d", "-a", "-m", "-f", "-s", "-u", "--delete", "--annotate", "--message", "--force", "--sign", "--local-user"].includes(a) || /^-[da]/.test(a));
    if (creating) return gitState("git tag");
    const listing = rest.some((a) => ["-l", "--list", "--points-at", "--contains", "--no-contains", "--merged", "--no-merged"].includes(a));
    if (listing) return undefined;
    return rest.some((a) => !a.startsWith("-")) ? gitState("git tag") : undefined;
  }
  if (sub === "worktree") {
    const ss = rest.find((a) => !a.startsWith("-")) ?? "";
    return ss === "list" ? undefined : gitState("git worktree");
  }
  if (sub === "remote") {
    const ss = rest.find((a) => !a.startsWith("-")) ?? "";
    return ["update", "prune", "set-head", "rename"].includes(ss) ? gitState("git remote") : undefined;
  }
  if (sub === "submodule") {
    const ss = rest.find((a) => !a.startsWith("-")) ?? "";
    return ["update", "sync", "init"].includes(ss) ? gitState("git submodule") : undefined;
  }
  return MUTATING_GIT_SUBS.has(sub) ? gitState(`git ${sub}`) : undefined;
}

function judgeSegment(seg: Segment, ctx: JudgeContext): Risk | undefined {
  const peeled = peelVerb(seg.words);
  if (peeled.unreadableVerb) {
    return { reason: `runs a command named by a variable or substitution (${peeled.verbWord}), whose identity cannot be read from the text` };
  }
  if (peeled.elevation) return { reason: "uses sudo" };
  // Credential paths judged where bytes land (symlink aliases included),
  // over path-role operands only — free text (commit messages, grep
  // patterns, echo arguments) and option values with whitespace are not
  // paths and never ask.
  if (credentialTargetsFor(peeled, seg).some((w) => w && !/\s/.test(w) && (isCredentialWord(w) || namesCredentialFile(ctx.cwd, w)))) {
    return { reason: "touches a credential file" };
  }
  // Text-as-code executors: the payload is the command; a human sees it.
  if (peeled.verb === "eval") return { reason: "evaluates code supplied as text (eval)" };
  if (peeled.verb === "source" || peeled.verb === ".") return { reason: "sources a file as shell code (source)" };
  const payload = shellPayload(peeled);
  if (payload !== undefined && (SHELL_VERBS.has(peeled.verb) || peeled.payload !== undefined)) {
    // Shells: judge the payload as its own command list; a clean payload
    // (`bash -c 'cargo test'`) stays unasked, a judged one propagates.
    const inner = judgeList(parseSegments(payload), ctx);
    if (inner) return inner;
  }
  if (peeled.verb === "osascript") {
    return { reason: "runs a script through osascript, which executes commands in other applications" };
  }
  if (INTERPRETERS.has(peeled.verb)) {
    const hasCodeFlag = peeled.args.some((a) => a === "-e" || a === "-c" || a === "-r" || a === "--eval" || a === "-pe" || (a.startsWith("-e") && a.length > 2 && !a.startsWith("--")) );
    const denoEval = peeled.verb === "deno" && peeled.args[0] === "eval";
    const nodePrint = peeled.verb === "node" && peeled.args.some((a) => a === "-p" || a === "--print");
    if (hasCodeFlag || denoEval || nodePrint || seg.heredoc) return { reason: `runs inline code supplied as a command-line payload (${peeled.verb})` };
  }
  if (seg.heredoc && (SHELL_VERBS.has(peeled.verb) || INTERPRETERS.has(peeled.verb))) {
    return { reason: "reads its script from stdin, which cannot be judged from the text" };
  }
  // Bare environment printing (the spawn env is already scrubbed; this
  // names the deliberate act, not a derivation model).
  if (peeled.verb === "env" && peeled.args.every((a) => ASSIGNMENT.test(a))) {
    return { reason: "would print the environment (which may include credentials)" };
  }
  if (peeled.verb === "printenv" && (peeled.args.length === 0 || peeled.args.some((a) => /(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|CREDENTIAL|PRIVATE_?KEY|DATABASE_URL|DATABASE_URI|DB_URL|DSN)/i.test(a)))) {
    return { reason: "would print the environment (which may include credentials)" };
  }
  if ((peeled.verb === "echo" || peeled.verb === "printf") && peeled.args.some((a) => /\$\{?\s*[A-Za-z_]*?(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|CREDENTIAL)|DATABASE_URL|DATABASE_URI/.test(a))) {
    return { reason: "would print a credential variable" };
  }
  if ((peeled.verb === "export" || peeled.verb === "declare" || peeled.verb === "typeset") && peeled.args.length === 0) {
    return { reason: "would print the environment (which may include credentials)" };
  }
  const remote = remoteReason(peeled);
  if (remote) return { reason: remote };
  const gitMut = mutatingGitReason(peeled, ctx);
  if (gitMut) return gitMut;
  const install = installRisk(peeled);
  if (install) return install;
  // `find … -exec cmd …`: judge the exec'd command as its own segment.
  if (peeled.verb === "find") {
    const execAt = peeled.args.findIndex((a) => a === "-exec" || a === "-execdir" || a === "-ok" || a === "-okdir");
    if (execAt >= 0) {
      const innerWords = peeled.args.slice(execAt + 1).filter((a) => a !== ";" && a !== "+");
      const inner = judgeSegment({ words: innerWords, redirects: [], heredoc: false, pipeToNext: false, subs: [] }, ctx);
      if (inner) return inner;
    }
    const fileWriters = peeled.args.filter((a) => ["-delete", "-fprint", "-fprint0", "-fprintf", "-fls"].includes(a));
    if (fileWriters.length > 0) {
      const at = peeled.args.indexOf(fileWriters[0]);
      const target = peeled.args[at + 1];
      if (target && !target.startsWith("-")) {
        const hit = judgeWriteTarget(target, ctx);
        if (hit) return hit;
      } else {
        return { reason: `writes via find ${fileWriters[0]} at a path that cannot be read from the text` };
      }
    }
  }
  // Hard-link creation from a source outside the writable roots (or inside
  // installed dependencies) shares an inode with files the change does not
  // own — editing the link later would rewrite the source. Symbolic links
  // share nothing and stay path-judged only.
  {
    const hardlinkCreate =
      (peeled.verb === "ln" && !peeled.args.some((a) => a === "-s" || a === "--symbolic" || /^-[a-zA-Z]*s/.test(a))) ||
      (peeled.verb === "cp" && peeled.args.some((a) => a === "-l" || (!a.startsWith("--") && /^-[a-zA-Z]*l/.test(a))));
    if (hardlinkCreate) {
      const operands = peeled.args.filter((a) => !a.startsWith("-") || a === "-");
      for (const src of operands.slice(0, -1)) {
        if (writeVerdict(src, ctx) !== "ok") return { reason: `creates a hard link to ${src}, sharing its inode (${src})` };
      }
    }
  }
  // Reading *from* installed dependencies as a copy/link source is judged
  // like writing into them: the copy would otherwise launder library bytes
  // into source (and hardlink the two together).
  if (peeled.verb === "cp" || peeled.verb === "mv" || peeled.verb === "ln" || peeled.verb === "install") {
    const operands = peeled.args.filter((a) => !a.startsWith("-") || a === "-");
    const sources = operands.slice(0, -1);
    for (const src of sources) {
      if (writeVerdict(src, ctx) === "install") return { reason: `writes into installed dependencies (${src})` };
    }
  }
  // Literal write destinations (redirects + writer-verb operands).
  for (const target of writeTargetsFor(peeled, seg)) {
    if (!target || target === "/dev/null") continue;
    const hit = judgeWriteTarget(target, ctx);
    if (hit) return hit;
  }
  // Substitutions are commands of their own, judged recursively.
  for (const sub of seg.subs) {
    const inner = judgeList(parseSegments(sub), ctx);
    if (inner) return inner;
  }
  return undefined;
}

function isExecutorVerb(verb: string): boolean {
  return SHELL_VERBS.has(verb) || INTERPRETERS.has(verb);
}

/** Judge a segment list (one command line): aggregate every segment's risks. */
function judgeList(segments: Segment[], ctx: JudgeContext): Risk | undefined {
  const risks: Risk[] = [];
  let fetched = false;
  let inPipeline = false;
  let curCwd = ctx.cwd;
  for (const seg of segments) {
    const peeled = peelVerb(seg.words);
    if (fetched && inPipeline && isExecutorVerb(peeled.verb)) {
      risks.push({ reason: "pipes a downloaded script into a shell" });
    }
    if (FETCH_VERBS.has(peeled.verb)) fetched = true;
    inPipeline = seg.pipeToNext;
    if (!seg.pipeToNext) fetched = false;
    const risk = judgeSegment(seg, { ...ctx, cwd: curCwd });
    if (risk) risks.push(risk);
    // A literal `cd <dir>` moves the landing place of later segments.
    if (peeled.verb === "cd") {
      const dest = peeled.args.find((a) => !a.startsWith("-"));
      if (dest && dest !== "-" && !dest.includes("$")) curCwd = landingPath(curCwd, dest);
    }
  }
  if (risks.length === 0) return undefined;
  const reasons = [...new Set(risks.flatMap((r) => r.reasons ?? [r.reason]))];
  const scopes = [...new Set(risks.flatMap((r) => [r.scope, ...(r.scopes ?? [])].filter((s): s is string => Boolean(s))))];
  const simple =
    segments.length === 1 &&
    !segments[0].pipeToNext &&
    segments[0].subs.length === 0 &&
    !segments[0].heredoc &&
    shellPayload(peelVerb(segments[0].words)) === undefined;
  return {
    reason: reasons.join("; "),
    reasons,
    ...(scopes.length > 0 ? { scopes, scope: scopes[0] } : {}),
    simple,
  };
}

/**
 * The one rule for which shell commands need a human (or are refused in a
 * scratch run). See the module header for what this deliberately does not
 * claim: it is a hard-class table over shell text on a trusted machine,
 * not a sandbox and not a proof.
 */
export function commandRisk(command: string, options: RiskOptions): Risk | undefined {
  if (hasHiddenControl(command)) return { reason: "contains hidden control or bidi characters" };
  const ctx: JudgeContext = { cwd: options.cwd, writableRoots: options.writableRoots };
  return judgeList(parseSegments(command), ctx);
}

