/**
 * Recovery helpers for agent-loop failure modes:
 * - a reply whose tool call was written as text (so no tool ran) is detected
 *   and retried with a schema reminder instead of accepted as the answer;
 * - a completion cut at the output token limit is classified by where it
 *   stopped, so the retry asks for the right shorter move;
 * - exact repeated tool calls are counted and reminded at 3, 5 and 8 repeats,
 *   so the builder changes approach instead of looping.
 */
import crypto from "node:crypto";

export const MAX_OUTPUT_LIMIT_RETRIES = 2;
export const MAX_TEXT_TOOL_CALL_RETRIES = 3;
export const REPEAT_REMINDER_THRESHOLDS: readonly number[] = [3, 5, 8];
export const REPEAT_ARGUMENT_PREVIEW_CHARS = 500;
/** Contract's own gate tool has its stall accounting and verdict reuse; it neither counts nor resets the chain. */
export const REPEAT_REMINDER_EXCLUDED: ReadonlySet<string> = new Set(["ct_done"]);
export const REPEAT_REMINDER_TYPE = "contract-repeat-reminder";

type Part = { type?: unknown; text?: unknown };

function textParts(content: readonly unknown[] | undefined): string[] {
  const out: string[] = [];
  for (const part of content ?? []) {
    if (!part || typeof part !== "object") continue;
    const p = part as Part;
    if (p.type === "text" && typeof p.text === "string" && p.text.trim()) out.push(p.text);
  }
  return out;
}

export function hasStructuredToolCall(content: readonly unknown[] | undefined): boolean {
  return (content ?? []).some((part) => part && typeof part === "object" && (part as Part).type === "toolCall");
}

/** Where a completion cut at the output token limit stopped. */
export function cutOffWhere(content: readonly unknown[] | undefined): "reasoning" | "answer" | "tool-call" {
  if (hasStructuredToolCall(content)) return "tool-call";
  return textParts(content).length > 0 ? "answer" : "reasoning";
}

/** The retry message after a completion was discarded at the output token limit. */
export function cutOffFeedback(where: "reasoning" | "answer", outputTokens?: number): string {
  let text = "Your previous response was discarded because it reached the output token limit";
  if (outputTokens && outputTokens > 0) text += ` after ${outputTokens} tokens`;
  text += ". ";
  text +=
    where === "reasoning"
      ? "Use what you already have. Choose one concrete next step, a tool call or your answer, and do not restart the analysis."
      : "Give a shorter answer; lead with the conclusion and keep only what the question asked for.";
  return text;
}

export interface FoundTextToolCall {
  /** The known tool the text named, or undefined when only tool-call syntax was found. */
  name?: string;
}

const TOOL_CALL_MARKERS = [
  "<tool_call>",
  "</tool_call>",
  "<function=",
  "[TOOL_CALLS]",
  "<|tool_call",
  "<\uFF5Ctool\u2581calls\u2581begin\uFF5C>",
  "<\uFF5Ctool\u2581call\u2581begin\uFF5C>",
  "<function_calls>",
  "<invoke name=",
];

/** Remove fenced code blocks so examples of tool-call syntax in an answer are not read as calls. */
function stripFencedCode(text: string): string {
  const out: string[] = [];
  let fence: { char: string; len: number } | undefined;
  for (const line of text.split("\n")) {
    if (!fence) {
      const open = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
      if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
        fence = { char: open[1][0], len: open[1].length };
        continue;
      }
      out.push(line);
    } else {
      const close = /^\s*(`+|~+)\s*$/.exec(line);
      if (close && close[1][0] === fence.char && close[1].length >= fence.len) fence = undefined;
    }
  }
  return out.join("\n");
}

/** Remove inline code spans (a backtick run closed by one of the same length). */
function stripInlineCode(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] !== "`") {
      out += text[i++];
      continue;
    }
    let run = 1;
    while (text[i + run] === "`") run++;
    let search = i + run;
    let close = -1;
    while (search < text.length) {
      if (text[search] !== "`") {
        search++;
        continue;
      }
      let other = 1;
      while (text[search + other] === "`") other++;
      if (other === run) {
        close = search;
        break;
      }
      search += other;
    }
    if (close >= 0) {
      i = close + run;
    } else {
      out += text.slice(i, i + run);
      i += run;
    }
  }
  return out;
}

function proseOf(content: readonly unknown[] | undefined): string {
  return stripInlineCode(stripFencedCode(textParts(content).join("\n")));
}

function isEscaped(text: string, at: number): boolean {
  let count = 0;
  for (let i = at - 1; i >= 0 && text[i] === "\\"; i--) count++;
  return count % 2 === 1;
}

/** The `{` that opens the JSON object containing `at`; strings are skipped. */
function objectStart(text: string, at: number): number | undefined {
  let depth = 0;
  let index = at;
  while (index > 0) {
    index--;
    const ch = text[index];
    if (ch === '"' && !isEscaped(text, index)) {
      let quote = index - 1;
      while (quote >= 0 && !(text[quote] === '"' && !isEscaped(text, quote))) quote--;
      if (quote < 0) return undefined;
      index = quote;
    } else if (ch === "}") {
      depth++;
    } else if (ch === "{") {
      if (depth === 0) return index;
      depth--;
    }
  }
  return undefined;
}

function stringEnd(text: string, at: number): number {
  let i = at + 1;
  while (i < text.length) {
    if (text[i] === "\\") i += 2;
    else if (text[i] === '"') return i + 1;
    else i++;
  }
  return text.length;
}

/** Whether the JSON object opened at `start` has a top-level arguments/parameters key. */
function objectHasArguments(text: string, start: number): boolean {
  let depth = 0;
  let at = start + 1;
  while (at < text.length) {
    const ch = text[at];
    if (ch === '"') {
      if (depth === 0) {
        for (const key of ['"arguments"', '"parameters"']) {
          if (text.startsWith(key, at)) {
            let after = at + key.length;
            while (/\s/.test(text[after] ?? "")) after++;
            if (text[after] === ":") return true;
          }
        }
      }
      at = stringEnd(text, at);
      continue;
    }
    if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") {
      if (depth === 0) return false;
      depth--;
    }
    at++;
  }
  return false;
}

function jsonNamedTool(text: string, names: Set<string>): string | undefined {
  let from = 0;
  for (;;) {
    const at = text.indexOf('"name"', from);
    if (at < 0) return undefined;
    from = at + 6;
    let valueAt = at + 6;
    while (/\s/.test(text[valueAt] ?? "")) valueAt++;
    if (text[valueAt] !== ":") continue;
    valueAt++;
    while (/\s/.test(text[valueAt] ?? "")) valueAt++;
    if (text[valueAt] !== '"') continue;
    const endQuote = text.indexOf('"', valueAt + 1);
    if (endQuote < 0) continue;
    const name = text.slice(valueAt + 1, endQuote);
    if (!names.has(name)) continue;
    const start = objectStart(text, at);
    if (start !== undefined && objectHasArguments(text, start)) return name;
  }
}

function isNameChar(ch: string | undefined): boolean {
  return Boolean(ch && /[A-Za-z0-9_-]/.test(ch));
}

/** A known tool whose name is directly followed by JSON arguments (optionally after `[ARGS]`). */
function toolNameBeforeArguments(text: string, names: Set<string>): string | undefined {
  for (const name of names) {
    let from = 0;
    for (;;) {
      const at = text.indexOf(name, from);
      if (at < 0) break;
      from = at + name.length;
      if (isNameChar(at > 0 ? text[at - 1] : undefined)) continue;
      let after = text.slice(at + name.length);
      if (after.startsWith("[ARGS]")) after = after.slice(6);
      if (!after.startsWith("{")) continue;
      if (after.slice(1).trimStart().startsWith('"')) return name;
    }
  }
  return undefined;
}

/**
 * A tool call written as text in a reply that has no structured tool call.
 * Reasoning and code blocks are not read, so a reply showing tool-call syntax
 * as code is an answer.
 */
export function findTextToolCall(content: readonly unknown[] | undefined, toolNames: readonly string[]): FoundTextToolCall | undefined {
  if (hasStructuredToolCall(content)) return undefined;
  const names = new Set(toolNames.filter((name) => typeof name === "string" && name.length > 0));
  if (names.size === 0) return undefined;
  const text = proseOf(content);
  if (!text.trim()) return undefined;
  const named = jsonNamedTool(text, names) ?? toolNameBeforeArguments(text, names);
  if (named) return { name: named };
  if (TOOL_CALL_MARKERS.some((marker) => text.includes(marker))) return {};
  return undefined;
}

/** The retry message after a reply containing a text-form tool call was discarded. */
export function textToolCallFeedback(found: FoundTextToolCall): string {
  const call = found.name ? `a \`${found.name}\` tool call` : "a tool call";
  return `Your previous response was discarded because it contained ${call} written as text, which could not be read, so no tool ran. If you meant to call a tool, call it with its arguments as one valid JSON object that matches its input schema. If you meant to show tool-call syntax, put it in a code block.`;
}

export interface RepeatCallState {
  key: string;
  count: number;
}

function canonical(value: unknown, depth = 0): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (depth > 10) return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item, depth + 1)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(obj[key], depth + 1)}`)
    .join(",")}}`;
}

/** Canonical JSON for tool arguments: object key order ignored, so equivalent calls match. */
export function canonicalToolArguments(input: unknown): string {
  return canonical(input);
}

/** Stable identity of one tool call (tool + canonical arguments); the result is deliberately not part of it. */
export function repeatCallKey(toolName: string, canonicalArguments: string): string {
  return crypto.createHash("sha256").update(`${toolName}\0${canonicalArguments}`).digest("hex");
}

function previewArguments(canonicalArguments: string): string {
  const chars = [...canonicalArguments];
  if (chars.length <= REPEAT_ARGUMENT_PREVIEW_CHARS) return canonicalArguments;
  const omitted = chars.length - REPEAT_ARGUMENT_PREVIEW_CHARS;
  return `${chars.slice(0, REPEAT_ARGUMENT_PREVIEW_CHARS).join("")}… (+${omitted} more chars)`;
}

/** The advisory reminder at one of the configured exact repeat counts, or undefined. */
export function repeatReminder(toolName: string, canonicalArguments: string, count: number): string | undefined {
  if (!REPEAT_REMINDER_THRESHOLDS.includes(count)) return undefined;
  if (count === REPEAT_REMINDER_THRESHOLDS[0]) {
    return "You are repeating the exact same tool call with identical arguments. Carefully analyze the previous result before calling again: if the task is not complete, try a different approach or different arguments instead of repeating the call; if it is complete, call ct_done.";
  }
  const name = toolName.replace(/[\r\n]+/g, " ").slice(0, 60);
  return `Repeated tool call detected:\n- tool: ${name}\n- consecutive_calls: ${count}\n- arguments: ${previewArguments(canonicalArguments)}\nThe repeated calls are not making progress. Do not call this tool with these exact arguments again. Inspect the latest result and choose a different action, different arguments, or call ct_done if the work is complete.`;
}
