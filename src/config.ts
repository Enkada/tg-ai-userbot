import 'dotenv/config';

// Lock the process timezone before any `Date` is constructed, so the {{period}} tag and
// the proactive scheduler agree on "what hour it is" regardless of the host's timezone.
// Node re-reads process.env.TZ on assignment, so setting it here is enough.
process.env.TZ = process.env.TIMEZONE?.trim() || 'Europe/Moscow';

/**
 * Reads a required environment variable, throwing a clear error if it is missing.
 */
function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name} (check your .env file)`);
  }
  return value;
}

/**
 * Reads a numeric environment variable, falling back to `fallback` when unset and
 * throwing on a non-numeric value (so a typo fails loudly at startup instead of
 * silently becoming NaN in a request body).
 */
function numberEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new Error(`Environment variable ${name} must be a number, got: "${raw}"`);
  }
  return value;
}

/**
 * Reads an optional numeric environment variable: unset/blank ⇒ undefined (callers omit
 * the field from request bodies entirely, leaving the serving provider's default in
 * effect), non-numeric ⇒ throw, same as {@link numberEnv}.
 */
function optionalNumberEnv(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new Error(`Environment variable ${name} must be a number, got: "${raw}"`);
  }
  return value;
}

/**
 * Parses a comma-separated list of numeric Telegram user IDs.
 */
function parseIdList(raw: string | undefined): number[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .map((part) => {
      const id = Number(part);
      if (!Number.isInteger(id)) {
        throw new Error(`Invalid user ID in WHITELIST: "${part}"`);
      }
      return id;
    });
}

/** Splits a comma-separated env value into trimmed, non-empty strings. */
function parseCsv(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/** `CHAT_COMMANDS`: null = every command enabled; otherwise the set of enabled primary names. */
function parseChatCommands(raw: string | undefined): Set<string> | null {
  const value = raw?.trim().toLowerCase() ?? '';
  if (value === '' || value === 'all') return null;
  if (value === 'none') return new Set();
  // Names are validated against the registry at startup (commands.ts) — a typo throws there.
  return new Set(parseCsv(value).map((name) => name.replace(/^\//, '')));
}

/**
 * Reads a boolean env var. Accepts true/1/yes/on and false/0/no/off (case-insensitive);
 * unset/empty falls back, anything else throws so a typo fails loudly at startup.
 */
function boolEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = raw.trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(value)) return true;
  if (['false', '0', 'no', 'off'].includes(value)) return false;
  throw new Error(`Environment variable ${name} must be a boolean, got: "${raw}"`);
}

/** Recommended low-TTFT upstreams for the Gemma model (see provider-latency analysis). */
const DEFAULT_PROVIDER_ORDER = ['deepinfra', 'google-vertex', 'cloudflare'];

export const config = {
  apiId: Number(required('API_ID')),
  apiHash: required('API_HASH'),
  phone: required('PHONE'),
  whitelist: new Set(parseIdList(process.env.WHITELIST)),
  sessionPath: process.env.SESSION_PATH ?? 'data/userbot.session',
  dbPath: process.env.DB_PATH ?? 'data/userbot.db',
  /**
   * Which slash commands work in the chat: `all` (default), `none`, or a comma list of command
   * names (`status,stop`). A disabled command is still intercepted: it gets a short panel notice
   * and is deleted, never reaching her. The operator surface lives outside the conversation (panel / agent), so
   * prod runs `none`: no rerolls, no deletes, what's said stays said.
   */
  chatCommands: parseChatCommands(process.env.CHAT_COMMANDS),
  /**
   * Optional proxy for the MTProto connection, used where Telegram's data centres are
   * blocked at the network level. Accepts any URL understood by
   * mtcute's `proxyTransportFromUrl`: `socks5://user:pass@host:port`,
   * `http://user:pass@host:port`, or an MTProxy `https://t.me/proxy?server=…&port=…&secret=…`.
   * Unset ⇒ connect directly. The proxy only sees encrypted MTProto, never message contents.
   */
  proxyUrl: process.env.PROXY_URL?.trim() || undefined,
  llm: {
    // ---- System prompt, assembled from three layers (persona + technical + tools) ----
    /**
     * Legacy persona file, now only a migration seed: the persona lives in the DB
     * (persona_versions, edited via /persona) and this file is read once to seed the table
     * when it's empty — so a pre-DB install keeps its tweaked persona. Never written, and
     * absent on every migrated install (it's gitignored).
     */
    personaPromptPath: 'prompts/system/persona.txt',
    /** Shipped default persona: the first-run seed (when no legacy file exists) and the source for /persona default. */
    personaDefaultPath: 'prompts/system/persona.default.txt',
    /** App-owned appearance layer: the character's actual look, referenced by persona and selfies alike. */
    appearancePromptPath: 'prompts/system/appearance.txt',
    /** App-owned technical layer (current app limits + dynamic context). Evolves with features; never user-copied. */
    technicalPromptPath: 'prompts/system/technical.txt',
    /** The user's usual weekly schedule, feeding the cue-side "where is he right now" line (see src/schedule.ts). */
    schedulePromptPath: 'prompts/system/schedule.txt',
    /** App-owned tool-protocol scaffold; its {{tools}} tag is filled with the available-tools list. */
    toolsPromptPath: 'prompts/tools/tools.txt',
    // ---- Shared generation params (apply to whichever provider is active) ----
    temperature: numberEnv('LLM_TEMPERATURE', 0.7),
    maxTokens: numberEnv('LLM_MAX_TOKENS', 512),
    compactReplies: boolEnv('COMPACT_REPLIES', false),
    /**
     * Optional sampling knobs for the CHAT path only (captions and summaries keep their
     * own low-temperature settings). Each is sent verbatim as its OpenAI-style field when
     * set and omitted from the request entirely when blank — there are no code defaults,
     * so a blank knob means "whatever the serving provider defaults to". Guidance for the
     * current model lives in .env.example.
     */
    topP: optionalNumberEnv('LLM_TOP_P'),
    minP: optionalNumberEnv('LLM_MIN_P'),
    presencePenalty: optionalNumberEnv('LLM_PRESENCE_PENALTY'),
    frequencyPenalty: optionalNumberEnv('LLM_FREQUENCY_PENALTY'),
    /** Hard cap on an image caption's length — the backstop against verbose descriptions. */
    captionMaxTokens: numberEnv('LLM_CAPTION_MAX_TOKENS', 150),
    /** Lower than chat temperature: captions should be factual, not creative. */
    captionTemperature: numberEnv('LLM_CAPTION_TEMPERATURE', 0.3),
    /**
     * Optional dedicated OpenRouter vision slug used to caption photos when the *active* chat
     * model can't see images (e.g. a text-only local model). When the active model has vision,
     * it normally captions with its own model unless OpenRouter prefers this slug. Unset
     * ⇒ no fallback, so a photo is dropped whenever the active model lacks vision. Routed through
     * OpenRouter like {@link config.summary.model}, so it also requires OPENROUTER_API_KEY.
     */
    captionModel: process.env.CAPTION_MODEL?.trim() || undefined,
    /** Hard cap on a single generation request, so a hung server can't wedge a chat. */
    timeoutMs: numberEnv('LLM_TIMEOUT_MS', 120_000),
    // ---- Local provider (llama.cpp, OpenAI-compatible) — the primary ----
    local: {
      /** Base URL of the local llama.cpp server. No trailing slash. */
      baseUrl: (process.env.LOCAL_LLM_BASE_URL ?? 'http://localhost:5001').replace(/\/+$/, ''),
      /** Model name sent in the request body. llama.cpp ignores it but the field is required. */
      model: process.env.LOCAL_LLM_MODEL ?? 'local',
    },
    // ---- OpenRouter (cloud) — the fallback when local is offline ----
    openrouter: {
      /** API key (sk-or-v1-…). Absent ⇒ OpenRouter is "not configured" and never used. */
      apiKey: process.env.OPENROUTER_API_KEY?.trim() || undefined,
      /** OpenRouter API root (already includes /api/v1). No trailing slash. */
      baseUrl: (process.env.OPENROUTER_BASE_URL ?? 'https://openrouter.ai/api/v1').replace(/\/+$/, ''),
      /** Model slug, e.g. google/gemma-4-26b-a4b-it:free. */
      model: process.env.OPENROUTER_MODEL ?? 'google/gemma-4-26b-a4b-it:free',
      chatReasoning: boolEnv('OPENROUTER_CHAT_REASONING', false),
      preferCaptionModel: boolEnv('OPENROUTER_PREFER_CAPTION_MODEL', false),
      /** Sent as X-Title for OpenRouter's app-ranking leaderboard (optional). */
      appName: process.env.OPENROUTER_APP_NAME ?? 'tg-ai-userbot',
      /** Sent as HTTP-Referer for app ranking (optional). */
      appUrl: process.env.OPENROUTER_APP_URL?.trim() || undefined,
      // ---- Upstream provider routing (which backend serves the model) ----
      /**
       * Preferred upstream providers, tried first in this order. Unset ⇒ the recommended
       * low-latency default; set to a blank value to opt out (pure OpenRouter routing).
       */
      providerOrder:
        process.env.OPENROUTER_PROVIDER_ORDER === undefined
          ? DEFAULT_PROVIDER_ORDER
          : parseCsv(process.env.OPENROUTER_PROVIDER_ORDER),
      /** Optional ranking strategy for the rest: 'price' | 'throughput' | 'latency'. */
      providerSort: process.env.OPENROUTER_PROVIDER_SORT?.trim() || undefined,
      /** When true, fall back to other providers if the preferred ones are unavailable. */
      allowFallbacks: boolEnv('OPENROUTER_ALLOW_FALLBACKS', true),
      /**
       * Providers never to route to, even as a fallback. For hosts that misbehave on this model:
       * on 2026-10-14 AtlasCloud ignored `reasoning: {enabled: false}` for V4 Flash and spent
       * the budget on reasoning, returning empty replies.
       */
      providerIgnore: parseCsv(process.env.OPENROUTER_PROVIDER_IGNORE ?? ''),
    },
  },
  // ---- Streaming: deliver every reply as several chat bubbles instead of one block ----
  streaming: {
    /**
     * Inter-bubble pacing simulates someone typing the *next* bubble: the gap before it is
     * `base + length × perChar`, capped at `max`. Only the idle part is waited out — if the
     * previous send (or, in future, token generation) already took longer, the next bubble
     * goes immediately, so the real gap is MAX(elapsed, computed delay). `base` doubles as
     * the floor so even a one-word bubble pauses naturally rather than firing instantly.
     */
    delayBaseMs: numberEnv('STREAMING_DELAY_BASE_MS', 400),
    delayPerCharMs: numberEnv('STREAMING_DELAY_PER_CHAR_MS', 30),
    delayMaxMs: numberEnv('STREAMING_DELAY_MAX_MS', 3000),
  },
  // ---- Human pacing: delayed reads + a silent reading beat before typing (pacing.ts) ----
  pacing: {
    /** Idle gap (minutes) under which a message is read instantly — you're both in the chat. */
    thresholdMinutes: numberEnv('READ_DELAY_THRESHOLD', 3),
    /** Hard cap (seconds) on the read delay. */
    capSeconds: numberEnv('READ_DELAY_MAX', 15),
    /** Idle gap (minutes) at which the read delay reaches the cap (sqrt curve in between). */
    fullAtMinutes: numberEnv('READ_DELAY_FULL_AT', 130),
    /** Chance (0–1) a long-idle message is read in 2–3s anyway ("she had the phone in hand"). */
    instantChance: numberEnv('READ_DELAY_INSTANT_CHANCE', 0.15),
    /**
     * The silent read→typing pause: `base + textLength × perChar` ms, capped at `max` —
     * time spent reading the message before the typing indicator may appear.
     */
    pauseBaseMs: numberEnv('READ_PAUSE_BASE_MS', 400),
    pausePerCharMs: numberEnv('READ_PAUSE_PER_CHAR_MS', 25),
    pauseMaxMs: numberEnv('READ_PAUSE_MAX_MS', 2500),
  },
  // ---- Tavily web search (https://app.tavily.com) — powers the bot's web_search tool ----
  tavily: {
    /** API key (tvly-…). Absent ⇒ search is disabled and the tool is never offered. */
    apiKey: process.env.TAVILY_API_KEY?.trim() || undefined,
    /** Tavily API root. No trailing slash. */
    baseUrl: (process.env.TAVILY_BASE_URL ?? 'https://api.tavily.com').replace(/\/+$/, ''),
    /** 'basic' (1 credit) or 'advanced' (2 credits) — depth of crawl per query. */
    searchDepth: process.env.TAVILY_SEARCH_DEPTH ?? 'basic',
    /** How many result pages Tavily returns per query. */
    maxResults: numberEnv('TAVILY_MAX_RESULTS', 5),
    /** Snippets kept only as a fallback when Tavily returns no synthesized answer. */
    maxSources: numberEnv('TAVILY_MAX_SOURCES', 3),
    /** Max searches the model may run while answering one user message (anti-loop cap). */
    maxSearchesPerTurn: numberEnv('TAVILY_MAX_SEARCHES', 3),
    /** Per-request timeout (ms). */
    timeoutMs: numberEnv('TAVILY_TIMEOUT_MS', 15_000),
  },
  // ---- Proactive messaging — the bot initiating conversation on its own ----
  proactive: {
    /** Master switch. When false, the scheduler never starts (bot stays purely reactive). */
    enabled: boolEnv('PROACTIVE_ENABLED', false),
    /** Active window (local hours): the bot may only initiate while start ≤ hour < end. */
    windowStartHour: numberEnv('PROACTIVE_WINDOW_START', 7),
    windowEndHour: numberEnv('PROACTIVE_WINDOW_END', 23),
    /** The good-morning opener fires once at a random time within this hour range. */
    morningStartHour: numberEnv('PROACTIVE_MORNING_START', 7),
    morningEndHour: numberEnv('PROACTIVE_MORNING_END', 8),
    /**
     * Base daytime gap: the first reach-out comes a random number of minutes in this range
     * after the user goes quiet. Each *unanswered* reach-out then adds `escalationStepMinutes`
     * to the next gap (so they thin out the longer she's ignored).
     */
    silenceMinMinutes: numberEnv('PROACTIVE_SILENCE_MIN', 45),
    silenceMaxMinutes: numberEnv('PROACTIVE_SILENCE_MAX', 180),
    /**
     * Right-skew exponent for the base gap pick. The gap is `min + span * random()**skew`:
     * skew = 1 is flat/uniform; skew > 1 clusters gaps toward the short end with a long tail
     * toward the max (so she usually pings within a couple hours but sometimes leaves you alone
     * much longer — burstier and less learnable than a fixed band). Default 2.
     */
    silenceSkew: numberEnv('PROACTIVE_SILENCE_SKEW', 2),
    /** Minutes added to the gap per already-ignored reach-out (the escalation step). */
    escalationStepMinutes: numberEnv('PROACTIVE_ESCALATION_STEP', 60),
    /**
     * Cap on consecutive ignored reach-outs. Once hit, the bot goes fully silent — no more
     * openers, not even the next morning's greeting — until the user replies (which resets it).
     */
    maxIgnored: numberEnv('PROACTIVE_MAX_IGNORED', 8),
    /**
     * How many of her own recent openers are listed back to her in the reach-out cue, so she
     * doesn't repeat one (see prompts/index.ts:recentOpenersClause). **Do not raise past ~8**:
     * at 14 the cue became the longest thing on the turn and she began fabricating a
     * `[System note: …]` prefix of her own.
     */
    recentOpenersShown: numberEnv('PROACTIVE_RECENT_OPENERS', 8),
    /**
     * How often the scheduler evaluates each chat (ms). Default 1 min — fine enough granularity
     * for the reach-out gaps; the tick is cheap (a DB read, no LLM call).
     */
    tickMs: numberEnv('PROACTIVE_TICK_MS', 60_000),
  },
  // ---- Long-term memory: nightly per-day summaries appended to the system prompt ----
  summary: {
    /**
     * Master switch. Also requires `OPENROUTER_API_KEY` — summaries always run through
     * OpenRouter (full context, always reachable), independent of the active chat provider.
     */
    enabled: boolEnv('SUMMARY_ENABLED', false),
    /**
     * Model slug used only for summaries. Default: won the 2026-07-17 side-by-side against
     * gemini-2.5-flash-lite — keeps concrete specifics and the diary voice, writes real
     * follow-ups, and is cheaper per output token; rare truncation is caught by the shape
     * guard in {@link summarizeDay}.
     */
    model: process.env.SUMMARY_MODEL ?? 'deepseek/deepseek-v4-flash',
    /** App-owned summarizer system prompt (first-person diary voice). */
    promptPath: 'prompts/passes/summary.txt',
    /** A logical day is only summarized when it holds MORE than this many non-deleted messages. */
    minMessages: numberEnv('SUMMARY_MIN_MESSAGES', 10),
    /** How many of the newest daily summaries are injected into the system prompt. */
    maxKept: numberEnv('SUMMARY_MAX_KEPT', 7),
    /**
     * Logical-day boundary (local hour, 0-23): a "day" runs cutoff→cutoff, so a late-night
     * session that crosses midnight stays in one summary. Default 3am.
     */
    cutoffHour: numberEnv('SUMMARY_CUTOFF_HOUR', 3),
    /** How often the scheduler checks for a completed, un-summarized day (ms). Default 10 min. */
    tickMs: numberEnv('SUMMARY_TICK_MS', 600_000),
    /** Low — summaries should be faithful, not creative. */
    temperature: numberEnv('SUMMARY_TEMPERATURE', 0.3),
    /** Hard cap on a summary's length. */
    maxTokens: numberEnv('SUMMARY_MAX_TOKENS', 400),
    /** Per-request timeout (ms). */
    timeoutMs: numberEnv('SUMMARY_TIMEOUT_MS', 60_000),
  },
  // ---- Long-term memory: durable facts about the user (nightly diff pass) ----
  facts: {
    /**
     * Master switch. Like summaries, requires `OPENROUTER_API_KEY` — the diff pass always
     * runs through OpenRouter regardless of the active chat provider.
     */
    enabled: boolEnv('FACTS_ENABLED', false),
    /**
     * Model slug for the diff pass. Default: the most disciplined merger in testing
     * (2026-07-17) — flash-lite invented op ids and churned; gemini-2.5-flash decorated
     * facts with one-day ephemera. Run with reasoning off.
     */
    model: process.env.FACTS_MODEL ?? 'deepseek/deepseek-v4-flash',
    /** App-owned diff-pass system prompt (extract+merge rules and the JSON op format). */
    promptPath: 'prompts/passes/facts.txt',
    /**
     * A logical day is scanned when it holds MORE than this many non-deleted messages.
     * Deliberately lower than the summary threshold — a three-message day can still carry
     * "btw, I got the job", and a scan of a fact-free day just returns empty ops.
     */
    minMessages: numberEnv('FACTS_MIN_MESSAGES', 3),
    /** How often the scheduler checks for a completed, unscanned day (ms). Default 10 min. */
    tickMs: numberEnv('FACTS_TICK_MS', 600_000),
    /** Low — the diff pass should be faithful, not creative. */
    temperature: numberEnv('FACTS_TEMPERATURE', 0.3),
    /** Cap on the ops JSON. Generous: a dense first day produced ~600 tokens in testing. */
    maxTokens: numberEnv('FACTS_MAX_TOKENS', 2000),
    /** Per-request timeout (ms). Upstreams for this model ranged 1.5–40s in testing. */
    timeoutMs: numberEnv('FACTS_TIMEOUT_MS', 90_000),
  },
  // ---- Selfies: the send_selfie tool — RunPod serverless ComfyUI image generation ----
  selfie: {
    /**
     * RunPod credentials. Both must be set for the feature to exist at all — without them
     * the tool is never offered, the selfie block never renders, and /img reports it off.
     * Also requires `OPENROUTER_API_KEY`: the booru-fication pass always runs through
     * OpenRouter (like summaries/facts), independent of the active chat provider.
     */
    runpodApiKey: process.env.RUNPOD_API_KEY?.trim() || undefined,
    endpointId: process.env.RUNPOD_ENDPOINT_ID?.trim() || undefined,
    /**
     * Model slug for the booru-fication pass (prose → Danbooru tags). Deterministic-ish
     * work: runs at low temperature with reasoning off (Baidu's default-on reasoning
     * otherwise eats the whole token budget and returns empty content — tested 2026-07-18).
     */
    model: process.env.SELFIE_MODEL ?? 'deepseek/deepseek-v4-flash',
    /** Low — tag conversion is mechanical; 0.6 was measurably flaky on rule adherence. */
    temperature: numberEnv('SELFIE_TEMPERATURE', 0.3),
    /** Cap on the tag line. Identity block + 35 scene tags measured ~250 tokens. */
    maxTokens: numberEnv('SELFIE_MAX_TOKENS', 400),
    /** App-owned booru-fication system prompt ({{identity}}/{{outfit_*}} filled from appearance). */
    promptPath: 'prompts/passes/booru.txt',
    /** The selfie tool section appended to the system prompt when the tool is available. */
    toolPromptPath: 'prompts/tools/selfie.txt',
    /** Generator-side appearance: identity tags, named outfit blocks, quality tags, negative. */
    appearancePath: 'prompts/passes/booru-appearance.txt',
    /** Checkpoint/LoRA filenames as they exist on the RunPod network volume. */
    checkpoint: process.env.SELFIE_CHECKPOINT ?? 'waiIllustriousSDXL_v160.safetensors',
    lora: process.env.SELFIE_LORA ?? 'ramdomrot_v2_illustrious_locon-000009.safetensors',
    loraStrength: numberEnv('SELFIE_LORA_STRENGTH', 0.85),
    /** Base latent size — portrait, phone-selfie shaped. The upscale pass doubles it. */
    width: numberEnv('SELFIE_WIDTH', 720),
    height: numberEnv('SELFIE_HEIGHT', 1280),
    /**
     * Total wall-clock budget for one generation (submit → image). Generous on purpose:
     * a cold worker after idle measured 204s IN_QUEUE before 54s of execution.
     */
    timeoutMs: numberEnv('SELFIE_TIMEOUT_MS', 300_000),
    /** Job status poll interval (ms). */
    pollMs: numberEnv('SELFIE_POLL_MS', 4000),
    /**
     * Per-request timeout for the selfie feature's own LLM calls (the booru pass). Its own
     * knob — it used to borrow SUMMARY_TIMEOUT_MS, which silently coupled the two features.
     */
    llmTimeoutMs: numberEnv('SELFIE_LLM_TIMEOUT_MS', 60_000),
    /** Where generated PNGs are kept locally (traceability; photo_gens.filePath). */
    photosDir: process.env.SELFIE_PHOTOS_DIR ?? 'data/photos',
  },
  // ---- Diary: unprompted posts to the character's private channel ("the basement tapes") ----
  diary: {
    /**
     * Master switch. Also requires `DIARY_CHANNEL_ID` and `OPENROUTER_API_KEY` — diary
     * entries always run through OpenRouter (like summaries/facts), independent of the
     * active chat provider.
     */
    enabled: boolEnv('DIARY_ENABLED', false),
    model: process.env.DIARY_MODEL?.trim() || undefined,
    /**
     * Marked Telegram id of the private channel entries are posted to (e.g. -100123…).
     * Unset ⇒ the scheduler never starts; `/diary` lists candidate channels (channels
     * this account can post to) so the id can be copied into .env once.
     */
    channelId: optionalNumberEnv('DIARY_CHANNEL_ID'),
    /** Posting window (local hours): entries land only while start ≤ hour < end. */
    windowStartHour: numberEnv('DIARY_WINDOW_START', 7),
    windowEndHour: numberEnv('DIARY_WINDOW_END', 23),
    /** Minimum minutes between two entries on the same day. */
    minGapMinutes: numberEnv('DIARY_MIN_GAP_MINUTES', 120),
    /**
     * A due slot older than this (missed while the bot was down) is skipped, not posted —
     * otherwise a restart after long downtime would dump the whole backlog at once.
     */
    graceMinutes: numberEnv('DIARY_GRACE_MINUTES', 60),
    /** How often the scheduler evaluates the plan (ms). Cheap tick — a DB read, no LLM call. */
    tickMs: numberEnv('DIARY_TICK_MS', 60_000),
    /** Cap on one entry. Generous: the longest roll (2-3 paragraphs) measured ~500 tokens. */
    maxTokens: numberEnv('DIARY_MAX_TOKENS', 700),
    /**
     * Chance (0-1) an entry is *allowed* to be about the user: the recent-conversation
     * transcript is included and no focus restriction applies. The rest of the entries get
     * an explicit "leave him out entirely" cue AND no transcript — tested as the only
     * reliable way to keep the diary from becoming a retelling of the chat.
     */
    aboutChance: numberEnv('DIARY_ABOUT_CHANCE', 0.3),
    /** How many of the newest posted entries are fed back as the anti-repetition block. */
    recentEntries: numberEnv('DIARY_RECENT_ENTRIES', 8),
    /** The recent-conversation block's reach (hours back) and hard cap (messages). */
    transcriptHours: numberEnv('DIARY_TRANSCRIPT_HOURS', 48),
    transcriptMaxMessages: numberEnv('DIARY_TRANSCRIPT_MAX', 40),
    /** How many random spark words are offered per entry (from prompts/diary-words.txt). */
    sparkCount: numberEnv('DIARY_SPARKS', 8),
    /** App-owned diary instruction layer (what the channel is, how she writes there). */
    promptPath: 'prompts/passes/diary.txt',
    /** Curated spark-word list, one word/phrase per line. */
    wordsPath: 'prompts/passes/diary-words.txt',
  },
} as const;

if (!Number.isInteger(config.apiId)) {
  throw new Error('API_ID must be a valid integer');
}

/** Returns true if the given user ID is allowed to interact with the bot. */
export function isWhitelisted(userId: number): boolean {
  return config.whitelist.has(userId);
}
