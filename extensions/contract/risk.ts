/**
 * The one rule for which shell commands need a human (or are refused in a
 * scratch run): a remote write, a tool acting with the user's logins,
 * privilege elevation, a script piped into a shell, an install, a credential
 * file, hidden characters, printing the environment, or a literal write
 * target outside the writable roots. A write target spelled with a variable,
 * glob, `~`, or brace expansion is also named — its landing place cannot be
 * read from the text.
 *
 * The command is lexed as shell, not matched as raw text: quotes are removed
 * and concatenated (`g''it` is `git`), `${IFS}` separates words, wrapper
 * verbs (`env`, `timeout`, `sudo`, `xargs`, …) peel to the real verb,
 * redirects include fd forms (`2>file`), heredoc bodies are data unless fed
 * to a shell, and `$(…)`/backtick/process substitutions are judged as
 * commands of their own. This is still a heuristic over shell text, never a
 * sandbox; where an OS sandbox wraps the command, only what a sandbox
 * cannot contain is named.
 *
 * Sandbox-first policy: where a sandbox wraps the command it is the write
 * boundary, and this module judges only the non-write risks above. The
 * write-target judging below is the frozen, degraded unsandboxed mode —
 * new shell spellings there are wontfix by policy (an unreadable write
 * target simply asks). Extend the lexer for risks a sandbox cannot
 * contain, never for unsandboxed write variants.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hasInstallSegment, hasProtectedSegment, landingPath, realPathOrSelf } from "./git.ts";
import { inSiblingCheckout, tempRoots } from "./sandbox.ts";

export interface Risk {
  reason: string;
  /**
   * Every distinct reason across the command's segments, in order
   * (a compound command aggregates; a single-risk command carries just
   * its own). Consumers that need per-class judgement — ct_try's
   * self-sandboxing pass above all — read this, never the joined
   * headline: judging only the first segment let later segments
   * (a push, a sudo) ride through unnamed behind a benign first risk.
   */
  reasons?: string[];
  /**
   * The OS sandbox cannot contain this command's legitimate work (it must
   * write a repository's `.git`, install system-wide, elevate, or runs a
   * toolchain that sandboxes itself): an approved command runs unwrapped
   * rather than denied by the sandbox. Everything else an approver allows
   * stays wrapped — approval is consent to the judged risk, not a sandbox
   * holiday.
   */
  sandboxIncompatible?: boolean;
  /**
   * Typed scope of the risk, for dialog kind-memory: "local" vs "global"
   * vs "system" installs must never share an "always this kind" grant
   * (they previously collided on one reason string). Absent = unscoped.
   */
  scope?: string;
  /** Every distinct scope across a compound command's segments (judgeList). */
  scopes?: string[];
  /**
   * The whole command line is one simple command: a single segment, no
   * pipe, no heredoc, no command/process substitution, and no nested
   * `bash -c` payload risks. Guards use this as the only shape eligible
   * for kind-approval and for unwrapped (sandbox-incompatible) execution:
   * a compound's unjudged tail (a script file) must never inherit either.
   */
  simple?: boolean;
}

/** The dialog kind key's scope part: every segment's scope plus the wrap dimension, so a kind grant can never resurrect a differently-scoped tail. */
export function riskKindScope(risk: Risk): string {
  const scopes = [...new Set(risk.scopes ?? (risk.scope ? [risk.scope] : []))].sort();
  return `${scopes.join(",") || "plain"}|${risk.sandboxIncompatible ? "unwrapped" : "wrapped"}`;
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

/* ================================ lexer ================================ */

interface Segment {
  words: string[];
  redirects: { op: string; target?: string }[];
  heredoc: boolean;
  pipeToNext: boolean;
  subs: Segment[][];
  raw: string;
}

/**
 * Scan `input` into simple commands. Substitutions (`$(…)`, backticks,
 * `<(…)`) are parsed recursively and attached to the segment whose word
 * contained them; heredoc bodies are skipped as data (the segment records
 * that it had one). Quotes are removed with concatenation, backslash escapes
 * resolved, and unquoted `${IFS}`/`$IFS` treated as whitespace.
 */
function parseSegments(input: string): Segment[] {
  const segments: Segment[] = [];
  const n = input.length;
  let i = 0;
  let word = "";
  let wordStarted = false;
  let words: string[] = [];
  let redirects: Segment["redirects"] = [];
  let heredoc = false;
  let subs: Segment[][] = [];
  let segStart = 0;
  let pendingRedirect: string | undefined;
  let afterRedirect = false;
  const heredocs: { delim: string; stripTabs: boolean }[] = [];
  let heredocDelimFor: { stripTabs: boolean } | undefined;

  const flushWord = (): void => {
    if (!wordStarted) return;
    const value = word;
    word = "";
    wordStarted = false;
    afterRedirect = false;
    if (pendingRedirect !== undefined) {
      redirects.push({ op: pendingRedirect, target: value });
      if (pendingRedirect === "<<" || pendingRedirect === "<<-") {
        heredoc = true;
        if (heredocDelimFor) heredocs.push({ delim: value, stripTabs: heredocDelimFor.stripTabs });
        heredocDelimFor = undefined;
      }
      pendingRedirect = undefined;
    } else {
      words.push(value);
    }
  };
  const finishSegment = (pipeToNext: boolean): void => {
    flushWord();
    if (words.length > 0 || redirects.length > 0) {
      segments.push({ words, redirects, heredoc, pipeToNext, subs, raw: input.slice(segStart, i) });
    }
    words = [];
    redirects = [];
    heredoc = false;
    subs = [];
    pendingRedirect = undefined;
    afterRedirect = false;
  };
  /** Capture a parenthesised span starting just after the opening `(` at `from`; returns inner text and the index past `)`. */
  const captureParens = (from: number): { inner: string; end: number } => {
    let depth = 1;
    let j = from;
    let quote: string | undefined;
    while (j < n) {
      const c = input[j];
      if (quote) {
        if (c === "\\") {
          j += 2;
          continue;
        }
        if (c === quote) quote = undefined;
        j++;
        continue;
      }
      if (c === "'" || c === '"') {
        quote = c;
        j++;
        continue;
      }
      if (c === "\\") {
        j += 2;
        continue;
      }
      if (c === "(") depth++;
      else if (c === ")") {
        depth--;
        if (depth === 0) break;
      }
      j++;
    }
    return { inner: input.slice(from, j), end: Math.min(j + 1, n) };
  };
  const captureSubstitution = (openLen: number): void => {
    const { inner, end } = captureParens(i + openLen);
    subs.push(parseSegments(inner));
    word += input.slice(i, end);
    wordStarted = true;
    i = end;
  };
  const skipHeredocBodies = (): void => {
    for (const hd of heredocs.splice(0)) {
      while (i < n) {
        const nl = input.indexOf("\n", i);
        const lineEnd = nl < 0 ? n : nl;
        let line = input.slice(i, lineEnd);
        if (hd.stripTabs) line = line.replace(/^\t+/, "");
        i = nl < 0 ? n : nl + 1;
        if (line.replace(/\r$/, "") === hd.delim) break;
      }
    }
  };

  while (i < n) {
    const ch = input[i];
    // Unquoted ${IFS}/$IFS is whitespace to the shell.
    if (ch === "$" && (input.startsWith("${IFS}", i) || (input.startsWith("$IFS", i) && !/[A-Za-z0-9_]/.test(input[i + 4] ?? "")))) {
      flushWord();
      i += input.startsWith("${IFS}", i) ? 6 : 4;
      continue;
    }
    if (ch === "$" && input[i + 1] === "(") {
      captureSubstitution(2);
      continue;
    }
    if (ch === "$" && input[i + 1] === "'") {
      wordStarted = true;
      i += 2;
      while (i < n && input[i] !== "'") {
        if (input[i] === "\\" && i + 1 < n) {
          const esc = input[i + 1];
          word += esc === "n" ? "\n" : esc === "t" ? "\t" : esc;
          i += 2;
        } else {
          word += input[i];
          i++;
        }
      }
      i++;
      continue;
    }
    if (ch === "`") {
      const close = input.indexOf("`", i + 1);
      const end = close < 0 ? n : close + 1;
      subs.push(parseSegments(input.slice(i + 1, close < 0 ? n : close)));
      word += input.slice(i, end);
      wordStarted = true;
      i = end;
      continue;
    }
    if (ch === "'") {
      wordStarted = true;
      i++;
      while (i < n && input[i] !== "'") {
        word += input[i];
        i++;
      }
      i++;
      continue;
    }
    if (ch === '"') {
      wordStarted = true;
      i++;
      while (i < n && input[i] !== '"') {
        const c = input[i];
        if (c === "\\" && i + 1 < n && ['"', "\\", "$", "`", "\n"].includes(input[i + 1])) {
          if (input[i + 1] !== "\n") word += input[i + 1];
          i += 2;
          continue;
        }
        if (c === "$" && input[i + 1] === "(") {
          const { inner, end } = captureParens(i + 2);
          subs.push(parseSegments(inner));
          word += input.slice(i, end);
          i = end;
          continue;
        }
        if (c === "`") {
          const close = input.indexOf("`", i + 1);
          const end = close < 0 ? n : close + 1;
          subs.push(parseSegments(input.slice(i + 1, close < 0 ? n : close)));
          word += input.slice(i, end);
          i = end;
          continue;
        }
        word += c;
        i++;
      }
      i++;
      continue;
    }
    if (ch === "\\") {
      if (i + 1 < n) {
        if (input[i + 1] !== "\n") {
          word += input[i + 1];
          wordStarted = true;
        }
        i += 2;
      } else {
        i++;
      }
      continue;
    }
    if (ch === "#" && !wordStarted) {
      while (i < n && input[i] !== "\n") i++;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      flushWord();
      i++;
      continue;
    }
    if (ch === "\n") {
      finishSegment(false);
      i++;
      skipHeredocBodies();
      segStart = i;
      continue;
    }
    if (ch === ";") {
      finishSegment(false);
      i++;
      segStart = i;
      continue;
    }
    if (ch === "(" || ch === ")") {
      finishSegment(false);
      i++;
      segStart = i;
      continue;
    }
    if (ch === "&") {
      if (afterRedirect && /[\d-]/.test(input[i + 1] ?? "")) {
        word += "&";
        wordStarted = true;
        i++;
        continue;
      }
      if (input[i + 1] === "&") {
        finishSegment(false);
        i += 2;
        segStart = i;
        continue;
      }
      if (input[i + 1] === ">") {
        if (/^\d+$/.test(word)) {
          word = "";
          wordStarted = false;
        } else {
          flushWord();
        }
        pendingRedirect = input[i + 2] === ">" ? "&>>" : "&>";
        afterRedirect = true;
        i += pendingRedirect.length;
        continue;
      }
      finishSegment(false);
      i++;
      segStart = i;
      continue;
    }
    if (ch === "|") {
      const dbl = input[i + 1] === "|";
      finishSegment(!dbl);
      i += dbl ? 2 : 1;
      segStart = i;
      continue;
    }
    if (ch === ">") {
      if (/^\d+$/.test(word)) {
        word = "";
        wordStarted = false;
      } else {
        flushWord();
      }
      pendingRedirect = input[i + 1] === ">" ? ">>" : ">";
      afterRedirect = true;
      i += pendingRedirect.length;
      continue;
    }
    if (ch === "<") {
      if (input[i + 1] === "(") {
        captureSubstitution(2);
        continue;
      }
      if (/^\d+$/.test(word)) {
        word = "";
        wordStarted = false;
      } else {
        flushWord();
      }
      if (input[i + 1] === "<" && input[i + 2] === "<") {
        pendingRedirect = "<<<";
        i += 3;
      } else if (input[i + 1] === "<") {
        pendingRedirect = input[i + 2] === "-" ? "<<-" : "<<";
        heredocDelimFor = { stripTabs: pendingRedirect === "<<-" };
        i += pendingRedirect.length;
      } else {
        pendingRedirect = "<";
        i++;
      }
      afterRedirect = true;
      continue;
    }
    word += ch;
    wordStarted = true;
    i++;
  }
  finishSegment(false);
  return segments;
}

/* ============================ verb peeling ============================ */

const basenameOf = (word: string): string => word.split("/").pop() ?? word;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Split an `env -S` string into shell words: quotes group, backslash
 * escapes outside single quotes. BSD env -S splits this way (verified:
 * `-S'bash -c "git push"'` runs bash with the quoted payload intact);
 * whitespace splitting truncates quoted payloads into harmless words
 * and lets the command behind them sail through unjudged.
 */
/**
 * BSD env -S grammar (verified against /usr/bin/env): quotes group;
 * `\n \t \r \f \v` become control characters and `\\ \' \" \$ \` \<space>`
 * become the literal char — outside single quotes, double quotes
 * included; any other escape sequence, a trailing backslash, or an
 * unterminated quote is an invalid invocation (null: env errors before
 * anything runs). `#` at a word boundary comments out the rest.
 */
function splitShellWords(text: string): string[] | null {
  // Complete BSD table (verified exhaustively, 190 cells): escapes are
  // processed outside single quotes, double quotes included; `\_` is a
  // word separator unquoted and a literal space in double quotes; `\c`
  // truncates the string unquoted and is invalid inside double quotes;
  // `\#` is a literal #; `` \` `` is invalid. Only `${VAR}` expands —
  // bare `$` forms are errors — and `\$` becomes an inert placeholder
  // so downstream varRefs never sees the literal dollar as a reference.
  const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", f: "\f", v: "\v", "\\": "\\", "'": "'", '"': '"', " ": " ", "#": "#" };
  const DOLLAR = "\uE000";
  const words: string[] = [];
  let cur = "";
  let quote: string | undefined;
  let has = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "\\" && (text[i + 1] === "'" || text[i + 1] === "\\")) {
        // Pair-consumed escapes inside single quotes: \' is a literal
        // quote (string continues), \\ collapses to one backslash and
        // the following char is read fresh (`'A\\'B'` unterminates in
        // real env — pair consumption is what makes that an error).
        cur += text[i + 1];
        has = true;
        i++;
      } else if (ch === "'") quote = undefined;
      else if (ch === "$" && text[i + 1] !== "{") {
        // Bare $VAR in single quotes is literal text in real env -S
        // (only ${VAR} expands, everywhere) — inert placeholder so
        // downstream varRefs does not read it as a live reference.
        cur += DOLLAR;
        has = true;
      } else if (ch === "$" && !text.slice(i).includes("}")) return null;
      else cur += ch;
      continue;
    }
    if (ch === "\\") {
      const next = text[i + 1];
      if (next === undefined) return null;
      if (next === "$") {
        cur += DOLLAR;
        has = true;
        i++;
        continue;
      }
      if (next === "c") {
        if (quote === '"') return null;
        break;
      }
      if (next === "_") {
        if (quote === '"') {
          cur += " ";
          has = true;
        } else if (has) {
          words.push(cur);
          cur = "";
          has = false;
        }
        i++;
        continue;
      }
      if (/\s/.test(next)) {
        // Backslash + an ACTUAL whitespace character passes through as
        // that character (line continuation semantics in real env -S).
        cur += next;
        has = true;
        i++;
        continue;
      }
      const rep = ESCAPES[next];
      if (rep === undefined) return null;
      cur += rep;
      has = true;
      i++;
      continue;
    }
    if (ch === "$") {
      // Only the exact `${VARNAME}` form expands in BSD env -S; every
      // operator form (${VAR:-x}…) and bare form is a hard error.
      const m = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}/.exec(text.slice(i));
      if (!m) return null;
      cur += m[0];
      has = true;
      i += m[0].length - 1;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = undefined;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      has = true;
      continue;
    }
    if (ch === "#" && !has) break;
    if (/\s/.test(ch)) {
      if (has) {
        words.push(cur);
        cur = "";
        has = false;
      }
      continue;
    }
    cur += ch;
    has = true;
  }
  if (quote) return null;
  if (has) words.push(cur);
  return words;
}

/** Advance past a wrapper option at index `i`, plus its separate value word when it is not attached with `=`. */
function skipValue(_words: string[], i: number, attached: boolean): number {
  return attached ? i + 1 : i + 2;
}

interface Peeled {
  verb: string;
  verbWord: string;
  args: string[];
  elevation: boolean;
  chdir: boolean;
  unreadableVerb: boolean;
  /**
   * `env` assignments/unsets the peel consumed, in source order. They
   * apply as a segment-local overlay (the shell expands their values in
   * the caller, before any of them is set): recording them into the
   * persistent state laundered derived credentials across segments in
   * both directions (`env K=hello true` hid an exported credential from
   * a later `printenv K`; applied-before-unsets flipped `-u` + assign).
   */
  envOps?: Array<{ set: string } | { unset: string } | { clear: true }>;
  /** The invocation cannot run at all (`env -0 <cmd>` errors before anything executes) — nothing behind it is judged because nothing runs. */
  invalid?: boolean;
}

const VALUE_OPTS = new Set(["-u", "-g", "-h", "-p", "-C", "-T", "-n", "-c", "-k", "-s", "-E", "-w", "-I", "-j", "-a", "-d", "-L", "-m", "-t", "-P", "--user", "--group", "--host", "--prompt", "--signal", "--kill-after"]);

/**
 * Reduce a segment's words to the command that will actually run: leading
 * assignments aside, wrappers peel (`env`, `timeout`, `nice`, `stdbuf`,
 * `flock`, `ionice`, `taskset`, `setsid`, `nohup`, `xargs`, `command`,
 * `exec`, `builtin`, `time`) and `sudo`/`doas` record elevation while
 * peeling past it, so the run checks see the command under the wrapper too.
 */
function peelVerb(rawWords: string[]): Peeled {
  let words = rawWords;
  let i = 0;
  let elevation = false;
  let chdir = false;
  let envOps: Array<{ set: string } | { unset: string } | { clear: true }> = [];
  let envInvalid = false;
  // Hoisted across splice re-peels: `-0S…` loses the cluster word to the
  // splice, and with it any case-local sawZero — the re-peel must still
  // know -0 was seen (real env errors on the combination).
  let envSawZero = false;
  while (i < words.length && ASSIGNMENT.test(words[i])) i++;
  for (let guard = 0; guard < 24; guard++) {
    const w = words[i];
    if (w === undefined) break;
    const base = basenameOf(w);
    const rest = words.slice(i + 1);
    switch (base) {
      case "sudo":
      case "doas": {
        elevation = true;
        let j = i + 1;
        while (j < words.length && words[j].startsWith("-") && words[j] !== "--") {
          const opt = words[j];
          j = skipValue(words, j, opt.includes("=") || (opt.length > 2 && !VALUE_OPTS.has(opt)));
        }
        if (words[j] === "--") j++;
        i = j;
        continue;
      }
      case "env": {
        let j = i + 1;
        let spliced = false;
        let sawAssignment = false;
        let optionsEnded = false;
        while (j < words.length) {
          const a = words[j];
          if (ASSIGNMENT.test(a)) {
            envOps.push({ set: a });
            sawAssignment = true;
            j++;
          } else if ((sawAssignment || optionsEnded) && a.startsWith("-")) {
            // Options precede assignments in env's grammar, and `--`
            // ends them: a dash word after either IS the command (env
            // then fails to exec it — `env K=hello -i …`, `env -- - …`
            // and `env -- -i …` all run nothing on BSD env).
            break;
          } else if (a === "-") {
            // Lone `-` before any assignment/`--` is skipped by BSD env
            // (option parsing continues past it).
            j++;
          } else if (a === "--") {
            optionsEnded = true;
            j++;
          } else if (process.platform === "darwin" && a.startsWith("--")) {
            // BSD env has no long options (verified: --ignore-environment,
            // --chdir=, --unset=, --split-string all reject): the invocation
            // errors and nothing behind it runs. GNU spellings judge
            // normally on Linux. Must precede the long-option branches below.
            envInvalid = true;
            break;
          } else if (a === "-i" || a === "--ignore-environment") {
            if (a === "-i") envOps.push({ clear: true });
            j++;
          } else if (a === "-0") {
            envSawZero = true;
            j++;
          } else if (a.startsWith("-u") && a.length > 2 && !a.startsWith("--")) {
            // Attached `-uNAME`: exact-match only left the verb at `-uK`
            // and everything after it unrecorded.
            envOps.push({ unset: a.slice(2) });
            j++;
          } else if (a === "-u" || a === "--unset" || a.startsWith("--unset=")) {
            const unsetName = a.startsWith("--unset=") ? a.slice("--unset=".length) : words[j + 1];
            if (unsetName) envOps.push({ unset: unsetName });
            j = skipValue(words, j, a.includes("="));
          } else if (a === "-C" || a === "--chdir" || a.startsWith("--chdir=")) {
            chdir = true;
            j = skipValue(words, j, a.includes("="));
          } else if (a.startsWith("-C") && a.length > 2) {
            chdir = true;
            j++;
          } else if (a.startsWith("-P") && a.length > 2) {
            j++;
          } else if (a === "-S" || a === "--split-string") {
            const parts = splitShellWords(words[j + 1] ?? "");
            if (parts === null) {
              envInvalid = true;
              break;
            }
            words = [...words.slice(0, j), ...parts, ...words.slice(j + 2)];
            spliced = true;
            break;
          } else if ((a.length > 1 && a[0] === "-" && a[1] !== "-" && /[a-zA-Z]/.test(a[1])) || /^-[0-9][a-zA-Z0-9]*$/.test(a)) {
            // Short-option cluster (`-iu`, `-v`, `-P`): walk the chars;
            // u/C/P consume the rest of the cluster or the next word,
            // S splices like the standalone form. Stopping at the
            // cluster made the option string the judged verb and hid
            // everything behind it (sudo, a push, a derived printenv).
            let consumedNext = false;
            for (let k = 1; k < a.length; k++) {
              const ch = a[k];
              if (ch === "0") {
                envSawZero = true;
              } else if (ch === "i" || ch === "v") {
                if (ch === "i") envOps.push({ clear: true });
              } else if (ch === "u") {
                const rest = a.slice(k + 1);
                if (rest) envOps.push({ unset: rest });
                else {
                  const n = words[j + 1];
                  if (n) envOps.push({ unset: n });
                  consumedNext = true;
                }
                break;
              } else if (ch === "C") {
                chdir = true;
                if (k === a.length - 1) consumedNext = true;
                break;
              } else if (ch === "P") {
                if (k === a.length - 1) consumedNext = true;
                break;
              } else if (ch === "S") {
                // `-S<rest>`: the rest of this word is the split string
                // (`-Sgit` runs git); only a trailing bare S takes the
                // next word as its string.
                const rest = a.slice(k + 1);
                const parts = splitShellWords(rest ? rest : (words[j + 1] ?? ""));
                if (parts === null) {
                  envInvalid = true;
                  break;
                }
                words = [...words.slice(0, j), ...parts, ...(rest ? words.slice(j + 1) : words.slice(j + 2))];
                spliced = true;
                break;
              } else {
                // Unknown option char: real env rejects the whole
                // invocation before anything runs (`env -ix sudo …`
                // executes nothing) — consuming past it and judging the
                // tail manufactured false asks. Same suppression as -0.
                envInvalid = true;
                break;
              }
            }
            if (spliced) break;
            if (envInvalid) break;
            j += consumedNext ? 2 : 1;
          } else {
            break;
          }
        }
        if (spliced) continue;
        // BSD/GNU env refuse `-0` with a command: nothing runs, so
        // nothing behind it is judged (and no false ask for the error).
        if (envSawZero) envInvalid = j < words.length;
        if (j >= words.length) return { verb: "env", verbWord: w, args: [], elevation, chdir, unreadableVerb: false, envOps };
        i = j;
        continue;
      }
      case "command": {
        if (rest.some((a) => a === "-v" || a === "-V")) return { verb: "command", verbWord: w, args: rest, elevation, chdir, unreadableVerb: false };
        let j = i + 1;
        while (j < words.length && words[j].startsWith("-") && words[j] !== "--") j++;
        if (words[j] === "--") j++;
        i = j;
        continue;
      }
      case "exec": {
        let j = i + 1;
        while (j < words.length && words[j].startsWith("-") && words[j] !== "--") {
          j = words[j] === "-a" ? j + 2 : j + 1;
        }
        if (words[j] === "--") j++;
        i = j;
        continue;
      }
      case "timeout": {
        let j = i + 1;
        while (j < words.length && words[j].startsWith("-") && words[j] !== "--") {
          j = skipValue(words, j, words[j].includes("=") || (words[j].length > 2 && !VALUE_OPTS.has(words[j])));
        }
        if (words[j] === "--") j++;
        j++; // the duration
        i = j;
        continue;
      }
      case "nice": {
        let j = i + 1;
        while (j < words.length && words[j].startsWith("-")) {
          j = skipValue(words, j, words[j].includes("=") || words[j].length > 2);
        }
        i = j;
        continue;
      }
      case "stdbuf": {
        let j = i + 1;
        while (j < words.length && words[j].startsWith("-")) {
          j = skipValue(words, j, words[j].length > 2 || words[j].includes("="));
        }
        i = j;
        continue;
      }
      case "ionice": {
        let j = i + 1;
        while (j < words.length && words[j].startsWith("-")) {
          j = skipValue(words, j, words[j].length > 2 || words[j].includes("="));
        }
        i = j;
        continue;
      }
      case "taskset": {
        let j = i + 1;
        while (j < words.length && words[j].startsWith("-")) {
          j = skipValue(words, j, words[j].length > 2 || words[j].includes("="));
        }
        j++; // the cpu mask
        i = j;
        continue;
      }
      case "flock": {
        if (rest.includes("-c")) return { verb: "flock", verbWord: w, args: rest, elevation, chdir, unreadableVerb: false };
        let j = i + 1;
        while (j < words.length && words[j].startsWith("-")) {
          j = skipValue(words, j, words[j].length > 2 || words[j].includes("="));
        }
        j++; // the lock file
        i = j;
        continue;
      }
      case "xargs": {
        let j = i + 1;
        while (j < words.length && words[j].startsWith("-")) {
          const a = words[j];
          j = VALUE_OPTS.has(a) || a === "-I" || a === "-n" || a === "-P" || a === "-s" || a === "-L" || a === "-E" || a === "-d" || a === "-a" ? j + 2 : j + 1;
        }
        i = j;
        continue;
      }
      case "setsid":
      case "nohup":
      case "time": {
        let j = i + 1;
        if (base === "setsid") {
          while (j < words.length && words[j].startsWith("-")) j++;
          if (words[j] === "--") j++;
        }
        i = j;
        continue;
      }
      case "builtin": {
        i += 1;
        continue;
      }
      default:
        break;
    }
    break;
  }
  while (i < words.length && ASSIGNMENT.test(words[i])) i++;
  const verbWord = words[i] ?? "";
  let verb = basenameOf(verbWord);
  let verbArgs = words.slice(i + 1);
  // `python -m pip install …` is pip: peel the module form like a wrapper.
  if ((verb === "python" || verb === "python3" || verb === "python2" || verb === "py") && verbArgs[0] === "-m" && verbArgs[1]) {
    verb = basenameOf(verbArgs[1]);
    verbArgs = verbArgs.slice(2);
  }
  return {
    verb,
    verbWord,
    args: verbArgs,
    elevation,
    chdir,
    unreadableVerb: i < words.length && /[$`]/.test(verbWord),
    envOps,
    invalid: envInvalid,
  };
}

/**
 * Option spellings that take the next word as their value, per tool family.
 * Canonical invocations put these before the subcommand (`kubectl -n prod
 * apply`, `npm --prefix ../sib install`, `terraform -chdir infra apply`) —
 * taking the first non-dash word as the verb mistook the value (`prod`)
 * for it and let the mutating forms sail past judging.
 */
const VALUE_OPTION_WORDS = new Set([
  "-n", "-C", "-c", "-H", "-F", "-w", "-u", "-g", "-p", "-k", "-s", "-a", "-d", "-L", "-m", "-t", "-P", "-I", "-j", "-E", "-T", "-e",
  "--namespace", "--context", "--profile", "--region", "--prefix", "--filter", "--cwd", "--chdir", "--kubeconfig", "--host",
  "--config", "--server", "--endpoint-url", "--token", "--user", "--cluster", "--registry", "--cache", "--dir", "--workspace",
  "--output", "--git-dir", "--work-tree", "--super-prefix", "--unset", "--chdir", "-chdir",
]);

/** Index of the first non-option word in `args`, skipping options and their separate values (`--opt=value` counts as one). */
export function subcommandIndex(args: readonly string[], valueOpts: ReadonlySet<string> = VALUE_OPTION_WORDS): number {
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (a === "--") return i + 1;
    if (!a.startsWith("-") || a === "-") break;
    i += valueOpts.has(a) && !a.includes("=") ? 2 : 1;
  }
  return i;
}

/** The subcommand words of an invocation: everything from the first non-option word on. */
export function subcommandWords(args: readonly string[], valueOpts?: ReadonlySet<string>): string[] {
  return args.slice(subcommandIndex(args, valueOpts));
}

/** The subcommand of a `git` invocation, skipping global options (`-C path`, `-c k=v`, …). */
function gitSubcommand(args: string[]): { sub: string; rest: string[] } {
  const i = subcommandIndex(args, new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix"]));
  return { sub: args[i] ?? "", rest: args.slice(i + 1) };
}

/* ============================ judge helpers ============================ */

const CREDENTIAL_NAME = /(KEY|TOKEN|SECRET|PASSWD|PASSWORD|CREDENTIAL|AUTH)/i;
const CREDENTIAL_EXACT = new Set(["DATABASE_URL", "DATABASE_URI", "DB_URL", "DSN"]);

function isCredentialVar(name: string): boolean {
  return CREDENTIAL_NAME.test(name) || CREDENTIAL_EXACT.has(name.toUpperCase());
}

function varRefs(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\$\{!?([A-Za-z_][A-Za-z0-9_]*)|\$([A-Za-z_][A-Za-z0-9_]*)/g)) {
    out.push(m[1] ?? m[2]);
  }
  return out;
}

/**
 * Whether a word (or one path segment of it) names a credential file.
 * Segment-wise and case-insensitive, so `~/.SSH/ID_RSA` matches while
 * `process.env.NODE_ENV` and `.env.example` do not.
 */
/** Representative credential filenames a glob segment is tested against (see the glob branch in isCredentialWord). */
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

/** A shell glob segment (`*.env`, `.*.npmrc`) as an anchored regex: `*`/`?` only, brackets literal. File-name position only — a bare `**` segment must not match. */
function globSegmentMatchesCredential(segment: string): boolean {
  const re = new RegExp(`^${segment.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
  return CREDENTIAL_GLOB_REPRESENTATIVES.some((name) => re.test(name));
}

export function isCredentialWord(word: string): boolean {
  const lower = word.toLowerCase();
  const segments = lower.split(/[/\s'";:]+/).filter(Boolean);
  // Glob spellings (`cat ./*.env`, grep glob `*.env*`): segment-wise exact
  // matching missed them, and the shell/grep tool expands the glob to the
  // credential file anyway. Judge the final segment as a pattern against
  // representative credential names.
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
 * The read-guard credential rule, judged where bytes land: the raw
 * spelling OR its symlink-resolved landing path naming a credential file
 * blocks (a tracked `notes.txt -> ~/.aws/credentials` read by its innocent
 * name returned secret values under spelling-only checks at every site).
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

const PRINT_VERBS = new Set(["echo", "printf", "cat", "head", "tail", "less", "more", "tee"]);
const ENV_PRINT_WORD = /\b(print|echo|console|puts|pprint|log|write|stdout)\b/;
/** Sending a value is printing it to the wire for leak purposes: a credential concatenated into a fetch/urlopen URL leaves the machine exactly as a console.log leaves it in the transcript. */
const ENV_SEND_WORD = /\b(fetch\s*\(|urlopen\s*\(|urlretrieve\s*\(|requests?\s*\.\s*\w+\s*\(|axios\b|XMLHttpRequest|https?\s*\.\s*(?:get|request)\s*\(|urllib|websocket)/i;

/**
 * Every env-access spelling in an interpreter payload, one extraction:
 * `os.environ['K']`, `os.environ.get('K')`, `environ['K']`,
 * `process.env['K']`/`process.env.K`, `env.K`/`env['K']`, Ruby
 * `ENV['K']`/`ENV.fetch('K')`, `getenv('K')`, PHP `$_ENV['K']`.
 * Idiomatic spellings (.get, brackets) were invisible to a dot-only
 * extractor, so the commonest ways to read a credential rode through
 * unjudged. Groups are the capture alternatives; exactly one matches.
 */
const ENV_ACCESS_RE =
  /(?:\benviron\s*(?:\[\s*['"]([A-Za-z_]\w*)['"]|\.\s*get\s*\(\s*['"]([A-Za-z_]\w*)['"]|\.\s*([A-Za-z_]\w*))|\bprocess\s*\.\s*env\s*(?:\[\s*['"]([A-Za-z_]\w*)['"]|\.\s*([A-Za-z_]\w*)|\.\s*get\s*\(\s*['"]([A-Za-z_]\w*)['"])|(?:^|[^\w.])env\s*(?:\[\s*['"]([A-Za-z_]\w*)['"]|\.\s*([A-Za-z_]\w*))|\bENV\s*(?:\[\s*['"]([A-Za-z_]\w*)['"]|\.\s*fetch\s*\(\s*['"]([A-Za-z_]\w*)['"]|\.\s*([A-Za-z_]\w*))|\bgetenv\s*\(\s*['"]([A-Za-z_]\w*)['"]|\$_ENV\s*\[\s*['"]([A-Za-z_]\w*)['"]|\$_SERVER\s*\[\s*['"]([A-Za-z_]\w*)['"])/g;

function payloadEnvNames(payload: string): string[] {
  const out: string[] = [];
  for (const m of payload.matchAll(ENV_ACCESS_RE)) {
    const name = m.slice(1).find((g) => g !== undefined);
    if (name) out.push(name);
  }
  return out;
}

function payloadWholeEnv(payload: string): boolean {
  return (
    /(os\s*\.\s*environ|process\s*\.\s*env)(?![\w.\[])/.test(payload) ||
    /\benviron(?=\s*[,)\]}])/.test(payload) ||
    /\bENV\s*\.\s*(?:each|to_h|inspect)\b/.test(payload) ||
    /\bENV(?=\s*[,)\]}.;]|$)/.test(payload)
  );
}

interface JudgeState {
  dirKnown: boolean;
  /** Variable name → its value derives from a credential-named variable. */
  env: Map<string, boolean>;
  /**
   * Variables the shell has exported (the `export` builtin). Prefix
   * assignment expansion differs for them: real bash resolves a later
   * prefix word's `$VAR` against the just-applied value only when VAR
   * is exported; an unexported var expands from the pre-segment state.
   * Verified against real bash 3.2 (`A=$API_KEY; A=hello B=$A …` leaks
   * the old A; with `export A` it prints hello).
   */
  exported?: Set<string>;
  /**
   * Variables created by declare/typeset/local: like exported ones for
   * prefix-expansion timing (sequential), unlike them in the child env.
   * `readonly` is NOT in this set — real bash expands it snapshot-style.
   */
  declared?: Set<string>;
  /**
   * Variables a payload child imported from its environment. They are
   * visible to external commands (printenv sees them) but NOT exported
   * for derivation timing: prefix words in the child expand against the
   * imported snapshot, not sequentially (verified against real bash —
   * `export A=…; bash -c 'A=hello B=$A printenv B'` prints the sentinel,
   * where the same-shell form prints hello).
   */
  imported?: Set<string>;
  /** The segment's env overlay cleared the environment (`env -i`): names absent from `env` are unset for this segment, not unknown. */
  envCleared?: boolean;
  /** Names this segment's env overlay touched (set/unset/clear) — visible to the wrapped command's environment even when not exported. */
  overlayTouched?: Set<string>;
  /** Segment-local env overlays to restore after the segment (and its substitutions) are judged. */
  envRestore?: Array<{ prior: Map<string, boolean | undefined>; cleared: boolean }>;
}

/** Undo the most recent segment-local env overlay (shared by the main judge and the env-leak walker). */
function restoreOverlay(state: JudgeState): void {
  const entry = state.envRestore?.pop();
  if (!entry) return;
  for (const [name, value] of entry.prior) {
    if (value === undefined) state.env.delete(name);
    else state.env.set(name, value);
  }
  state.envCleared = entry.cleared;
}

/** Record leading `NAME=value` assignments (and `export NAME=value` forms) into the tracked env. */
function trackAssignments(seg: Segment, peeled: Peeled, state: JudgeState): void {
  // Pre-segment snapshot: caller-expansion derivations (env ops and
  // export-family arguments) judge against it — the shell expands every
  // word of this segment before any of its assignments apply, so
  // `K=hello env K2=$K …` sees the caller's K, not the just-set one,
  // and `export K=hello K2=$K` likewise. The leading-assignment loop
  // below is sequential ONLY for exported variables (bash resolves a
  // later prefix word's $VAR against the just-applied value then);
  // unexported names expand from this snapshot — `A=$API_KEY B=$A …`
  // leaves B empty in a real shell, `export A=$API_KEY; A=hello B=$A …`
  // gives B=hello.
  const snapshot = new Map(state.env);
  const snapshotCleared = state.envCleared ?? false;
  state.overlayTouched = new Set();
  // Derivation of one $NAME reference against a given state view: a
  // tracked entry decides; an untracked name derives only when it is
  // credential-named AND that view's environment was not cleared
  // (`env -i K=$API_KEY …` expands from the caller — snapshot view —
  // while inside a cleared payload the same reference expands empty).
  const derivesFrom = (name: string, map: Map<string, boolean>, cleared: boolean): boolean =>
    map.has(name) ? map.get(name) === true : !cleared && isCredentialVar(name);
  const record = (word: string): void => {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(word);
    if (!m) return;
    const derived = varRefs(m[2]).some((name) =>
      state.exported?.has(name) || state.declared?.has(name)
        ? derivesFrom(name, state.env, state.envCleared ?? false)
        : derivesFrom(name, snapshot, snapshotCleared),
    );
    state.env.set(m[1], derived);
  };
  for (const w of seg.words) {
    if (!ASSIGNMENT.test(w)) break;
    record(w);
  }
  if (["export", "declare", "local", "readonly", "typeset"].includes(peeled.verb)) {
    const pending: Array<[string, boolean]> = [];
    for (const a of peeled.args) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(a);
      if (m) pending.push([m[1], varRefs(m[2]).some((n) => derivesFrom(n, snapshot, snapshotCleared))]);
    }
    for (const [name, derived] of pending) state.env.set(name, derived);
    if (peeled.verb === "declare" || peeled.verb === "typeset" || peeled.verb === "local") {
      // declare/typeset/local-created vars expand sequentially like
      // exported ones (verified: `declare A=$API_KEY; A=hello B=$A …`
      // prints hello); readonly does not join this set. `declare -x`
      // additionally exports (and -x does not print — see the -p rule).
      state.declared ??= new Set();
      const marksExport = peeled.args.some((a) => /^-[a-z]*x/.test(a));
      for (const a of peeled.args) {
        const name = /^([A-Za-z_][A-Za-z0-9_]*)(?:=|$)/.exec(a)?.[1];
        if (name) {
          state.declared.add(name);
          if (marksExport) (state.exported ??= new Set()).add(name);
        }
      }
    }
    if (peeled.verb === "export") {
      state.exported ??= new Set();
      const unexport = peeled.args.some((a) => /^-[a-z]*n/.test(a));
      for (const a of peeled.args) {
        const name = /^([A-Za-z_][A-Za-z0-9_]*)(?:=|$)/.exec(a)?.[1];
        if (!name) continue;
        if (unexport) state.exported.delete(name);
        else state.exported.add(name);
      }
    }
  }
  if (peeled.verb === "unset") {
    // Shell-variable unset: the name is tracked-unset from here on
    // (explicit false, so name checks see "known unset" not "unknown"),
    // and its export/declare attributes go with it.
    for (const a of peeled.args) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(a)) {
        state.env.set(a, false);
        state.exported?.delete(a);
        state.declared?.delete(a);
      }
    }
  }
  // `env` ops are a segment-local overlay in source order, derived-
  // checked against the pre-segment snapshot (the caller expands the
  // values before env sets anything): `env A=$API_KEY B=$A …` derives
  // A only, and the overlay is restored after the segment so an
  // `env K=hello true` cannot hide an exported credential from the
  // next segment's `printenv K`. Unsets record an explicit false (not
  // a delete) so same-segment name checks see "tracked, unset" rather
  // than "unknown"; `-i` additionally marks the overlay cleared.
  const ops = peeled.envOps ?? [];
  if (ops.length === 0) return;
  const prior = new Map<string, boolean | undefined>();
  const clearedBefore = state.envCleared ?? false;
  const touched = (name: string): void => {
    if (!prior.has(name)) prior.set(name, state.env.get(name));
    state.overlayTouched?.add(name);
  };
  for (const op of ops) {
    if ("clear" in op) {
      for (const key of [...state.env.keys()]) {
        touched(key);
        state.env.set(key, false);
      }
      state.envCleared = true;
    } else if ("unset" in op) {
      touched(op.unset);
      state.env.set(op.unset, false);
    } else {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(op.set);
      if (!m) continue;
      touched(m[1]);
      state.env.set(
        m[1],
        varRefs(m[2]).some((n) => derivesFrom(n, snapshot, snapshotCleared)),
      );
    }
  }
  (state.envRestore ??= []).push({ prior, cleared: clearedBefore });
}

/**
 * Would this segment *print* the environment (or a credential value from
 * it) rather than merely use it? Using a key — `curl -H "Authorization:
 * Bearer $API_KEY"` — is allowed; `env`, `printenv`, `echo $API_KEY`,
 * `K=$API_KEY; echo $K`, `python -c "print(os.environ)"` are not. In a
 * shared process this is a speed bump, not a boundary: it keeps credential
 * values out of transcripts and answers without scrubbing the environment
 * commands legitimately use.
 */
function envLeakForSegment(seg: Segment, peeled: Peeled, state: JudgeState): string | undefined {
  const { verb, args } = peeled;
  // Stdout redirected to /dev/null reaches no transcript: print-class
  // leaks below are suppressed for it (a later cat of a real file is
  // still judged on its own segment).
  const stdoutToNull = seg.redirects.some((r) => (r.op === ">" || r.op === ">>") && r.target === "/dev/null");
  // `printenv` with only named, ordinary variables prints exactly those
  // (`printenv PATH` is routine toolchain debugging, like reading
  // process.env.NODE_ENV); bare or flag forms dump everything. A name
  // whose tracked assignment derived from a credential (`K=$API_KEY`)
  // prints the credential under an ordinary name — the same derived
  // state the print-verb branch consults.
  if (!stdoutToNull && verb === "printenv") {
    // A named variable prints its credential value unless the tracked
    // state says otherwise: derived-tracked, or credential-named and
    // not explicitly unset/cleared (`env -u API_KEY …`, `env -i …` print
    // nothing for it — verified against BSD env).
    // Shell variables vs environment: printenv is an external command —
    // it can only print variables in its environment: exported ones,
    // plus this segment's own leading assignments and env-overlay sets
    // (temporary assignments ARE in the child's env). A tracked shell
    // variable from an earlier segment prints nothing (`K=$API_KEY;
    // printenv K` rc=1 in real bash); an untracked credential-named one
    // is assumed host-exported unless tracked state says unset/cleared.
    const leadingAssigned = new Set<string>();
    for (const w of seg.words) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(w);
      if (!m || !ASSIGNMENT.test(w)) break;
      leadingAssigned.add(m[1]);
    }
    const namedOnly =
      args.length > 0 &&
      args.every((a) => {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(a)) return false;
        if (state.env.has(a)) {
          const visible = state.exported?.has(a) || state.imported?.has(a) || leadingAssigned.has(a) || state.overlayTouched?.has(a);
          return !(visible && state.env.get(a) === true);
        }
        if (state.envCleared) return true;
        return !isCredentialVar(a);
      });
    if (!namedOnly) return "would print the environment (which may include credentials)";
  }
  if (!stdoutToNull && verb === "env" && args.every((a) => ASSIGNMENT.test(a) || a.startsWith("-"))) {
    return "would print the environment (which may include credentials)";
  }
  if (verb === "set" && args.length === 0) return "would print shell variables";
  if (
    !stdoutToNull &&
    (verb === "export" || verb === "declare" || verb === "typeset") &&
    (args.length === 0 ||
      args.some((w) => /^-[a-z]*p/.test(w)) ||
      (args.every((w) => /^-[a-z]+$/.test(w)) && args.some((w) => /^-[a-z]*x/.test(w))))
  ) {
    return "would print exported shell variables";
  }
  if (verb === "compgen" && args.some((w) => /^-[a-z]+$/.test(w) && (w.includes("e") || w.includes("v")))) {
    return "would list shell variable names";
  }
  // The env letter is platform-shaped: procps `ps` prints environments
  // for a lowercase `e` in a cluster (`ps auxe`), BSD/macOS `ps` wants
  // uppercase `-E` in a dashed cluster — there dashed `-e` means "all
  // processes" (`ps -ef`, flagging it trains reflex approval of the
  // real leak `ps -Eww`), but a bare BSD-style cluster keeps the
  // lowercase spelling (`ps auxe` dumps environments on macOS too,
  // verified against /bin/ps).
  if (verb === "ps") {
    const envCluster = (w: string): boolean => {
      if (process.platform === "darwin") {
        return w.startsWith("-") ? /^-?[A-Za-z]+$/.test(w) && w.includes("E") : /^[a-z]+$/.test(w) && w.includes("e");
      }
      return /^-?[a-z]+$/.test(w) && w.replace("-", "").includes("e");
    };
    if (args.some(envCluster)) return "would print process environments (which may include credentials)";
  }
  if (seg.raw.includes("${!")) return "would expand variable names indirectly";
  for (const w of [...seg.words, ...seg.redirects.map((r) => r.target ?? "")]) {
    const parts = w.split("/");
    if (parts.length > 1 && parts.includes("environ")) return "would read a process environment file";
  }
  if (!stdoutToNull && verb && PRINT_VERBS.has(verb)) {
    for (const a of args) {
      if (
        varRefs(a).some((name) =>
          state.env.has(name) ? state.env.get(name) === true : !state.envCleared && isCredentialVar(name),
        )
      ) {
        return "would print a credential variable's value";
      }
    }
  }
  // Interpreter payloads: printing (or sending) the whole environment,
  // or a named credential variable out of it. Reading one named ordinary
  // variable (process.env.NODE_ENV) to use it is not a leak, and neither
  // is using a credential as an auth header — the name must be
  // credential-named or derived-tracked-and-visible (the same visibility
  // rules as the printenv branch: exported, imported, this segment's
  // leading assignments, or its env overlay), and the value must flow to
  // a print or a send, not merely be read.
  const payload = seg.raw;
  if (!stdoutToNull && (ENV_PRINT_WORD.test(payload) || ENV_SEND_WORD.test(payload))) {
    const leadingAssigned = new Set<string>();
    for (const w of seg.words) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(w);
      if (!m || !ASSIGNMENT.test(w)) break;
      leadingAssigned.add(m[1]);
    }
    const leaksName = (name: string): boolean => {
      if (state.env.has(name)) {
        if (state.env.get(name) !== true) return false;
        return Boolean(
          state.exported?.has(name) || state.imported?.has(name) || leadingAssigned.has(name) || state.overlayTouched?.has(name),
        );
      }
      if (state.envCleared) return false;
      return isCredentialVar(name);
    };
    if (payloadWholeEnv(payload) || payloadEnvNames(payload).some(leaksName)) {
      return "would print environment values (which may include credentials)";
    }
  }
  return undefined;
}

/**
 * Would this command print the environment? Exported for tests/callers
 * that judge one command string. Same expansion model as the main
 * judge: substitutions judge from the pre-segment snapshot, payloads
 * from the post-overlay state, overlays restored after the segment.
 */
export function envLeakReason(command: string): string | undefined {
  const state: JudgeState = { dirKnown: true, env: new Map() };
  const walk = (segs: Segment[]): string | undefined => {
    for (const seg of segs) {
      const peeled = peelVerb(seg.words);
      const preEnv = new Map(state.env);
      const preExported = state.exported ? new Set(state.exported) : undefined;
      const preDeclared = state.declared ? new Set(state.declared) : undefined;
      const preImported = state.imported ? new Set(state.imported) : undefined;
      const preCleared = state.envCleared;
      trackAssignments(seg, peeled, state);
      if (!peeled.invalid) {
        const leak = envLeakForSegment(seg, peeled, state);
        if (leak) return leak;
      }
      const postEnv = state.env;
      const postExported = state.exported ? new Set(state.exported) : undefined;
      const postDeclared = state.declared ? new Set(state.declared) : undefined;
      const postCleared = state.envCleared;
      const postImported = state.imported ? new Set(state.imported) : undefined;
      const postTouched = state.overlayTouched ? new Set(state.overlayTouched) : undefined;
      // Substitutions fork the caller: pre-segment env/exported/declared/
      // cleared. Payloads exec-import: post-overlay env and cleared,
      // exported/declared dropped. Swapping only env (the previous
      // shape) leaked the other three dimensions across the boundary.
      for (const sub of seg.subs) {
        state.env = new Map(preEnv);
        state.exported = preExported ? new Set(preExported) : undefined;
        state.declared = preDeclared ? new Set(preDeclared) : undefined;
        state.imported = preImported ? new Set(preImported) : undefined;
        state.envCleared = preCleared;
        const found = walk(sub);
        if (found) return found;
      }
      state.env = postEnv;
      state.exported = postExported;
      state.declared = postDeclared;
      state.imported = postImported;
      state.envCleared = postCleared;
      const payload = !peeled.invalid && SHELL_VERBS.has(peeled.verb) ? shellPayload(peeled) : undefined;
      if (payload) {
        state.env = new Map([...postEnv].filter(([k]) => postExported?.has(k) || postTouched?.has(k)));
        state.exported = undefined;
        state.declared = undefined;
        state.imported = new Set(state.env.keys());
        const found = walk(parseSegments(payload));
        if (found) return found;
        state.env = postEnv;
        state.exported = postExported;
        state.declared = postDeclared;
        state.imported = postImported;
        state.envCleared = postCleared;
      }
      restoreOverlay(state);
    }
    return undefined;
  };
  return walk(parseSegments(command));
}

const SHELL_VERBS = new Set(["bash", "sh", "zsh", "fish", "dash"]);
const REMOTE_SUBCOMMANDS: Record<string, Set<string>> = {
  kubectl: new Set(["apply", "create", "delete", "replace", "patch", "edit", "scale", "cp", "exec"]),
  terraform: new Set(["apply", "destroy"]),
  docker: new Set(["push", "rmi"]),
  helm: new Set(["install", "upgrade", "uninstall", "delete", "rollback"]),
};

function remoteReason(peeled: Peeled): string | undefined {
  const { verb, args } = peeled;
  const words = subcommandWords(args);
  const firstArg = words[0] ?? "";
  if (verb === "git") {
    const { sub, rest } = gitSubcommand(args);
    if (sub === "push") return "writes somewhere remote (not this machine)";
    if (sub === "remote" && ["add", "set-url", "remove", "rm"].includes(rest.find((a) => !a.startsWith("-")) ?? "")) {
      return "writes somewhere remote (not this machine)";
    }
    return undefined;
  }
  if (verb === "ssh" || verb === "scp") return "writes somewhere remote (not this machine)";
  if (REMOTE_SUBCOMMANDS[verb]?.has(firstArg)) return "writes somewhere remote (not this machine)";
  if (verb === "kubectl" && firstArg === "rollout" && ["restart", "undo", "pause", "resume"].includes(words[1] ?? "")) {
    return "writes somewhere remote (not this machine)";
  }
  if (verb === "aws") {
    if (words.slice(0, 2).some((w) => /(create|delete|update|put|apply|deploy|sync|terminate|remove|modify|register|start|stop|send|publish|invoke)/.test(w))) {
      return "writes somewhere remote (not this machine)";
    }
    return undefined;
  }
  if ((verb === "npm" || verb === "pnpm" || verb === "yarn" || verb === "bun") && firstArg === "publish") {
    return "writes somewhere remote (not this machine)";
  }
  if (verb === "cargo" && firstArg === "publish") return "writes somewhere remote (not this machine)";
  if (verb === "gem" && firstArg === "push") return "writes somewhere remote (not this machine)";
  if (verb === "twine" && firstArg === "upload") return "writes somewhere remote (not this machine)";
  return undefined;
}

/**
 * Installs, named per installer so "Always this kind" can never lump npm
 * with brew. System installers (apt/brew/gem) write outside any sandbox's
 * roots by design — those are sandbox-incompatible; userland installs run
 * sandboxed against the granted tool caches (sandbox.ts cacheRoots).
 */
function installRisk(peeled: Peeled, sandboxed: boolean): Risk | undefined {
  const { verb, args } = peeled;
  const words = subcommandWords(args);
  const first = words[0] ?? "";
  const second = words[1] ?? "";
  const userland = (): Risk => ({ reason: `installs software (${verb})`, scope: "local" });
  // Sandbox-first: under the OS sandbox an exec-family fetch (`npx tsc`,
  // `pnpm exec eslint`, `uvx …`) writes only to the granted (in ct_try,
  // private) caches — the sandbox is the boundary for what it can write,
  // so it is not an install to ask about. Judged only in the unsandboxed
  // degraded mode, where nothing contains it. Real installs (`npm install`
  // persisting into the tree's manifest/deps) stay judged either way.
  const execFamily = verb === "npx" || verb === "bunx" || verb === "uvx" || ((verb === "npm" || verb === "pnpm" || verb === "yarn" || verb === "bun") && (first === "dlx" || first === "exec"));
  if (execFamily) return sandboxed ? undefined : userland();
  // Global/payload installs write their binaries outside the tree and
  // outside every granted cache root (~/.cargo/bin, ~/go/bin): like the
  // system installers below they are sandbox-incompatible — approved,
  // they run unwrapped and named, never approved-then-EPERM.
  const payload = (): Risk => ({ reason: `installs software (${verb})`, sandboxIncompatible: true, scope: "global" });
  const globalFlag = args.includes("-g") || args.includes("--global");
  if ((verb === "npm" || verb === "pnpm" || verb === "yarn" || verb === "bun") && ["install", "add", "i", "ci"].includes(first)) return globalFlag ? payload() : userland();
  if ((verb === "pip" || verb === "pip3") && first === "install") return userland();
  if (verb === "uv" && ((first === "pip" && second === "install") || first === "add" || first === "sync")) return userland();
  // `python -m venv …` peels to the venv module as verb: creating an
  // environment is an install (it writes a whole tree the gate then
  // links), and `uv sync` above is its modern spelling.
  if (verb === "venv") return userland();
  if (verb === "poetry" && (first === "add" || first === "install")) return userland();
  if (verb === "cargo" && first === "add") return userland();
  if (verb === "cargo" && first === "install") return payload();
  if (verb === "go" && first === "install") return payload();
  if ((verb === "apt" || verb === "apt-get" || verb === "brew" || verb === "gem") && first === "install") {
    return { reason: `installs software (${verb})`, sandboxIncompatible: true, scope: "system" };
  }
  if (verb === "dnf" || verb === "yum" || verb === "pacman") {
    if (["install", "add"].includes(first) || args.includes("-S")) return { reason: `installs software (${verb})`, sandboxIncompatible: true, scope: "system" };
  }
  return undefined;
}

const INLINE_WRITE_TOKENS = /writeFile|createWriteStream|appendFile|writeFileSync|appendFileSync|\bopen\s*\(|write_text|write_bytes|os\.remove|shutil\.|mkdir|rmSync|unlink|renameSync|File\.write|IO\.write/;

function inlineWriteReason(peeled: Peeled): string | undefined {
  if (!["node", "nodejs", "python", "python3", "ruby", "php"].includes(peeled.verb)) return undefined;
  const hasCodeFlag = peeled.args.some((a) => a === "-e" || a === "-c" || a === "-p" || a === "--eval" || a === "-pe");
  if (!hasCodeFlag) return undefined;
  if (INLINE_WRITE_TOKENS.test(peeled.args.join(" "))) return "runs inline code that writes files, whose targets cannot be read from the text";
  return undefined;
}

/** Non-option operands of a writer/package-manager invocation, `--` respected. */
function operands(args: string[]): string[] {
  const out: string[] = [];
  let afterDashes = false;
  for (const a of args) {
    if (!afterDashes && a === "--") {
      afterDashes = true;
    } else if (!afterDashes && a.startsWith("-") && a.length > 1) {
      continue;
    } else {
      out.push(a);
    }
  }
  return out;
}

/** Destination operands of a cp/mv/rsync-style invocation: the `-t`/`--target-directory` value, else the last operand. */
function destinationOperand(args: string[]): string | undefined {
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (a === "-t" || a === "--target-directory") return args[k + 1];
    if (a.startsWith("--target-directory=")) return a.slice("--target-directory=".length) || undefined;
    if (a === "--") break;
  }
  const ops = operands(args);
  return ops.length > 0 ? ops[ops.length - 1] : undefined;
}

/** Files a `sed -i`/`perl -i` invocation edits: every operand after the script. */
function inPlaceFiles(args: string[]): string[] {
  const inPlace = args.some((a) => a.startsWith("-i") || a === "--in-place" || a.startsWith("--in-place="));
  if (!inPlace) return [];
  const files: string[] = [];
  let scriptSeen = false;
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (a === "-e" || a === "-f") {
      scriptSeen = true;
      k++;
      continue;
    }
    if (!scriptSeen) {
      if (a.startsWith("-")) continue;
      scriptSeen = true;
      continue;
    }
    if (!a.startsWith("-")) files.push(a);
  }
  return files;
}

/** Write targets named by one segment (destinations and removals, never read sources). */
function writeTargetsFor(seg: Segment, peeled: Peeled): string[] {
  const targets: string[] = [];
  for (const r of seg.redirects) {
    if ([">", ">>", "&>", "&>>"].includes(r.op) && r.target && !r.target.startsWith("&") && !/^\d+$/.test(r.target) && r.target !== "/dev/null") {
      targets.push(r.target);
    }
  }
  const { verb, args } = peeled;
  if (verb === "tee") {
    targets.push(...operands(args));
  } else if (verb === "cp" || verb === "install") {
    const dest = destinationOperand(args);
    if (dest) targets.push(dest);
  } else if (verb === "mv" || verb === "rm" || verb === "mkdir" || verb === "touch" || verb === "truncate" || verb === "chmod" || verb === "chown") {
    targets.push(...operands(args));
  } else if (verb === "ln") {
    const dest = destinationOperand(args);
    if (dest) targets.push(dest);
  } else if (verb === "rsync") {
    const dest = destinationOperand(args);
    if (dest) targets.push(dest);
  } else if (verb === "dd") {
    for (const a of args) if (a.startsWith("of=")) targets.push(a.slice(3));
  }
  if (verb === "sed" || verb === "perl") targets.push(...inPlaceFiles(args));
  if (verb === "find") {
    const at = args.findIndex((a) => a === "-exec" || a === "-execdir");
    if (at >= 0) {
      const inner: string[] = [];
      for (const a of args.slice(at + 1)) {
        if (a === ";" || a === "+") break;
        inner.push(a);
      }
      if (inner.length > 0) {
        const innerPeeled = peelVerb(inner);
        targets.push(...writeTargetsFor({ words: inner, redirects: [], heredoc: false, pipeToNext: false, subs: [], raw: inner.join(" ") }, innerPeeled));
      }
    }
  }
  return targets.filter((t) => t !== "" && t !== "/dev/null");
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
  const tempRootSet = new Set([fsRealTmp(), realPathOrSelf("/tmp")]);
  for (const root of roots) {
    const real = realPathOrSelf(root);
    if (tempRootSet.has(real)) continue;
    if (under(real)) return hasProtectedSegment(path.relative(real, absolute)) ? "protected" : "ok";
  }
  // A sibling checkout beside the project under a temp root is not
  // scratch space, temp grant or no: only declared roots are writable.
  if (inSiblingCheckout(absolute, cwd, roots)) return "outside";
  if (roots.some((root) => tempRootSet.has(realPathOrSelf(root)) && under(realPathOrSelf(root)))) return "ok";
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

const UNREADABLE_TARGET = /[$`~*{?[]/;

interface JudgeContext {
  cwd: string;
  writableRoots: readonly string[];
  sandboxed: boolean;
}

const MUTATING_GIT_SUBS = new Set([
  "add",
  "commit",
  "checkout",
  "switch",
  "reset",
  "rebase",
  "merge",
  "cherry-pick",
  "revert",
  "rm",
  "fetch",
  "pull",
  "gc",
  "prune",
  "repack",
  "update-index",
  "maintenance",
]);

/**
 * Git config keys the dialog may treat as routine: inert identity/format
 * preferences whose values never execute. The list is an allowlist, not a
 * denylist — the denylist missed whole executor families (`filter.*.smudge`
 * runs on checkout, `core.editor` in every interactive rebase, merge
 * drivers, external diff), each a persistence act that executed later in
 * the human's own terminal. Anything not provably inert is persistent.
 */
const INERT_GIT_CONFIG_KEYS = new Set([
  "user.name",
  "user.email",
  "init.defaultbranch",
  "pull.rebase",
  "pull.ff",
  "fetch.prune",
  "color.ui",
  "color.diff",
  "color.status",
  "merge.conflictstyle",
  "advice.detachedhead",
]);

function isInertGitConfigKey(key: string): boolean {
  return INERT_GIT_CONFIG_KEYS.has(key);
}

/** Destructive-effect signature for dialog kind scopes: a kind grant for the reversible spelling must never resurrect the destructive one (`reset --soft` → `reset --hard`, a kind-scoped `clean -n`...). */
function gitDestructive(sub: string, rest: readonly string[]): boolean {
  if (rest.some((a) => a === "--hard")) return true;
  if (sub === "clean" && rest.some((a) => /^-[a-z]*[fdx]/.test(a))) return true;
  if ((sub === "checkout" || sub === "restore" || sub === "switch") && rest.includes("--")) return true;
  if (sub === "stash" && ["push", "pop", "drop", "clear", "apply"].includes(gitSubSub(rest) || "push")) return true;
  if (sub === "branch" && rest.some((a) => ["-d", "-D", "--delete"].includes(a) || /^-[dD]/.test(a))) return true;
  return false;
}

/** First non-option word after a git subcommand (the sub-subcommand, e.g. `stash list`). */
function gitSubSub(rest: readonly string[]): string {
  return rest.find((a) => !a.startsWith("-")) ?? "";
}

/**
 * A git invocation that rewrites the index, worktree, refs or `.git/config`:
 * a sandbox cannot contain it (`.git` is denied there), so it must be
 * askable instead of dying with EPERM — judged before the sandboxed return.
 * Exempt inside a disposable temp copy (ct_try's scratch, cwd still known):
 * git there is the experiment, not the user's history. Sub-subcommand
 * aware: `stash list`, `tag -l`, `worktree list` and `clean -n` are reads,
 * and asking about them trains reflex approval of the real thing.
 */
function mutatingGitReason(
  peeled: Peeled,
  state: JudgeState,
  ctx: JudgeContext,
): { reason: string; scope?: string } | undefined {
  if (peeled.verb !== "git") return undefined;
  if (state.dirKnown) {
    // Canonicalise via the parent (which exists) so a not-yet-created
    // scratch leaf still compares equal to its temp root.
    const cwd = path.join(landingPath(path.dirname(ctx.cwd), "."), path.basename(ctx.cwd));
    if (tempRoots().some((t) => cwd === t || cwd.startsWith(`${t}${path.sep}`))) return undefined;
  }
  const { sub, rest } = gitSubcommand(peeled.args);
  // Effect-scoped kind: the dialog's "always this kind" memory keys on
  // this scope, so a grant for git-reset-normal never resurrects
  // git-reset-destructive (`--hard`), and `config` grants name their key
  // class below.
  const gitState = (what: string): { reason: string; scope: string } => ({
    reason: `modifies git state in the repository (${what})`,
    scope: `${sub}:${gitDestructive(sub, rest) ? "destructive" : "normal"}`,
  });
  if (sub === "config") {
    const nonOpts = rest.filter((a) => !a.startsWith("-"));
    const mutating =
      rest.some((a) => ["--unset", "--unset-all", "--remove-section", "--rename-section", "--add"].includes(a)) || nonOpts.length >= 2;
    if (!mutating) return undefined;
    // Persistent/executing keys are a hard class, never kind-eligible: one
    // "always" for `user.email` must not auto-approve `core.hooksPath`
    // (runs on the human's next terminal git command, outside any session)
    // or a shell alias. Distinct reason, outside every soft prefix. Only
    // allowlisted inert keys reach the soft reason; a `--global`/`--file`
    // target is outside this repository entirely and always hard.
    const key = (nonOpts[0] ?? "").toLowerCase();
    const outsideRepo = rest.some((a) => ["--global", "--system", "--file", "--worktree"].includes(a));
    if (outsideRepo || !isInertGitConfigKey(key)) {
      return { reason: `sets persistent git config ${key || "(global)"} (executes on future git commands)` };
    }
    return { reason: "writes into a repository's .git/config (git config)", scope: "config:repo-inert" };
  }
  if (sub === "branch" && rest.some((a) => ["-d", "-D", "-m", "-M", "-c", "-C", "--delete", "--move", "--copy"].includes(a) || /^-[dDmMcC]/.test(a))) {
    return gitState("git branch");
  }
  if (sub === "stash") {
    // Bare `git stash` pushes; list/show are reads.
    return ["list", "show"].includes(gitSubSub(rest)) ? undefined : gitState("git stash");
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
    return gitSubSub(rest) === "list" ? undefined : gitState("git worktree");
  }
  if (sub === "remote") {
    return ["update", "prune", "set-head", "rename"].includes(gitSubSub(rest)) ? gitState("git remote") : undefined;
  }
  if (sub === "submodule") {
    return ["update", "sync", "init"].includes(gitSubSub(rest)) ? gitState("git submodule") : undefined;
  }
  return MUTATING_GIT_SUBS.has(sub) ? gitState(`git ${sub}`) : undefined;
}

/**
 * The payload of a `bash -c '<payload>'` segment: the word after a
 * `-c`-carrying flag cluster (`-c`, `-lc`, `-cl`), or attached to it.
 * One extraction for the main judge and the env-leak walker alike.
 */
function shellPayload(peeled: Peeled): string | undefined {
  for (let i = 0; i < peeled.args.length; i++) {
    const a = peeled.args[i];
    if (/^-[a-z]*c$/.test(a)) return peeled.args[i + 1];
    const attached = /^-([a-z]*c)(.+)$/.exec(a);
    if (attached && !/^-[a-z]*$/.test(attached[2])) return attached[2];
  }
  return undefined;
}

/**
 * The root (and repo-relative path) a target lands in, roots canonicalised
 * like `writeVerdict`: the first root containing the landing path wins.
 */
function landingUnderRoot(target: string, ctx: JudgeContext): { root: string; rel: string } | undefined {
  const absolute = landingPath(ctx.cwd, target);
  for (const r of ctx.writableRoots) {
    const real = realPathOrSelf(r);
    if (absolute === real || absolute.startsWith(`${real}${path.sep}`)) return { root: real, rel: path.relative(real, absolute) };
  }
  return undefined;
}

/**
 * A shell write landing in an install tree (node_modules/.venv/…): the
 * sandbox allows it (the tree is inside the writable root), the gate
 * links the real installs into its copy — so the write proves the gate
 * against patched library code, moves no changed file or tree hash, and
 * evaporates on the next fresh install. Judged before the sandboxed
 * return, like mutating git; spellings the text cannot read (variables,
 * globs) are left to the sandbox deny roots for non-installer commands.
 */
function installTargetReason(seg: Segment, peeled: Peeled, ctx: JudgeContext): string | undefined {
  for (const target of writeTargetsFor(seg, peeled)) {
    if (UNREADABLE_TARGET.test(target)) continue;
    const under = landingUnderRoot(target, ctx);
    if (under && hasInstallSegment(under.rel)) {
      return `writes into installed dependencies (${target}), which the gate links rather than copies — the change would prove the gate against edited library code and never ship`;
    }
  }
  return undefined;
}

/**
 * Hard-link creation judged by where its *source* lands: a non-symlink
 * `ln`/`cp -l` from outside the writable roots (or from an install tree,
 * whose entries are hardlinks into a shared store) shares an inode the
 * sandbox cannot see — seatbelt matches paths, and a later write through
 * the link overwrites the outside file's bytes. Sandbox-incompatible:
 * approved, it runs unwrapped and named, never wrapped-and-escaped.
 */
function hardlinkReason(_seg: Segment, peeled: Peeled, ctx: JudgeContext): string | undefined {
  const { verb, args } = peeled;
  const isLink = verb === "ln" || (verb === "cp" && args.some((a) => a === "--link" || /^-{1,2}[a-zA-Z]*l/.test(a) && !a.startsWith("--")));
  if (!isLink) return undefined;
  if (verb === "ln" && args.some((a) => a === "--symbolic" || (/^-{1,2}[a-zA-Z]*s/.test(a) && !a.startsWith("--")))) return undefined;
  const ops = operands(args);
  const hasTargetOpt = args.some((a) => a === "-t" || a === "--target-directory" || a.startsWith("--target-directory="));
  const sources = hasTargetOpt ? ops : ops.slice(0, -1);
  for (const src of sources) {
    if (UNREADABLE_TARGET.test(src)) {
      return `creates a hard link from a path that cannot be read from the text (${src})`;
    }
    const verdict = writeVerdict(src, ctx.cwd, ctx.writableRoots);
    const under = landingUnderRoot(src, ctx);
    if (verdict !== "ok" || (under && hasInstallSegment(under.rel))) {
      return `creates a hard link to ${src}, whose inode is shared with files outside this change's control, so later writes through the link would modify them`;
    }
  }
  return undefined;
}

/** Absolute/~ operands and path-flag values of a swift invocation landing outside the writable roots. */
function swiftOperandOutside(args: readonly string[], ctx: JudgeContext): boolean {
  const pathFlags = new Set(["--package-path", "--build-path", "--scratch-path", "--cache-path", "--config-path", "--toolchain"]);
  const check = (tok: string): boolean => {
    const clean = tok.replace(/["']+$/, "");
    if (!clean || clean.startsWith("-") || clean.includes("://")) return false;
    if (!clean.startsWith("/") && !clean.startsWith("~")) return false;
    return landingUnderRoot(clean, ctx) === undefined;
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (check(a)) return true;
    const eq = /^--[\w-]+=(.+)$/.exec(a);
    if (eq && pathFlags.has(a.slice(0, a.indexOf("="))) && landingUnderRoot(eq[1], ctx) === undefined) return true;
    if (pathFlags.has(a) && args[i + 1] && landingUnderRoot(args[i + 1], ctx) === undefined) return true;
  }
  return false;
}

function judgeSegment(seg: Segment, peeled: Peeled, state: JudgeState, ctx: JudgeContext): Risk | undefined {
  trackAssignments(seg, peeled, state);
  if (peeled.invalid) return undefined;
  if (peeled.unreadableVerb) {
    return { reason: `runs a command named by a variable or substitution (${peeled.verbWord}), whose identity cannot be read from the text` };
  }
  if (peeled.elevation) return { reason: "uses sudo", sandboxIncompatible: true };
  const allWords = [...seg.words, ...seg.redirects.map((r) => r.target ?? "")];
  if (allWords.some(isCredentialWord)) return { reason: "touches a credential file" };
  const leak = envLeakForSegment(seg, peeled, state);
  if (leak) return { reason: leak };
  const remote = remoteReason(peeled);
  if (remote) return { reason: remote };
  const install = installRisk(peeled, ctx.sandboxed);
  if (install) return install;
  // SwiftPM sandboxes its own manifest compilation; nested sandbox-exec
  // always fails, so swift builds cannot run inside Contract's sandbox.
  // The unwrap is operand-confined: a swift invocation aimed at a path
  // outside the writable roots (the asking context routinely carries
  // absolute project paths) is a hard risk outside the self-sandboxing
  // pass, never an unwrapped run against the real tree.
  if (peeled.verb === "swift" && ["build", "test", "run"].includes(subcommandWords(peeled.args)[0] ?? "")) {
    if (swiftOperandOutside(peeled.args, ctx)) return { reason: "swift targets a path outside the writable roots" };
    return { reason: "runs a self-sandboxing toolchain (swift)", sandboxIncompatible: true };
  }
  // osascript executes in other applications (AppleEvents to Terminal,
  // Finder, System Events): the sandbox being escaped is not ours to
  // contain, so it is judged like sudo — hard, and sandbox-incompatible
  // (approved runs unwrapped and named; unattended contexts never reach
  // it, between this judge and the profile's process-exec deny).
  if (peeled.verb === "osascript") {
    return { reason: "runs a script through osascript, which executes outside the sandbox", sandboxIncompatible: true };
  }
  if (SHELL_VERBS.has(peeled.verb)) {
    const stdinRedirect = seg.redirects.some((r) => r.op === "<" && r.target && r.target !== "/dev/null");
    if (seg.heredoc || stdinRedirect) return { reason: "reads its script from stdin, which cannot be judged from the text" };
    if (seg.subs.some((list) => list.length > 0 && ["curl", "wget"].includes(basenameOf(list[0].words.find((w) => !ASSIGNMENT.test(w)) ?? "")))) {
      return { reason: "pipes a downloaded script into a shell" };
    }
    // `bash -c '<payload>'` is a whole second command line in one word:
    // judge it with the same judge (recursion, not new spellings), or
    // every non-write class — sudo, push, env printing, `curl | sh` —
    // sails through a wrapper word.
    const payload = shellPayload(peeled);
    if (payload) {
      // Exec-import: the child inherits exported variables plus this
      // segment's env-overlay sets (they are in the child's env by
      // construction); shell-local tracked vars never reach it.
      const payloadEnv = new Map([...state.env].filter(([k]) => state.exported?.has(k) || state.overlayTouched?.has(k)));
      const inner = judgeList(
        parseSegments(payload),
        { dirKnown: true, env: payloadEnv, envCleared: state.envCleared, imported: new Set(payloadEnv.keys()) },
        ctx,
      );
      if (inner) return inner;
    }
  }
  if (peeled.verb === "eval" && seg.subs.some((list) => list.length > 0 && ["curl", "wget"].includes(basenameOf(list[0].words.find((w) => !ASSIGNMENT.test(w)) ?? "")))) {
    return { reason: "pipes a downloaded script into a shell" };
  }
  const gitMut = mutatingGitReason(peeled, state, ctx);
  if (gitMut) return { reason: gitMut.reason, ...(gitMut.scope ? { scope: gitMut.scope } : {}), sandboxIncompatible: true };
  // Install trees and hard links: both live inside the writable roots,
  // so the sandbox happily allows them — and both defeat the gate's
  // changed-file evidence (linked installs, shared inodes). Judged
  // before the sandboxed return, like mutating git.
  const installHit = installTargetReason(seg, peeled, ctx);
  if (installHit) return { reason: installHit };
  const hardlinkHit = hardlinkReason(seg, peeled, ctx);
  if (hardlinkHit) return { reason: hardlinkHit, sandboxIncompatible: true };
  // Egress is judged before the sandboxed return: the attended profiles
  // keep the network open, so a remote write must reach the human exactly
  // as it does unsandboxed (rsync to a remote destination is a remote
  // write wherever it lands).
  if (peeled.verb === "rsync") {
    const dest = destinationOperand(peeled.args);
    if (dest && /^[^/\s]+:/.test(dest)) return { reason: "writes somewhere remote (not this machine)" };
  }
  if (ctx.sandboxed) return undefined;
  const inline = inlineWriteReason(peeled);
  if (inline) return { reason: inline };
  const targets = writeTargetsFor(seg, peeled);
  for (const target of targets) {
    if (UNREADABLE_TARGET.test(target)) {
      return { reason: `writes to a path spelled with a variable or glob (${target})` };
    }
    if (!state.dirKnown && !path.isAbsolute(target)) {
      return { reason: `writes to a relative path after cd, whose directory is unknown (${target})` };
    }
    const verdict = writeVerdict(target, ctx.cwd, ctx.writableRoots);
    if (verdict === "protected") {
      return { reason: `writes into a repository's .git or .pi (${target})` };
    }
    if (verdict === "outside") {
      return { reason: `writes outside the allowed folders (${target})` };
    }
  }
  return undefined;
}

/**
 * Every segment's risk, in order. Judging stops at no segment: the
 * first risk used to be the only one ever reached, so a benign first
 * segment (git add, swift build) hid a push, a sudo or an env dump
 * behind it — through the dialog headline, the kind memory, the
 * sandbox-unwrap decision and ct_try's refusal alike.
 */
function collectRisks(segments: Segment[], state: JudgeState, ctx: JudgeContext): Risk[] {
  const risks: Risk[] = [];
  let prevVerb = "";
  let prevPipe = false;
  for (const seg of segments) {
    const peeled = peelVerb(seg.words);
    // Pipe into a shell: the previous segment's output is this one's stdin.
    if (prevPipe && (prevVerb === "curl" || prevVerb === "wget") && SHELL_VERBS.has(peeled.verb)) {
      risks.push({ reason: "pipes a downloaded script into a shell" });
    }
    const preEnv = new Map(state.env);
    const preExported = state.exported ? new Set(state.exported) : undefined;
    const preDeclared = state.declared ? new Set(state.declared) : undefined;
    const preImported = state.imported ? new Set(state.imported) : undefined;
    const preCleared = state.envCleared;
    const risk = judgeSegment(seg, peeled, state, ctx);
    if (risk) risks.push(risk);
    if (peeled.chdir || ["cd", "pushd", "popd"].includes(peeled.verb)) state.dirKnown = false;
    // Substitutions expand in the caller — before this segment's
    // leading assignments and env overlay apply — so they judge from
    // the pre-segment snapshot, exported/declared/cleared included (a
    // forked subshell keeps all three; verified against bash).
    // (Payloads are different: child processes that DO see the overlay
    // but import only exported vars, judged inside judgeSegment.)
    for (const sub of seg.subs) {
      risks.push(
        ...collectRisks(
          sub,
          {
            dirKnown: true,
            env: new Map(preEnv),
            exported: preExported ? new Set(preExported) : undefined,
            declared: preDeclared ? new Set(preDeclared) : undefined,
            imported: preImported ? new Set(preImported) : undefined,
            envCleared: preCleared,
          },
          ctx,
        ),
      );
    }
    // The segment's env overlay ends here: later segments see the
    // shell state as it was before this segment's `env` wrapper ran.
    restoreOverlay(state);
    prevVerb = peeled.verb;
    prevPipe = seg.pipeToNext;
  }
  return risks;
}

/**
 * The one verdict for a whole command line: every distinct reason
 * named (segment order), sandbox-incompatible when any segment cannot
 * run inside the sandbox. A single-risk command reads exactly as it
 * did before aggregation existed.
 */
function judgeList(segments: Segment[], state: JudgeState, ctx: JudgeContext): Risk | undefined {
  const all = collectRisks(segments, state, ctx);
  if (all.length === 0) return undefined;
  // Flatten nested aggregates (a `bash -c` payload judges through this
  // same function and returns one joined Risk): re-joining here would
  // re-hide the inner segments from every reasons[] consumer — the
  // dialog conjunction and ct_try's all-swift pass both defeated by
  // `bash -c 'swift build; sudo true'`.
  const reasons = [...new Set(all.flatMap((r) => r.reasons ?? [r.reason]))];
  const scopes = [...new Set(all.flatMap((r) => r.scopes ?? (r.scope ? [r.scope] : [])))];
  const top = segments.length === 1 ? segments[0] : undefined;
  const simple = Boolean(
    top && !top.pipeToNext && !top.heredoc && top.subs.every((s) => s.length === 0) && all.every((r) => r.simple !== false),
  );
  return {
    reason: reasons.join("; "),
    reasons,
    ...(scopes.length > 0 ? { scopes } : {}),
    ...(all.some((r) => r.sandboxIncompatible) ? { sandboxIncompatible: true } : {}),
    simple,
  };
}

export function commandRisk(command: string, options: RiskOptions): Risk | undefined {
  if (hasHiddenControl(command)) return { reason: "contains hidden control or bidi characters" };
  const ctx: JudgeContext = { cwd: options.cwd, writableRoots: options.writableRoots, sandboxed: options.sandboxed ?? false };
  const state: JudgeState = { dirKnown: true, env: new Map() };
  return judgeList(parseSegments(command), state, ctx);
}
