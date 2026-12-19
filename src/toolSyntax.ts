/**
 * Parsing for the pseudo tool-call protocol (see tools.ts for the protocol itself). Pure and
 * import-free so the window builder and the tests can use it without loading config.
 *
 * The model reliably *opens* a call correctly but often fumbles the close: the 2026-10-11 model
 * A/B found 7 of 26 V4 Flash calls (11 of 26 on 0731) closed with `</tool_calls>`, `</tool_code>`,
 * `</tool_cost>`, `</tool_called`, `</tool_cal>`… and prod had leaked 4 such raw tags. Instead
 * of listing closers, a call is read as opener + one balanced JSON object, and *everything after
 * that object is dropped*: the protocol says the call ends the turn, and send.ts already stops
 * streaming at the opener, so this keeps the stored row equal to what reached the chat. Text
 * after a call is junk in practice (a mangled closer, or an invented result like "double
 * checked, it's $0.15").
 */

// Lowercase prefixes shared by the streaming guard and final parser. An incomplete
// DeepSeek native call must never be treated as prose, even across token boundaries.
export const TOOL_CALL_OPENERS = [
  '<tool_call>', '<tool_calls>', '<tool_code>',
  '<｜dsml｜', '</｜dsml｜', '<|dsml|', '</|dsml|',
] as const;

const OPENER_RE = /<tool_(?:calls?|code)>|<\/?[｜|]dsml[｜|]/i;

/** A parsed tool call from the model's output. */
export interface ParsedToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

/** Where a call starts in a text, and the call itself (null when the JSON after the opener is unusable). */
export interface ToolCallSpan {
  start: number;
  call: ParsedToolCall | null;
}

/** Index just past the balanced JSON object starting at `from` (a `{`), or -1 if it never closes. */
function endOfJsonObject(text: string, from: number): number {
  let depth = 0;
  let inString = false;
  for (let i = from; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return i + 1;
  }
  return -1;
}

/**
 * A Flash provider can return DSML instead of the requested JSON protocol. Accept only
 * a complete, single web lookup with a string query in the observed arguments envelope.
 * Never reinterpret arbitrary embedded JSON or dispatch other native calls.
 */
function parseNativeSearch(text: string): ParsedToolCall | null {
  const match = /^<｜DSML｜\s*calls>\s*<｜DSML｜\s*invoke name="web_search">\s*<｜DSML｜\s*parameter name="arguments" string="false">([^]*?)<\/｜DSML｜\s*parameter>\s*<\/｜DSML｜\s*invoke>\s*<\/｜DSML｜\s*calls>\s*$/i.exec(text);
  if (!match) return null;
  try {
    const query = JSON.parse(match[1])?.query;
    if (typeof query === 'string' && query.trim()) {
      return { name: 'web_search', arguments: { query: query.trim() } };
    }
  } catch {
    // Invalid native JSON is still control text and must be suppressed.
  }
  return null;
}

/**
 * Finds the first tool-call opener. Returns null when there is none; otherwise its position and
 * the parsed call, or `call: null` when the opener isn't followed by a complete JSON object with
 * a string `name` (truncated or garbled). Either way the text from `start` on is not prose.
 */
export function locateToolCall(text: string): ToolCallSpan | null {
  const m = OPENER_RE.exec(text);
  if (!m) return null;
  const start = m.index;
  if (m[0].toLowerCase().includes('dsml')) {
    return { start, call: parseNativeSearch(text.slice(start)) };
  }
  const brace = text.indexOf('{', start + m[0].length);
  if (brace === -1 || text.slice(start + m[0].length, brace).trim() !== '') return { start, call: null };
  const end = endOfJsonObject(text, brace);
  if (end === -1) return { start, call: null };
  try {
    const parsed = JSON.parse(text.slice(brace, end)) as { name?: unknown; arguments?: unknown };
    if (typeof parsed !== 'object' || parsed === null || typeof parsed.name !== 'string') {
      return { start, call: null };
    }
    const args =
      typeof parsed.arguments === 'object' && parsed.arguments !== null
        ? (parsed.arguments as Record<string, unknown>)
        : {};
    return { start, call: { name: parsed.name, arguments: args } };
  } catch {
    return { start, call: null };
  }
}

/** The first well-formed tool call in the model's output, or null. */
export function parseToolCall(text: string): ParsedToolCall | null {
  return locateToolCall(text)?.call ?? null;
}

/**
 * The prose before the first tool-call opener (valid or not), trimmed; the whole text, trimmed, when
 * there's no opener. A garbled call is cut too: a raw tag must never reach the chat.
 */
export function stripToolCalls(text: string): string {
  const span = locateToolCall(text);
  return (span ? text.slice(0, span.start) : text).trim();
}
