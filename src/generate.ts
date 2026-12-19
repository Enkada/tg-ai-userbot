/**
 * Reply generation with the model's `web_search` tool loop, in one place.
 *
 * The control flow is identical wherever the bot generates a reply — issue a completion,
 * and while the model answers with a `<tool_call>` for `web_search`, run the search, feed
 * the result back, and ask again, up to a per-turn cap (anti-loop). Only *two* things differ
 * between callers, captured by {@link ToolLoopStrategy}:
 *
 *  - **reactive** (an incoming user message): the search is persisted against the user's
 *    message row, and each follow-up call rebuilds the window from the DB — so the search
 *    result enters long-term context like any other turn. See {@link persistedSearchStrategy}.
 *  - **proactive** (a bot-initiated opener): the trigger is an ephemeral "reach out first"
 *    cue that is deliberately never stored, so it has no row to hang a search on. The search
 *    is kept in memory and appended to the cue for the next call only; nothing is persisted
 *    except the final opener text the caller sends. See {@link ephemeralSearchStrategy}.
 *
 * Keeping the loop here means the search cap, parsing, logging, and error handling live once.
 */
import { config } from './config.js';
import { createLogger } from './logger.js';
import { chat, type ChatMessage, type ChatResult } from './llm.js';
import {
  conversationGapMs,
  getRecentTexts,
  getWindow,
  getWindowExcluding,
  saveSearch,
  withSearches,
  type SearchEntry,
} from './memory.js';
import { SEARCH_FIRST_CUE, SELFIE_FORMAT_CUE, gapHeadsUpClause, replyFormatCue, rerollAngleCue, scheduleClause } from './prompts/index.js';
import { dayPeriod } from './prompts/render.js';
import { scheduleNow } from './schedule.js';
import { isSearchConfigured, webSearch } from './search.js';
import { isSelfieAvailable } from './selfie.js';
import { avoidListClause } from './tics.js';
import { locateToolCall } from './toolSyntax.js';
import type { ReplyStreamer } from './send.js';

const log = createLogger('generate');

/**
 * The two caller-specific seams of the tool loop: how to assemble the history for the next
 * model call (reflecting every search recorded so far), and how to record a completed search.
 */
export interface ToolLoopStrategy {
  /** History (system prompt is added separately) for the next `chat` call. */
  buildHistory(): ChatMessage[];
  /** Record one finished search at 0-based position `idx`, so the next {@link buildHistory} includes it. */
  recordSearch(idx: number, query: string, summary: string): void;
}

/**
 * Generates a reply, running the model's `web_search` tool calls in a loop. The first call
 * is the normal reply; if its output is a `<tool_call>`, the search runs, the strategy
 * records it, and the model is asked again — now grounded — until it answers in prose or the
 * per-turn cap is hit. When search is unconfigured there are no tools, so this is one call.
 * `label` is a short context tag for log lines (e.g. `chat 42`, `proactive chat 42`).
 *
 * When a {@link ReplyStreamer} is supplied it's threaded in as the token sink so prose is sent
 * to the chat as it generates. Each completion is a fresh pass ({@link ReplyStreamer.beginPass}),
 * so the streamer suppresses the intermediate tool-call passes and streams only the final prose.
 * The caller still gets the full {@link ChatResult} back to finalize and persist.
 *
 * An optional `signal` aborts the in-flight model call (each pass) — `/stop` uses it to cut a
 * runaway generation short; the aborted call rejects with an `AbortError` for the caller to handle.
 */
export async function generateReply(
  systemPrompt: string,
  strategy: ToolLoopStrategy,
  label: string,
  streamer?: ReplyStreamer,
  signal?: AbortSignal,
): Promise<ChatResult> {
  const run = (): Promise<ChatResult> => {
    streamer?.beginPass();
    return chat(systemPrompt, strategy.buildHistory(), streamer?.onToken, signal);
  };

  let result = await run();
  if (!isSearchConfigured()) return result;

  // One retry for a malformed tool-only pass. No prose or side effects to repeat.
  let span = locateToolCall(result.content);
  if (span?.start === 0 && !span.call) {
    result = await run();
    span = locateToolCall(result.content);
  }

  const max = config.tavily.maxSearchesPerTurn;
  for (let searchCount = 0; searchCount < max; searchCount++) {
    const call = span?.call;
    if (!call || call.name !== 'web_search') break;
    const query = String(call.arguments.query ?? '').trim();
    if (!query) break;

    let summary: string;
    try {
      summary = await webSearch(query);
      log.info(`Web search ${searchCount + 1}/${max} for ${label}: ${query}`);
    } catch (err) {
      log.error('Web search failed:', err);
      summary = 'search failed — no results available right now.';
    }
    strategy.recordSearch(searchCount, query, summary);
    result = await run();
    span = locateToolCall(result.content);
  }
  return result;
}

/**
 * The tic avoid-list for a chat's next reply (tics.ts:avoidListClause) — '' when she hasn't been
 * leaning on anything. Computed from her raw stored replies, not the laundered window.
 */
export function avoidListFor(chatId: number): string {
  const { her, his } = getRecentTexts(chatId);
  return avoidListClause(her, his);
}

/**
 * Returns `history` with {@link replyFormatCue} appended to the trailing user turn — after
 * the photo/search blocks getWindow already composed into it. No-op when the last turn isn't
 * a user message. Proactive openers never pass through here: their director cue carries its
 * own "keep it short", and stacking both would double-cue the turn.
 */
export function withReplyCue(
  history: ChatMessage[],
  userName: string,
  opts: { now?: Date; angle?: string; gapMs?: number | null; avoid?: string; searchFirst?: boolean } = {},
): ChatMessage[] {
  const last = history[history.length - 1];
  if (!last || last.role !== 'user') return history;
  const now = opts.now ?? new Date();
  // Each clause is spliced before the closing `]`. Gap and schedule sit with the clock —
  // they're the rest of the "when/where are we" picture, and that adjacency is the order the
  // wordings were tested in (see prompts/index.ts:scheduleClause).
  let cue = replyFormatCue(userName, now, dayPeriod(now.getHours()));
  if (opts.gapMs != null) cue = `${cue.slice(0, -1)}${gapHeadsUpClause(userName, opts.gapMs)}]`;
  const slot = scheduleNow(now);
  if (slot) cue = `${cue.slice(0, -1)}${scheduleClause(userName, slot)}]`;
  if (opts.avoid) cue = `${cue.slice(0, -1)}${opts.avoid}]`;
  if (opts.angle) cue = `${cue.slice(0, -1)}${rerollAngleCue(userName, opts.angle)}]`;
  // The selfie sentence joins the cue only while the tool is actually offered — otherwise
  // it would instruct the model to call a tool that isn't in its list.
  if (isSelfieAvailable()) cue = `${cue.slice(0, -1)}${SELFIE_FORMAT_CUE}]`;
  if (opts.searchFirst) cue = `${cue.slice(0, -1)}${SEARCH_FIRST_CUE}]`;
  return [...history.slice(0, -1), { role: 'user', content: `${last.content}\n${cue}` }];
}

// A hint to the model, never a direct dispatch. Avoid local lookups, quoted records and
// follow-up passes. Ambiguous requests still go through the normal tool decision.
export function explicitWebLookup(text: string): boolean {
  const request = text.trim();
  if (/\[you already searched|^\[|^>|\b(?:don't|do not|never|no need to|without)\b/i.test(request)) return false;
  if (/\b(?:my|our|your|the) (?:files?|messages?|chat|history|memory|documents?|code|emails?|inbox|contacts?)\b/i.test(request)) return false;
  const command = request.replace(/^(?:please|can you|could you)\s+/i, '');
  return /^search(?:[,:]|\s+(?:the web|online|for|google)\b)/i.test(command)
    || /^look (?:it|this|that) up\b/i.test(command)
    || /^check,\s+there's a new\b.*\b(?:release|model|checkpoint|update)\b/i.test(command)
    || /\b(?:you can search|might as well search|use your search tool)\b/i.test(request);
}

/**
 * Reactive strategy: persist each search against the triggering user message (`userRowId`)
 * and rebuild the window from the DB, so the result is injected as a `[you already searched
 * the web …]` block on that turn and carried into future context. The rebuilt window gets
 * the format cue on its final user turn (see {@link replyFormatCue}).
 */
export function persistedSearchStrategy(
  chatId: number,
  userRowId: number,
  userName: string,
): ToolLoopStrategy {
  let searched = false;
  return {
    buildHistory: () => {
      const history = getWindow(chatId);
      const last = history.at(-1);
      return withReplyCue(history, userName, {
        gapMs: conversationGapMs(chatId),
        avoid: avoidListFor(chatId),
        searchFirst: !searched && isSearchConfigured() && config.tavily.maxSearchesPerTurn > 0 &&
          last?.role === 'user' && explicitWebLookup(last.content),
      });
    },
    recordSearch: (idx, query, summary) => {
      saveSearch(userRowId, idx, query, summary);
      searched = true;
    },
  };
}

/**
 * Proactive strategy: hold searches in memory and append them to the ephemeral opener `cue`
 * for the next call only. Nothing is persisted — the cue must not leak into stored context
 * (it would corrupt the user-activity timer and plant a phantom user turn), so neither may a
 * search hung off it. The final opener text the caller sends is what gets remembered.
 *
 * `opts.excludeId` drops one message row from the window: `/reroll` regenerates a reach-out
 * against the context it originally had, which is the window *without* the opener being
 * replaced (see {@link getWindowExcluding}).
 */
export function ephemeralSearchStrategy(
  chatId: number,
  cue: string,
  opts: { excludeId?: number } = {},
): ToolLoopStrategy {
  const searches: SearchEntry[] = [];
  const window = () =>
    opts.excludeId === undefined ? getWindow(chatId) : getWindowExcluding(chatId, opts.excludeId);
  return {
    buildHistory: () => [...window(), { role: 'user', content: withSearches(cue, searches) }],
    recordSearch: (_idx, query, summary) => {
      searches.push({ query, summary });
    },
  };
}
