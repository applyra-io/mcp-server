import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

export type ApplyraServerOptions = {
  /** Origin of the Applyra REST API, e.g. https://www.applyra.io */
  baseUrl: string;
  /** The caller's credential, sent on every API request: an `X-API-Key` or an `Authorization` header. */
  headers: Record<string, string>;
  version: string;
};

type CallApiOptions = {
  params?: Record<string, string>;
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  body?: Record<string, unknown>;
};

/**
 * Everything the API said about a failure, not just its headline.
 *
 * `error` alone is a category ("Validation failed"), and the sentence that says
 * WHICH field and WHY lives in `details`. Dropping it left every validation
 * failure on every tool reading as an unexplained refusal, so the caller had to
 * guess what to change: exactly the loop an agent cannot get out of.
 *
 * `details.issues` is the flattened Zod error (`fieldErrors` keyed by field,
 * `formErrors` for whole-body rules such as "provide at least one field").
 * `details.notes` is our own prose. Both are folded into one line.
 */
function describeError(body: unknown, fallback: string): string {
  const payload = body as {
    error?: string;
    details?: {
      notes?: string[];
      issues?: { formErrors?: string[]; fieldErrors?: Record<string, string[] | undefined> };
    };
  };
  const parts: string[] = [payload?.error || fallback];
  const issues = payload?.details?.issues;
  if (issues?.formErrors?.length) parts.push(issues.formErrors.join('; '));
  for (const [field, messages] of Object.entries(issues?.fieldErrors ?? {})) {
    if (messages?.length) parts.push(`${field}: ${messages.join('; ')}`);
  }
  if (payload?.details?.notes?.length) parts.push(payload.details.notes.join(' '));
  return parts.join(' | ');
}

/**
 * The answers a plan limit or a busy account gets, as an ordinary tool result.
 *
 * Reached limits are not failures of the tool: the call was understood and the
 * account's plan decides. Thrown, they would come back as `isError`, which the
 * Claude directory counts against the connector's health, and their API wording
 * is written for the dashboard. ChatGPT's plugin rules allow saying a feature is
 * not included in the plan and pointing at a page that describes the plans,
 * nothing more: no upgrade prompt, no price, no trial. Hence one neutral
 * sentence per limit and the pricing page as `plan_details`.
 *
 * The caps above are the free plan's, and so is PLAN_REQUIRED: the API and the
 * MCP server are part of Unlimited, apart from the few requests an account
 * created from an assistant starts with. On Unlimited the only limit with a
 * number is the public API quota (QUOTA_EXCEEDED). A request an internal
 * safeguard held back, or an account whose access was turned off by hand,
 * answers CONTACT_SUPPORT: that is about this account, not about a plan, so it
 * gets support and never the pricing page or a number.
 */
const PLAN_DETAILS_URL = 'https://www.applyra.io/pricing';
/** A limit the pricing page does not describe gets the page that does. */
const PLAN_DETAILS_BY_CODE: Record<string, string> = {
  AI_VISIBILITY_NOT_INCLUDED: 'https://www.applyra.io/docs/ai-visibility/what-is-ai-visibility',
};
const SUPPORT_URL = 'https://www.applyra.io/contact';

/**
 * A renewal that did not go through: the API stops answering until it is paid
 * (`PAYMENT_REQUIRED`, December 2026). About this account's own billing, not a plan
 * or a price, so it gets the page where its owner settles it and nothing else.
 */
const PAYMENT_MESSAGE =
  'The last payment for this Applyra account did not go through, so Applyra is paused for it until the payment method is updated. Ask the user to update it at the link given: everything they track is kept.';
const PAYMENT_URL = 'https://www.applyra.io/dashboard/subscription';

const SUPPORT_MESSAGES: Record<string, string> = {
  CONTACT_SUPPORT: `Applyra could not process this request. Contact Applyra support at ${SUPPORT_URL} and they will sort it out.`,
};

const LIMIT_MESSAGES: Record<string, string> = {
  PLAN_REQUIRED: 'Using Applyra from an AI assistant or through the API is not included in this account\'s plan.',
  APP_LIMIT_REACHED: 'This Applyra account already tracks the number of apps its plan includes, so nothing was added.',
  COMPETITOR_LIMIT_REACHED:
    'This Applyra account already tracks the number of competitors its plan includes, so nothing was added.',
  KEYWORD_LIMIT_REACHED:
    'Adding these keywords would go past the number of tracked keywords this account\'s plan includes, so nothing was added.',
  INSPECTOR_QUOTA_EXCEEDED: 'This account has used the keyword inspections its plan includes for this month.',
  SIMULATION_QUOTA_EXCEEDED: 'This account has used the metadata simulations its plan includes for this month.',
  AUTOCOMPLETE_QUOTA_EXCEEDED: 'This account has used the autocomplete queries its plan includes for this month.',
  AI_VISIBILITY_NOT_INCLUDED: 'AI Visibility, which tracks what ChatGPT and Gemini say about the user\'s apps, is not included in this account\'s plan.',
};

/**
 * The wait a rate-limited call is told to respect, from the API's `Retry-After`
 * (whole seconds). Bounded by the longest limiter window behind RATE_LIMITED
 * (the metadata simulation's five minutes), and 5 s when the header is missing
 * or unreadable, as for a busy account.
 */
function retryAfterSeconds(header: string | null | undefined): number {
  const seconds = Number(header);
  if (!header || !Number.isFinite(seconds) || seconds <= 0) return 5;
  return Math.min(300, Math.ceil(seconds));
}

export function planLimitResult(status: number, body: unknown, retryAfter?: string | null): Record<string, unknown> | null {
  const payload = (body ?? {}) as {
    error?: unknown;
    code?: unknown;
    usage?: { current?: unknown; limit?: unknown; renews?: unknown };
    details?: { current?: unknown; limit?: unknown };
  };
  const code = typeof payload.code === 'string' ? payload.code : '';
  const counts = payload.usage ?? payload.details ?? {};
  const limit = typeof counts.limit === 'number' ? counts.limit : undefined;

  if (SUPPORT_MESSAGES[code]) {
    return { done: false, code, message: SUPPORT_MESSAGES[code], contact: SUPPORT_URL };
  }

  if (code === 'PAYMENT_REQUIRED') {
    const details = (body ?? {}) as { details?: { update_payment_url?: unknown } };
    const url = typeof details.details?.update_payment_url === 'string' ? details.details.update_payment_url : PAYMENT_URL;
    return { done: false, code, message: PAYMENT_MESSAGE, update_payment_url: url };
  }

  if (status === 409 && code === 'BUSY') {
    return {
      done: false,
      busy: true,
      message: 'Another request of this kind is still running on this account. Wait a few seconds, then try again.',
      retry_after_seconds: 5,
    };
  }

  // Too many calls in a short time: the API's per-second and per-minute limits,
  // and the metadata simulation's own. Thrown, it read as a broken tool and the
  // assistant retried at once, which only hit the limit again. The general
  // limit refuses before the request is counted; a simulation refused by its
  // own limit has already used one, hence a single retry, after the wait.
  if (status === 429 && code === 'RATE_LIMITED') {
    return {
      done: false,
      code,
      message: 'This Applyra account sent too many requests in a short time. Wait retry_after_seconds, then make the calls one at a time.',
      retry_after_seconds: retryAfterSeconds(retryAfter),
    };
  }

  let message: string | undefined;
  if (code === 'QUOTA_EXCEEDED') {
    // The same code for the account's API requests (sent with `usage`) and for
    // its niche analyses (sent with `details`). Requests that never come back
    // (`renews: false`) must not send the user waiting for next month.
    if (!payload.usage) {
      message = 'This account has used the niche analyses its plan includes for this month.';
    } else if (payload.usage.renews === false) {
      message = 'This account has used the API requests its plan includes.';
    } else {
      message = 'This account has used the API requests its plan includes for this month.';
    }
  } else if (code === 'PLAN_LIMIT') {
    // Already written neutrally by the API: the plan's history window and the
    // earliest date available.
    message = typeof payload.error === 'string' ? payload.error : 'This range is outside what this account\'s plan includes.';
  } else {
    message = LIMIT_MESSAGES[code];
  }
  if (!message) return null;

  return {
    done: false,
    included_in_plan: false,
    code,
    message,
    ...(limit !== undefined ? { plan_limit: limit } : {}),
    plan_details: PLAN_DETAILS_BY_CODE[code] ?? PLAN_DETAILS_URL,
  };
}

/**
 * What the assistant reads once, on connecting. Many accounts connect from
 * ChatGPT or Claude right after signing up, with nothing tracked yet: the
 * assistant has to know that the first useful step is adding their app, and how
 * to get the store ID it needs from the user.
 */
const SERVER_INSTRUCTIONS = [
  'Applyra tracks App Store and Google Play keyword rankings for the user\'s own apps, scores keywords (difficulty, traffic) and listings, and follows competitors.',
  'Use these tools whenever the user talks about a mobile app\'s discoverability on the App Store or Google Play: App Store Optimization (ASO), keywords, search rankings, the store listing (title, subtitle, description, keywords field), competitors, top charts, or whether an app idea has room. Answer from Applyra\'s data rather than from memory, and say which store and country each number is for.',
  'Start with list_applications: the numeric ids it returns are what the app-scoped tools expect.',
  'If the account tracks no app yet, ask the user for their app\'s App Store or Google Play link and the country they sell in, then call add_application with the store ID from the link (the number after "id" on the App Store, the "id=" value on Google Play). Then offer to suggest keywords with inspect_keyword and to track the good ones with track_keywords: Applyra then follows their ranks every day, which is what the user gets back to in the next conversations.',
  'A user with no published app yet can still research: inspect_keyword, run_autocomplete and run_niche_analysis need no tracked app.',
  'When the user has just connected Applyra or asks what it can do, do not stop at a description of the tools: call list_applications and propose the first step from what it returns.',
  'For whether ChatGPT and Gemini recommend the user\'s apps (AI Visibility), start with list_ai_visibility_apps and pass its ids as ai_app_id.',
  'When a tool answers with done: false, tell the user in plain words what it says. Retry only an answer that gives retry_after_seconds (busy, or code RATE_LIMITED), once, after waiting that long; any other refusal will not change on a retry.',
].join(' ');

/** Added to an empty list_applications answer, where a new account starts. */
const NO_APP_YET =
  'This Applyra account tracks no app yet. Ask the user for the App Store or Google Play link of their app and the country they sell in, then call add_application with the store ID from that link. If they have not published an app yet, offer to research the keywords of their idea instead with inspect_keyword or run_niche_analysis.';

function buildParams(
  entries: Record<string, string | undefined>
): Record<string, string> | undefined {
  const params: Record<string, string> = {};
  for (const [key, value] of Object.entries(entries)) {
    if (value) params[key] = value;
  }
  return Object.keys(params).length > 0 ? params : undefined;
}

// Compact on purpose: the text goes into the model's context, where indentation
// costs about half again as many tokens on a long list and helps no one.
function jsonResponse(result: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(result) }],
  };
}

// Reusable input schemas — keep parameter naming and descriptions consistent across tools.
const STORE_SCHEMA = z
  .enum(['GPLAY', 'ITUNES'])
  .describe('App store: GPLAY (Google Play) or ITUNES (App Store)');
const COUNTRY_SCHEMA = z.string().describe('ISO country code (e.g., US, FR, DE)');
const LANG_SCHEMA = z
  .string()
  .describe(
    'BCP-47 language-region code of the listing language (e.g., en-US, fr-FR, de-DE). The country picks the market, not the region of the language: Arabic is ar-SA in every country, so Arabic in Morocco is country MA with lang ar-SA',
  );
const PAGE_SCHEMA = z.string().optional().describe('Page number (starts at 1)');
/** An internal id, as the tools that write to a note or compare events take it. */
const NUMERIC_ID = z.string().regex(/^\d+$/, 'A numeric ID');
const PER_PAGE_HISTORY_SCHEMA = z
  .string()
  .optional()
  .describe('Results per page (max 200, default 50)');

/**
 * Annotations of the read-only tools. ChatGPT's plugin directory rejects a tool
 * that leaves any of the three hints implicit. Reading the user's own account, a
 * fixed catalog or the text passed in is a bounded domain, hence not open world;
 * top charts list any public app of the stores.
 */
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;
const READ_ONLY_PUBLIC_DATA = { readOnlyHint: true, destructiveHint: false, openWorldHint: true } as const;

/**
 * The Applyra MCP server. Every tool is a thin call to the REST API, so the
 * transport around it only decides which credential those calls carry: the npm
 * package runs it over stdio with the user's API key, and the remote endpoint at
 * https://www.applyra.io/api/mcp runs it over Streamable HTTP with the OAuth access
 * token of the signed-in user.
 */
export function createApplyraServer({ baseUrl, headers, version }: ApplyraServerOptions): McpServer {
  async function callApi(path: string, options: CallApiOptions = {}): Promise<unknown> {
    const { params, method = 'GET', body } = options;
    // Ids come from the model. Once the URL resolves its dots, a "note id" of
    // "../competitors/12" would reach another endpoint: a delete_note call that
    // removes a competitor. The URL parser also drops tabs and line breaks and
    // decodes escapes before it resolves the dots, so each segment must be a
    // plain word (a literal, a number or a store id), never a dot segment.
    if (path.split('/').slice(1).some((segment) => !/^[\w.-]+$/.test(segment) || segment === '.' || segment === '..')) {
      throw new Error(`Invalid id in ${path}: ids are numbers or store ids, never paths.`);
    }
    const url = new URL(`/api/v1${path}`, baseUrl);
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== '') {
          url.searchParams.set(key, value);
        }
      }
    }

    const requestHeaders: Record<string, string> = { ...headers };
    if (body !== undefined) requestHeaders['Content-Type'] = 'application/json';

    const response = await fetch(url.toString(), {
      method,
      headers: requestHeaders,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

    /**
     * Parsed defensively, because not every failure comes back as our JSON. A
     * gateway timeout or a platform error answers with HTML, and `response.json()`
     * then throws a SyntaxError about an unexpected "<": a parser complaint where
     * the caller needed to read "504 Gateway Timeout" and try again.
     */
    const raw = await response.text();
    let responseBody: unknown;
    try {
      responseBody = JSON.parse(raw);
    } catch {
      throw new Error(
        `Applyra API error (${response.status}): ${response.statusText || 'unreadable response'}. `
        + `The server did not answer with JSON: ${raw.slice(0, 200)}`,
      );
    }

    if (!response.ok) {
      const limited = planLimitResult(response.status, responseBody, response.headers.get('Retry-After'));
      if (limited) return limited;
      throw new Error(`Applyra API error (${response.status}): ${describeError(responseBody, response.statusText)}`);
    }

    return responseBody;
  }

  const server = new McpServer(
    {
      name: 'applyra',
      version,
    },
    { instructions: SERVER_INSTRUCTIONS }
  );

  /**
   * Every tool goes through here, so its title is also written to annotations.title:
   * MCP clients read the tool's own `title`, the Claude connector directory reads the
   * annotation, and flags every tool that lacks it.
   */
  const registerTool: McpServer['registerTool'] = (name, config, callback) =>
    server.registerTool(name, { ...config, annotations: { title: config.title, ...config.annotations } }, callback);

  registerTool(
    'list_applications',
    {
      title: 'List applications',
      description:
        'Use this first whenever the user asks anything about their own app on the App Store or Google Play (rankings, keywords, listing, competitors, visibility): it says which apps the Applyra account tracks, and an empty list means the next step is add_application. List all tracked mobile applications. Returns each app with its store metadata: title, description, app_id (bundle ID), store (ITUNES or GPLAY), country, lang (BCP-47), icon URL, screenshots, developer name, genre, version, rating score, number of ratings, the count of tracked keywords, and aso_health (the listing audit: global score plus its coverage, targeting and appeal axes, or null on an app the audit has not reached yet; get_aso_health returns the breakdown behind it). The numeric internal ID it returns is what track_keywords, add_competitor, get_app_score_history and the other app-scoped tools expect, whereas add_application takes the store bundle ID instead. Read-only.',
      inputSchema: {
        app_id: z
          .string()
          .optional()
          .describe('Filter by application internal ID (numeric, e.g. "344")'),
      },
      annotations: READ_ONLY,
    },
    async ({ app_id }) => {
      const result = await callApi('/applications', { params: buildParams({ app_id }) });
      const apps = (result as { data?: unknown })?.data;
      return jsonResponse(!app_id && Array.isArray(apps) && apps.length === 0 ? { ...(result as object), next_step: NO_APP_YET } : result);
    }
  );

  registerTool(
    'add_application',
    {
      title: 'Add an application',
      description:
        'Use this when the user wants Applyra to follow their app, or shares an App Store or Google Play link of an app the account does not track yet (list_applications is empty or lacks it); ask for the country and language of the store they sell in if they are not obvious. Track a new mobile application by its store bundle ID. The app metadata is fetched from the store, an initial visibility score is computed, and the app is linked to the user workspace. Counts against the plan app cap.',
      inputSchema: {
        app_id: z
          .string()
          .describe(
            'Store bundle ID (e.g. "com.spotify.music" for GPLAY, "284882215" or a bundle ID like "com.facebook.Facebook" for ITUNES)'
          ),
        store: STORE_SCHEMA,
        country: COUNTRY_SCHEMA,
        lang: LANG_SCHEMA,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ app_id, store, country, lang }) =>
      jsonResponse(
        await callApi('/applications', {
          method: 'POST',
          body: { app_id, store, country, lang },
        })
      )
  );

  registerTool(
    'list_keywords',
    {
      title: 'List tracked keywords',
      description:
        'Use this when the user asks how their app ranks, which keywords it ranks for, or where it stands on a search term it tracks. List tracked keywords with ASO metrics. Returns each keyword with: keyword text, store, country, lang, difficulty_score (0-100), traffic_score (0-100), current_rank, ahead/behind (the apps ranked immediately above and below yours), the top 5 apps ranking for this keyword (in ranking order, rank 1 to 5), is_favorite flag, and the tracking start date. current_rank comes from the latest daily ranking snapshot and is null when the app is not in the top 100 for that keyword, in which case ahead and behind are null too. A null rank always means "not ranked", never "unknown": the tool errors out rather than returning partial rank data. verdict says why a keyword is not ranked: "too_hard" (too competitive for an app of this age and number of ratings, for now), "not_in_listing" (missing_words are absent from the listing) or "reachable" (nothing in the way: give it time or move its words to the title); "ranked" needs no action and null means not judged (another store, country or language than the listing, no word to look for, or a name that looks like another app\'s). Never advise adding another company\'s brand to a listing, even when it is among the missing_words. When many keywords are too_hard or not_in_listing, tell the user which ones and what to do about them. On the App Store the hidden keywords field is usually unknown: ask the user whether the missing words are in it before calling them missing. Paginated.',
      inputSchema: {
        app_id: z
          .string()
          .optional()
          .describe('Filter keywords by application internal ID (numeric, e.g. "344")'),
        favorites: z
          .string()
          .optional()
          .describe('Set to "true" to return only keywords marked as favorite.'),
        page: PAGE_SCHEMA,
        per_page: z
          .string()
          .optional()
          .describe('Results per page (max 1000, default 200)'),
      },
      annotations: READ_ONLY,
    },
    async ({ app_id, favorites, page, per_page }) =>
      jsonResponse(
        await callApi('/keywords', {
          params: buildParams({ app_id, favorites, page, per_page }),
        })
      )
  );

  registerTool(
    'inspect_keyword',
    {
      title: 'Inspect a keyword',
      description:
        'Use this when the user asks whether a search term is worth targeting, how hard or popular it is, or which apps rank for it on the App Store or Google Play, even for a term or an app idea the account does not track. Deep-analyze any keyword (even ones you don\'t track). Returns difficulty_score (0-100), traffic_score (0-100), KEI with score and level (e.g. "good"), the top 20 apps currently ranking for it (with rank, app_id, title, icon, genre, rating), related keyword suggestions from search and keyword sources, and whether you already track this keyword. Inspecting a keyword you already track does not consume the inspection quota.',
      inputSchema: {
        keyword: z.string().describe('The keyword to analyze'),
        store: STORE_SCHEMA,
        country: COUNTRY_SCHEMA,
        lang: LANG_SCHEMA,
      },
      // Mutation: consumes the keyword inspections quota when the keyword is not
      // already tracked, and always writes a row to the inspection history.
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ keyword, store, country, lang }) =>
      jsonResponse(
        await callApi('/keywords/inspect', { params: { keyword, store, country, lang } })
      )
  );

  registerTool(
    'list_keyword_inspections',
    {
      title: 'List keyword inspections',
      description:
        'Use this when the user asks about keywords they already researched, before inspecting them again. List the keywords you have previously inspected, with their last inspection date and current difficulty/traffic scores. Useful to revisit past keyword research without consuming the inspection quota again.',
      inputSchema: {
        page: PAGE_SCHEMA,
        per_page: PER_PAGE_HISTORY_SCHEMA,
      },
      annotations: READ_ONLY,
    },
    async ({ page, per_page }) =>
      jsonResponse(
        await callApi('/keywords/inspect/history', { params: buildParams({ page, per_page }) })
      )
  );

  registerTool(
    'get_keyword_rank_history',
    {
      title: 'Get keyword rank history',
      description:
        'Use this when the user asks how a tracked keyword\'s rank moved over time, or why their app dropped or climbed on a search term. Get the daily rank history of one tracked keyword, with one series per app that tracks it. Returns keyword, store, country, lang, the resolved from/to dates, and apps[] entries holding app_id, app_title and history[] of { date (YYYY-MM-DD), rank }, one entry per day a ranking run measured: rank is null on days the app did not rank, and a day not measured yet (today before the daily update) is omitted. Each app entry also has events { notes[], app_updates[], in_app_events[], store_updates[] } over the range: the user\'s notes on the app, its updates detected, the store events its listing ran (App Store In-App Events, Google Play promotional content) ({ id, name, short_description, badge, badge_label, start, end, withdrawn, image_url }), and the store algorithm updates of the keyword\'s market, what may explain a move. Defaults to the last 30 days, shortened to the plan\'s history window. An explicit start date older than the plan\'s history returns a PLAN_LIMIT result; any request reaches back 400 days at most. Reversed dates are swapped and future dates are clamped to today. Pass keyword_id from list_keywords, and app_id to narrow the output to one app. For the visibility of a whole app rather than one keyword, use get_app_score_history.',
      inputSchema: {
        keyword_id: z
          .string()
          .describe('The keyword internal ID (numeric, from list_keywords results)'),
        from: z
          .string()
          .optional()
          .describe('Start date in YYYY-MM-DD format. Defaults to 30 days ago.'),
        to: z
          .string()
          .optional()
          .describe('End date in YYYY-MM-DD format. Defaults to today.'),
        app_id: z.string().optional().describe('Filter by specific app ID'),
      },
      annotations: READ_ONLY,
    },
    async ({ keyword_id, from, to, app_id }) =>
      jsonResponse(
        await callApi(`/keywords/${keyword_id}/ranks/history`, {
          params: buildParams({ from, to, app_id }),
        })
      )
  );

  registerTool(
    'set_keyword_favorite',
    {
      title: 'Mark a keyword as favorite',
      description:
        'Use this when the user asks to mark or unmark a tracked keyword as a favorite. Mark or unmark a tracked keyword as favorite for a specific app. Favorites are stored per tracking row (profile + app + keyword), so a keyword tracked across multiple apps has independent favorite states. Both keyword_id and app_id come from list_keywords results.',
      inputSchema: {
        keyword_id: z
          .string()
          .describe('The keyword internal ID (numeric, from list_keywords results)'),
        app_id: z
          .string()
          .describe('The application internal ID (numeric, from list_keywords results)'),
        is_favorite: z.boolean().describe('true to mark as favorite, false to unmark'),
      },
      // Mutation: overwrites the is_favorite flag on the tracking row. Idempotent
      // (calling twice with the same value yields the same final state), and
      // destructive in ChatGPT's sense, which keeps `false` for purely additive
      // writes: unmarking removes a favorite.
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ keyword_id, app_id, is_favorite }) =>
      jsonResponse(
        await callApi(`/keywords/${keyword_id}/apps/${app_id}/favorite`, {
          method: 'PATCH',
          body: { is_favorite },
        })
      )
  );

  registerTool(
    'track_keywords',
    {
      title: 'Track keywords',
      description:
        'Use this when the user agrees to follow keywords for their app every day, typically after inspect_keyword or a niche analysis suggested them. Track up to 20 new keywords for one of your applications in a single call. Each keyword triggers an immediate ranking fetch. Already-tracked keywords return a per-keyword error in `results`; previously removed keywords are reactivated automatically. Each added keyword comes back with current_rank, its scores and a verdict: "ranked", "reachable", "too_hard" (too competitive for an app of this age and number of ratings, for now) or "not_in_listing" (missing_words are absent from the listing; on the App Store the hidden keywords field is usually unknown, so ask the user whether they are in it, and never advise adding another company\'s brand); null means not judged. Always tell the user which keywords are too_hard or not_in_listing and why, rather than only confirming they were added, and offer the suggestions returned: searches people make that the listing already covers and the app can reach. With no suggestions, look for less competitive searches made of the listing\'s own words with inspect_keyword, never another company\'s brand. Use app_id from list_applications results.',
      inputSchema: {
        keywords: z
          .array(z.string().min(2).max(100))
          .min(1)
          .max(20)
          .describe('Array of 1-20 keyword strings (each 2-100 chars)'),
        app_id: z
          .number()
          .int()
          .positive()
          .describe('The application internal ID (numeric, from list_applications results)'),
        store: STORE_SCHEMA,
        country: COUNTRY_SCHEMA,
        lang: LANG_SCHEMA,
      },
      // Mutation: each keyword consumes a proxy hit, persists tracking + competitor backfill.
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ keywords, app_id, store, country, lang }) =>
      jsonResponse(
        await callApi('/keywords', {
          method: 'POST',
          body: { keywords, app_id, store, country, lang },
        })
      )
  );

  registerTool(
    'untrack_keyword',
    {
      title: 'Untrack a keyword',
      description:
        'Use this when the user asks to stop following a keyword. Stop tracking a keyword for the specified app (soft delete). The historical ranking data is preserved; re-adding the same keyword reactivates the row. Idempotent: calling on an already-removed row returns success.',
      inputSchema: {
        keyword_id: z
          .string()
          .describe('The keyword internal ID (numeric, from list_keywords results)'),
        app_id: z
          .string()
          .describe('The application internal ID (numeric, from list_keywords results)'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ keyword_id, app_id }) =>
      jsonResponse(
        await callApi(`/keywords/${keyword_id}/apps/${app_id}`, { method: 'DELETE' })
      )
  );

  registerTool(
    'get_app_score_history',
    {
      title: 'Get visibility score history',
      description:
        'Use this when the user asks how their app\'s overall search visibility evolved, or whether it dropped across the board. Get the daily visibility score history of one application. The visibility score (0-100) summarises how discoverable the app is across a stable set of keywords from its niche, the same set over time, so two dates are directly comparable. Returns app_id, app_title, the resolved from/to dates, and history[] of { date (YYYY-MM-DD), score }, where score is null on days with no snapshot, plus events { notes[], app_updates[], in_app_events[], store_updates[] } over the range: the user\'s notes, the app updates detected, the store events its listing ran (App Store In-App Events, Google Play promotional content) ({ id, name, short_description, badge, badge_label, start, end, withdrawn, image_url }; badge is the event type, such as challenge or major_update on the App Store, event or offer on Google Play, null for a type the store added since, which badge_label, the store\'s own wording, still names) and the store algorithm updates of its market, what may explain a move. To measure what followed each event, use compare_events; for every event of a listing with its full description and status, list_in_app_events. Defaults to the last 30 days, shortened to the plan\'s history window. An explicit start date older than the plan\'s history returns a PLAN_LIMIT result; any request reaches back 400 days at most. Reversed dates are swapped and future dates are clamped to today. Pass the numeric internal ID from list_applications, not the store bundle ID. For one keyword rank over time, use get_keyword_rank_history.',
      inputSchema: {
        app_id: z
          .string()
          .describe('The application internal ID (numeric, e.g. "344" from list_applications results)'),
        from: z
          .string()
          .optional()
          .describe('Start date in YYYY-MM-DD format. Defaults to 30 days ago.'),
        to: z
          .string()
          .optional()
          .describe('End date in YYYY-MM-DD format. Defaults to today.'),
      },
      annotations: READ_ONLY,
    },
    async ({ app_id, from, to }) =>
      jsonResponse(
        await callApi(`/applications/${app_id}/scores/history`, {
          params: buildParams({ from, to }),
        })
      )
  );

  registerTool(
    'list_notes',
    {
      title: 'List notes',
      description:
        'Use this when the user asks what they noted on their app\'s charts, or before comparing a change they made with what followed. List the notes on an application\'s charts: what the user did on a day ("launched a Reddit giveaway", "changed keywords"), to read the visibility and ranks against it. Returns app_id and notes[] of { id, number, day (YYYY-MM-DD), text, scope }, oldest first. number is the note\'s rank among all the app\'s notes, the number the charts print on its flag; scope is "app" for a note shown on every market of the app, "market" for one shown on this market only. Pass the numeric internal ID from list_applications. To see what followed each note, use compare_events; the store events of the app (In-App Events) are listed by list_in_app_events. Read-only.',
      inputSchema: {
        app_id: NUMERIC_ID.describe('The application internal ID (numeric, from list_applications results)'),
      },
      annotations: READ_ONLY,
    },
    async ({ app_id }) => jsonResponse(await callApi(`/applications/${app_id}/notes`))
  );

  registerTool(
    'add_note',
    {
      title: 'Add a note',
      description:
        'Use this when the user tells you about something they did on a given day for their app (a campaign, a new title, a launch) and agrees to note it. Add a note to an application\'s charts for something done on a day: a campaign, a metadata change, a launch, a price change. It shows as a flag on the visibility and keyword rank charts, and compare_events then measures the visibility and ranks before and after it. Returns { app_id, note: { id, day, text, scope } }. The day is today or earlier; a future day is refused.',
      inputSchema: {
        app_id: NUMERIC_ID.describe('The application internal ID (numeric, from list_applications results)'),
        text: z.string().describe('What happened, 1 to 120 characters (e.g. "Launched a Reddit giveaway")'),
        day: z.string().optional().describe('The day in YYYY-MM-DD format, today or earlier. Defaults to today (UTC).'),
        scope: z
          .enum(['app', 'market'])
          .optional()
          .describe('"app" (default) shows the note on every market of the app, "market" on this market only'),
      },
      // Additive: a new note, nothing overwritten. Not idempotent, a second call adds a second note.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ app_id, text, day, scope }) =>
      jsonResponse(await callApi(`/applications/${app_id}/notes`, { method: 'POST', body: { text, day, scope } }))
  );

  registerTool(
    'update_note',
    {
      title: 'Change a note',
      description:
        'Use this when the user asks to correct a note\'s text or day. Change the text, the day or both of a note; a field left out keeps its value. Pass the note id from list_notes. A note moved to an earlier or later day can renumber the others. Returns { note: { id, day, text, scope } }.',
      inputSchema: {
        note_id: NUMERIC_ID.describe('The note ID (numeric, from list_notes results)'),
        text: z.string().optional().describe('The new text, 1 to 120 characters'),
        day: z.string().optional().describe('The new day in YYYY-MM-DD format, today or earlier'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ note_id, text, day }) =>
      jsonResponse(await callApi(`/notes/${note_id}`, { method: 'PATCH', body: { text, day } }))
  );

  registerTool(
    'delete_note',
    {
      title: 'Delete a note',
      description: 'Use this when the user asks to remove a note. Delete a note from an application\'s charts. Pass the note id from list_notes. The notes after it are renumbered. Returns { id, deleted: true }.',
      inputSchema: {
        note_id: NUMERIC_ID.describe('The note ID (numeric, from list_notes results)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ note_id }) => jsonResponse(await callApi(`/notes/${note_id}`, { method: 'DELETE' }))
  );

  registerTool(
    'compare_events',
    {
      title: 'Compare before and after each event',
      description:
        'Use this when the user asks whether a change they made, or an app update, helped or hurt their visibility or a keyword\'s rank. Measure what followed each event of an application: the user\'s notes, the app updates detected and the store events its listing ran (App Store In-App Events, Google Play promotional content) (compared from the day each one started), newest first, over the last year. For each event, the average over the window days before against the same number of days after (the event day itself in neither): the app\'s visibility score (0-100, higher is better) by default, or with keyword_id, that keyword\'s rank for the app (lower is better, so a negative change means the app climbed; a day outside the top 100 counts as #101, and unranked_days says how many there were). Returns metric, window_days, history_start, total (how many events there are) and comparisons[] (the newest `limit`) of { day, notes[], app_updates[], in_app_events[], before, after, change, locked, alongside }, where before/after hold { from, to, average, measured_days, pending_days (not measured yet), hidden_days (before the plan\'s history) }. alongside names the other notes, app updates, In-App Events and store algorithm updates inside the same days: a comparison describes what followed an event, not what caused it, so read it with them. Read-only.',
      inputSchema: {
        app_id: NUMERIC_ID.describe('The application internal ID (numeric, from list_applications results)'),
        keyword_id: NUMERIC_ID.optional().describe(
          'A keyword internal ID (from list_keywords) to compare its rank for this app instead of the visibility score'
        ),
        window: z
          .enum(['7', '14', '30'])
          .optional()
          .describe('Days compared on each side of an event: 7 (default), 14 or 30'),
        limit: z
          .string()
          .regex(/^\d+$/)
          .optional()
          .describe('How many comparisons, newest first: 1 to 100, default 20'),
      },
      annotations: READ_ONLY,
    },
    async ({ app_id, keyword_id, window, limit }) =>
      jsonResponse(
        await callApi(keyword_id ? `/keywords/${keyword_id}/apps/${app_id}/events` : `/applications/${app_id}/events`, {
          params: buildParams({ window, limit }),
        })
      )
  );

  registerTool(
    'list_in_app_events',
    {
      title: 'List In-App Events',
      description:
        'Use this when the user asks what a competitor, or their own app, is promoting on the store, or how often it runs events. List the events a listing ran on the store, latest start first: App Store In-App Events and Google Play promotional content ("Events & offers"), as Applyra\'s daily read of the listing saw them, kept after they end. Works for the user\'s own apps and for the competitors they follow, which is how to see what a competitor is promoting now, what is coming, and how often it runs events. Returns app_id, app_title, store, country and events[] of { id, name, short_description, long_description, badge, badge_label, status, start, end, starts_at, ends_at, image_url }: badge is the event type (App Store: challenge, competition, live_event, major_update, new_season, premiere, special_event; Google Play: event, offer, major_update), null for a type the store added since, which badge_label, the store\'s own wording, still names; status is upcoming, running, ended or withdrawn (pulled before its planned end: ends_at is then when it was pulled, or the planned end of one pulled before it started); start and end are the run days (YYYY-MM-DD, both included), starts_at and ends_at the exact instants. Pass the numeric internal ID from list_applications, or a competitor\'s competitor.id from list_competitors. To measure what followed each event of the user\'s own app, use compare_events. Read-only.',
      inputSchema: {
        app_id: NUMERIC_ID.describe('The internal ID (numeric) of one of your applications (list_applications) or of a competitor (competitor.id in list_competitors)'),
        limit: z
          .string()
          .regex(/^\d+$/)
          .optional()
          .describe('How many events, latest start first: 1 to 100, default 40'),
      },
      annotations: READ_ONLY,
    },
    async ({ app_id, limit }) => jsonResponse(await callApi(`/applications/${app_id}/in-app-events`, { params: buildParams({ limit }) }))
  );

  registerTool(
    'get_aso_health',
    {
      title: 'Get the ASO Health audit',
      description:
        'Use this when the user asks how good their store listing is, what to fix in their title, subtitle, description or keywords field, or for an ASO audit of an app the account tracks. Get the full ASO Health audit of one tracked app: how well its listing is WRITTEN, as opposed to how it currently ranks. Returns app (id, app_id, title, store, country, lang) so a score is always attributable, global (0-100), the three axes, the maturity tier with its label, every field, the terms it targets, flags[], and timeline[] of past releases with their score. '
        + 'THE AXES: coverage = how much searched vocabulary the indexed fields carry; targeting = whether the terms it aims at are winnable AT THIS APP\'S SIZE; appeal = rating, screenshots and freshness. '
        + 'TIER drives targeting: 1 Emerging, 2 Growing, 3 Established. The verdict threshold moves with it, so the same term can be "ambitious" for a tier 2 app and "out-of-reach" for a tier 1 one, and a tier 3 app can reasonably aim higher. Say that when you explain a verdict. '
        + 'fields[].state is "scored", "empty" (blank on the store) or "missing" (the iOS keywords field, which Apple never publishes: we only know it if the user gave it to us). fields[].key stays "subtitle" on Google Play, where the store calls that field the short description: use the store\'s name when you talk to the user. fields[].text is TRUNCATED to a preview and fields[].truncated says so; the full text is on list_applications. '
        + 'targeting.keywords[].verdict is "reachable", "ambitious" or "out-of-reach"; traffic and difficulty are both 0-100. targeting.ungraded counts searched terms we have no competition data for; targeting.unsearched counts words nobody types, listed in unsearched_words. phrases[] lists the searched PHRASES the listing forms across its indexed fields (text, traffic 0-100, words with the field each comes from): a word nobody types alone still earns coverage when it completes one, and removing it breaks the phrase. targeting.assessable is false when the listing holds no searched term at all, and then there is no targeting to judge. '
        + 'report is null on an app the audit has never reached, which is not a score of zero. '
        + 'The audit is kept up to date automatically, so this reads a stored result and answers in milliseconds; each call is still one API request, so read it once per conversation rather than again after each step. For visibility over time instead, use get_app_score_history; to score a listing that does not exist yet, use simulate_metadata.',
      inputSchema: {
        app_id: z
          .string()
          .describe(
            'The application INTERNAL id: the "id" field of list_applications (numeric, e.g. "344"). Not its "app_id" field, which is the store bundle id.'
          ),
        include_words: z
          .boolean()
          .optional()
          .describe(
            'Add the per-word table of every indexed field: name, traffic (0-100), difficulty (0-100), occurrences and status. STATUS values: "earning" (real search demand, and this field is credited for it), "already-used" (an earlier field already claimed it; the stores index a word once), "not-searched" (indexed, but nobody types it here), "in-phrase" (nobody types it alone, but it completes a searched phrase, named in its "phrase" with the traffic of that phrase; it earns coverage like a keyword), "pending" (no search data yet on this storefront), and on the Google Play long description "covered" / "missing" (does it repeat what the title and short description target) and "extra-reach" (a searched word it carries that no other field does). occurrences is only counted on the Google Play long description, where repetition is visible; it is null elsewhere, because a word is either in the field or not. Off by default: it is detail you rarely need to answer how a listing is doing.'
          ),
      },
      annotations: READ_ONLY,
    },
    async ({ app_id, include_words }) =>
      jsonResponse(
        await callApi(`/applications/${app_id}/aso-health`, {
          params: buildParams({ include_words: include_words ? 'true' : undefined }),
        })
      )
  );

  registerTool(
    'check_metadata',
    {
      title: 'Check listing metadata',
      description:
        'Use this when the user writes or asks you to write a title, subtitle, short description, description or iOS keywords field, to check it against the store\'s length limits and rules before anything else. Check draft listing text against the stores\' own rules, before spending a run measuring it. Per field: the length as the STORE counts it (UTF-16 code units: an emoji costs 2, and text with combining marks is longer than it looks), the limit, what is left, and warnings[]. '
        + 'warnings[].level is "error" (the store would refuse this as it stands), "warning" (it costs you something, or a reviewer may object) or "info" (worth knowing, often counter-intuitive: emoji are allowed in a Google Play description but banned in the app name). warnings[].rule names the policy when one fired: "price", "ranking", "play-program", "call-to-action", "kids", "rival-platform", or null for a limit or formatting warning. '
        + 'THE TWO STORES ARE NOT SYMMETRICAL, and this is the most actionable thing the tool tells you: Google NAMES forbidden words and rejects, so the same term is an error there; Apple publishes no list and a reviewer decides, so it is a warning. A draft can be perfectly valid on one store and refused on the other. '
        + '`valid` is false only when at least one field carries an ERROR: a draft can be valid and still carry warnings worth acting on, so read them. `notes[]` carries anything wrong with the request itself, such as sending a keywords field to Google Play, which has none. '
        + 'On the iOS keywords field it also returns keywords{terms, duplicates, too_short, phrases, wasted_on_spaces, wasted_on_duplicates}: phrases are multi-word entries, which Apple splits apart and recombines itself, so they gain nothing over their words. '
        + 'It is pure arithmetic over the text you pass, with no store lookup, so it answers instantly. Each call is still one API request: send every field of a draft in one call, and call simulate_metadata only once it comes back valid.',
      inputSchema: {
        store: STORE_SCHEMA,
        title: z.string().optional().describe('App name'),
        subtitle: z
          .string()
          .optional()
          .describe('The subtitle on iOS, the short description on Google Play'),
        description: z.string().optional().describe('The full/long description'),
        kw_field: z
          .string()
          .optional()
          .describe('iOS keywords field, comma separated. Google Play has no such field.'),
      },
      annotations: READ_ONLY,
    },
    async ({ store, title, subtitle, description, kw_field }) =>
      jsonResponse(
        await callApi('/metadata/check', {
          method: 'POST',
          body: { store, title, subtitle, description, kw_field },
        })
      )
  );

  registerTool(
    'simulate_metadata',
    {
      title: 'Simulate listing metadata',
      description:
        'Use this when the user wants to know whether a draft title, subtitle or keywords field would do better than their current listing, or how a listing for a new app would score. Score a listing that does not exist yet, on the same engine that audits the real ones, and see the gain or loss against the app\'s current score. '
        + 'WITH app_id: every field you leave out is read from that app\'s live listing AND its real context (rating, screenshots, age, languages), so { app_id, title } is a complete request and the delta is meaningful. This is the mode to use to answer "is my draft better than my listing". '
        + 'WITHOUT app_id: you must pass store, country and lang, and the context defaults to a listing NOBODY HAS PUBLISHED: no rating, no screenshot, one language. That deliberately floors the appeal axis, so the global score is NOT comparable to a real app\'s score and you must not present it as one. Compare the coverage axis instead, or pass `context` yourself to describe the app you have in mind. `context` works in both modes: any key you send overrides, any key you omit keeps the app\'s value (or the blank default). '
        + 'Returns app (null without app_id), aso_health with the three axes and the tier, delta against the app\'s stored score (null for a draft from scratch, and each axis is independently null when it was never computed), flags[], lost_phrases[] (with app_id: the searched phrases the live listing forms that the draft breaks, with the words it dropped and the app\'s rank when it tracks the phrase; the score alone does not warn about these, so always report them), the saved run, and notes[] for anything wrong with the request that did not stop it (a kw_field sent for a Google Play listing, which has none, is ignored and reported there). '
        + 'words_probed is how many words the run weighed; words_fetched is how many of those had to be read from the store for the first time. words_fetched: 0 means everything was already known and the call was fast; a high one is why a call took several seconds, and it warms the cache for everyone afterwards. '
        + 'Expect a few seconds per call. Check the draft with check_metadata first, and change something meaningful between two calls rather than polling it. Re-read a past run in full with get_metadata_simulation, or list them with list_metadata_simulations.',
      inputSchema: {
        app_id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            'The application internal ID (numeric, from list_applications). Its live listing fills every field you omit, and its score is what the delta is measured against.'
          ),
        store: STORE_SCHEMA.optional().describe(
          'App store. Required only without app_id: with one, the market comes from the app.'
        ),
        country: COUNTRY_SCHEMA.optional().describe('ISO country code. Required only without app_id.'),
        lang: LANG_SCHEMA.optional().describe('BCP-47 language code. Required only without app_id.'),
        title: z.string().optional().describe('App name'),
        subtitle: z
          .string()
          .optional()
          .describe('The subtitle on iOS, the short description on Google Play'),
        description: z.string().optional().describe('The full/long description'),
        kw_field: z
          .string()
          .optional()
          .describe('iOS keywords field, comma separated. Google Play has no such field.'),
        // Bounds copied from the server's own schema, so a value it would refuse
        // is named here instead of costing a round trip to find out.
        context: z
          .object({
            rating: z.number().min(0).max(5).nullable().optional()
              .describe('Average store rating, 0-5. Null means nobody has rated it.'),
            rating_count: z.number().int().min(0).max(10_000_000_000).optional(),
            screenshots: z.number().int().min(0).max(100).optional(),
            days_since_update: z.number().int().min(0).max(3650).optional()
              .describe('Days since the listing last changed. 0 is "shipped today".'),
            age_months: z.number().int().min(0).max(600).nullable().optional()
              .describe('Months since release. Null is unknown.'),
            has_video: z.boolean().optional(),
            language_count: z.number().int().min(1).max(500).optional(),
          })
          .optional()
          .describe(
            'What the listing has going for it beyond its text, merged over the app\'s real values. Send one key alone to ask a what-if, e.g. { days_since_update: 0 } for "what if I shipped today".'
          ),
      },
      // Mutation: reads the store for any word it has never measured on that
      // storefront, and saves the run to the user's own history.
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (input) =>
      jsonResponse(await callApi('/metadata/simulate', { method: 'POST', body: input }))
  );

  registerTool(
    'list_metadata_simulations',
    {
      title: 'List metadata simulations',
      description:
        'Use this when the user asks about listing drafts they already scored. List the listing drafts already scored on this account, newest first, whether they were run from here or from the Metadata Simulator in the dashboard. Each row holds the draft TITLE ONLY, its market, the score it reached with the three axes, the app score it was measured against, whether it differed from the live listing, and how many times it has been re-run. It does NOT carry the subtitle, keywords field or description: pass a row\'s "id" to get_metadata_simulation to read a draft in full. Use this to find a past score without re-running it.',
      inputSchema: {
        page: PAGE_SCHEMA,
        per_page: PER_PAGE_HISTORY_SCHEMA,
        search: z.string().optional().describe('Match on the draft title'),
      },
      annotations: READ_ONLY,
    },
    async ({ page, per_page, search }) =>
      jsonResponse(
        await callApi('/metadata/simulate/history', {
          params: buildParams({ page, per_page, search }),
        })
      )
  );

  registerTool(
    'get_metadata_simulation',
    {
      title: 'Get a metadata simulation',
      description:
        'Use this when the user wants to read one listing draft they already scored, in full. Read one saved listing draft in full: the four fields it was scored on, the context it assumed, the score it reached, and the findings behind it. This is what list_metadata_simulations cannot carry, and it is what makes a past run worth picking up: the text is here. Pass the "id" of a row from list_metadata_simulations, or the "saved.id" a simulate_metadata call returned. Read-only and instant.',
      inputSchema: {
        id: z
          .string()
          .describe('The saved run id (numeric), from list_metadata_simulations or from simulate_metadata\'s saved.id'),
      },
      annotations: READ_ONLY,
    },
    async ({ id }) => jsonResponse(await callApi(`/metadata/simulate/history/${id}`))
  );

  registerTool(
    'list_competitors',
    {
      title: 'List competitors',
      description:
        'Use this when the user asks how their app compares with the competitors they follow. List competitor tracking pairs. Each pair holds your app (id, app_id, title, icon, store only) and the competitor app with its full store metadata (title, description, url, icon, screenshots, developer_name, genre, version, score, ratings), plus both apps\' visibility scores (app_score vs competitor_score, 0-100) for direct ASO comparison. Use list_applications to get the full metadata of your own app.',
      inputSchema: {
        app_id: z
          .string()
          .optional()
          .describe('Filter competitors by application internal ID (numeric, e.g. "344")'),
      },
      annotations: READ_ONLY,
    },
    async ({ app_id }) =>
      jsonResponse(await callApi('/competitors', { params: buildParams({ app_id }) }))
  );

  registerTool(
    'add_competitor',
    {
      title: 'Add a competitor',
      description:
        'Use this when the user names a rival app and agrees to follow it next to theirs. Add a competitor app to one of your applications, identified by the competitor\'s store bundle ID. The competitor metadata is fetched from the store and ranking entries are backfilled for every keyword tracked on the main app.',
      inputSchema: {
        app_id: z
          .number()
          .int()
          .positive()
          .describe('The main application internal ID (from list_applications results)'),
        competitor_app_id: z
          .string()
          .describe(
            'Store bundle ID of the competitor (e.g. "com.spotify.music" for GPLAY, "284882215" or a bundle ID for ITUNES)'
          ),
        store: STORE_SCHEMA,
        country: COUNTRY_SCHEMA,
        lang: LANG_SCHEMA,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ app_id, competitor_app_id, store, country, lang }) =>
      jsonResponse(
        await callApi('/competitors', {
          method: 'POST',
          body: { app_id, competitor_app_id, store, country, lang },
        })
      )
  );

  registerTool(
    'remove_competitor',
    {
      title: 'Remove a competitor',
      description:
        'Use this when the user asks to stop following a competitor. Remove a competitor relationship by its internal relation ID (the `id` field returned by list_competitors or add_competitor; note that this is the relation row id, not the competitor app id).',
      inputSchema: {
        relation_id: z
          .string()
          .describe('Competitor relation internal ID (the `id` field at the top level of list_competitors / add_competitor responses)'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ relation_id }) =>
      jsonResponse(await callApi(`/competitors/${relation_id}`, { method: 'DELETE' }))
  );

  registerTool(
    'run_autocomplete',
    {
      title: 'Get store autocomplete suggestions',
      description:
        'Use this when the user wants to know what people type in App Store or Google Play search, to find keyword ideas from a seed word. Fetch autocomplete suggestions from the App Store or Google Play for a given prefix (1-60 characters). Useful to discover what users are searching for that starts with a given seed. Consumes one autocomplete query and one API request.',
      inputSchema: {
        store: STORE_SCHEMA,
        country: COUNTRY_SCHEMA,
        lang: LANG_SCHEMA,
        prefix: z
          .string()
          .describe('Search prefix to autocomplete (1-60 chars, e.g. "fitness")'),
      },
      // Mutation: consumes one autocomplete query and one API request, and
      // upserts a row in the autocomplete history.
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ store, country, lang, prefix }) =>
      jsonResponse(
        await callApi('/autocomplete', { params: { store, country, lang, prefix } })
      )
  );

  registerTool(
    'list_autocomplete_history',
    {
      title: 'List autocomplete history',
      description:
        'Use this when the user asks about autocomplete searches they already ran. List the autocomplete queries you have previously run, with the prefix, store, country, lang, suggestion count and last query date.',
      inputSchema: {
        page: PAGE_SCHEMA,
        per_page: PER_PAGE_HISTORY_SCHEMA,
      },
      annotations: READ_ONLY,
    },
    async ({ page, per_page }) =>
      jsonResponse(
        await callApi('/autocomplete/history', { params: buildParams({ page, per_page }) })
      )
  );

  registerTool(
    'run_niche_analysis',
    {
      title: 'Run a niche analysis',
      description:
        'Use this when the user asks for keyword ideas on a topic, which sub-niches are open, or whether an app idea has room on the stores. Run a niche analysis on a topic: discovers relevant keywords, clusters them into sub-niches, and scores each cluster\'s opportunity. Returns clusters with their keywords, opportunity scores, intent type, and an app concept suggestion. Cache hits (recent identical analyses, less than 7 days old) are returned instantly without consuming the niche analysis quota. Fresh analyses can take a few minutes.',
      inputSchema: {
        topic: z
          .string()
          .describe('Niche topic to analyze (2-100 characters, e.g. "meditation")'),
        store: STORE_SCHEMA,
        country: COUNTRY_SCHEMA,
        lang: LANG_SCHEMA,
      },
      // Mutation: fresh analyses consume the niche analysis quota and write the
      // result to the shared cache + user history. Cache hits still link the
      // user to the cache entry. Always consumes one API request.
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ topic, store, country, lang }) =>
      jsonResponse(await callApi('/niches', { params: { topic, store, country, lang } }))
  );

  registerTool(
    'list_niche_analyses',
    {
      title: 'List niche analyses',
      description:
        'Use this when the user asks about niche analyses they already ran, and before running a new one on a topic. List the niche analyses previously run, with topic, store, country, lang, cluster count, keyword count, top opportunity score and creation date. Paginated through page and per_page. Read-only: it re-reads work already done, so call it before run_niche_analysis to check whether a topic was already covered. It returns summary rows only, not the clusters and keywords themselves.',
      inputSchema: {
        page: PAGE_SCHEMA,
        per_page: PER_PAGE_HISTORY_SCHEMA,
      },
      annotations: READ_ONLY,
    },
    async ({ page, per_page }) =>
      jsonResponse(
        await callApi('/niches/history', { params: buildParams({ page, per_page }) })
      )
  );

  registerTool(
    'top_charts',
    {
      title: 'Get store top charts',
      description:
        'Use this when the user asks which apps top the App Store or Google Play charts in a country or category, or which apps are climbing. Get a store top-chart ranking (App Store or Google Play) for a country, category and collection, with daily rank movement. Returns the snapshot date and ranked apps (rank, app_id, apple_id, title, developer, icon, rating, price, currency, delta vs. yesterday, is_new). Category: pass "OVERALL" (default) for the overall chart, or a store category value (iTunes genre id e.g. "6014" for Games, or a Google Play category e.g. "GAME"). Collection: free (default), paid, or grossing.',
      inputSchema: {
        store: STORE_SCHEMA,
        country: COUNTRY_SCHEMA,
        category: z
          .string()
          .optional()
          .describe(
            'Category key: "OVERALL" (default) or a store category value (iTunes genre id e.g. "6014", Google Play category e.g. "GAME")'
          ),
        collection: z
          .enum(['free', 'paid', 'grossing'])
          .optional()
          .describe('Chart type: free (default), paid, or grossing'),
        limit: z.string().optional().describe('Max rows to return (1 to 100, default 100: charts cover the top 100 on both stores)'),
      },
      annotations: READ_ONLY_PUBLIC_DATA,
    },
    async ({ store, country, category, collection, limit }) =>
      jsonResponse(
        await callApi('/top-charts', {
          params: buildParams({ store, country, category, collection, limit }),
        })
      )
  );

  registerTool(
    'list_top_chart_categories',
    {
      title: 'List top chart categories',
      description:
        'Use this to find the category value top_charts expects. List the categories and collections supported by the top_charts tool, per store. Use a returned category "key" (e.g. "OVERALL" for the overall chart, or a store value like "6014" / "GAME") and a collection (free, paid, grossing) as inputs to top_charts.',
      inputSchema: {
        store: z
          .enum(['GPLAY', 'ITUNES'])
          .optional()
          .describe('Filter to one store; omit to get both'),
      },
      annotations: READ_ONLY,
    },
    async ({ store }) =>
      jsonResponse(await callApi('/top-charts/categories', { params: buildParams({ store }) }))
  );

  registerTool(
    'get_account_usage',
    {
      title: 'Get account usage',
      description:
        'Use this when the user asks what their Applyra plan includes or how much of it they used. Get current account usage and plan limits: number of applications, keywords, competitors, keyword inspections, niche analyses, autocomplete queries and metadata simulations used vs. allowed, plus API request count for the current billing period.',
      annotations: READ_ONLY,
    },
    async () => jsonResponse(await callApi('/account/usage'))
  );

  // ── AI Visibility: what ChatGPT and Gemini answer about the user's apps. Read-only. ──

  const AI_APP_ID = z
    .string()
    .uuid()
    .describe('id from list_ai_visibility_apps');
  /** The window every AI Visibility read takes. The API refuses an engine or market the app does not have, naming its own. */
  const AI_SCOPE = {
    days: z.number().int().min(1).max(365).optional().describe('Days in the window (default 7)'),
    end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Last day, YYYY-MM-DD (default today)'),
    engine: z.enum(['chatgpt', 'gemini']).optional().describe('Default both'),
    country: z.string().length(2).optional().describe('One market, ISO code (default all)'),
  };
  type AiScope = { days?: number; end?: string; engine?: string; country?: string };
  const aiParams = (scope: AiScope, extra: Record<string, string | number | undefined> = {}) =>
    buildParams(
      Object.fromEntries(
        Object.entries({ days: scope.days, end: scope.end, engine: scope.engine, country: scope.country, ...extra }).map(([k, v]) => [k, v === undefined ? undefined : String(v)])
      )
    );
  const aiPath = (id: string, view: string) => `/ai-visibility/apps/${id}/${view}`;

  registerTool(
    'list_ai_visibility_apps',
    {
      title: 'List AI Visibility apps',
      description:
        'Use this first when the user asks whether ChatGPT or Gemini recommend their app. AI Visibility asks ChatGPT and Gemini the user\'s prompts (questions their users ask) every day in each market and records whether the answers name the user\'s app. Lists its apps: id (the ai_app_id of the other AI tools), engines, markets, prompts, competitors, latest answers date, store ids, applications (numeric ids for the keyword tools). meta.prompt_quota: active prompts vs plan limit. Read-only.',
      annotations: READ_ONLY,
    },
    async () => jsonResponse(await callApi('/ai-visibility/apps'))
  );

  registerTool(
    'get_ai_visibility',
    {
      title: 'Get AI visibility',
      description:
        'Use this when the user asks how often AI assistants recommend their app, and how that changed. Is AI recommending the app, vs the previous window. summary: answers (refusals and prompts naming the app left out), visibility (% naming it), share_of_voice (% of all app mentions), position (average rank among the apps named, 1 = first), citation_rate (% citing its pages), change (points; negative position change = better). Also by_engine, by_market, leaderboard (the app and its competitors; followed_in: a competitor followed in those markets only, its rate still counting every market of the view), trend; latest_scan (prompts gained, lost, and new ones naming it, in the latest daily scan) without engine and country only. Read-only.',
      inputSchema: {
        ai_app_id: AI_APP_ID,
        ...AI_SCOPE,
        limit: z.number().int().min(1).max(50).optional().describe('Leaderboard rows (default 10)'),
        granularity: z.enum(['day', 'week']).optional().describe('Default day up to 31 days'),
      },
      annotations: READ_ONLY,
    },
    async ({ ai_app_id, limit, granularity, ...scope }) =>
      jsonResponse(await callApi(aiPath(ai_app_id, 'visibility'), { params: aiParams(scope, { limit, granularity }) }))
  );

  registerTool(
    'list_ai_answers',
    {
      title: 'List AI answers',
      description:
        'Use this when the user asks what ChatGPT or Gemini answered to their prompts. The answers, newest first: id, date, engine, country, prompt_id (texts in `prompts`), named and rank (absent when the question names the app: see named_in_prompt), apps (the app and competitors named, in order), own_page_cited, store_page_cited, tone (toward the app, or `app`), search (web/memory), declined. E.g. where ChatGPT recommends a competitor and not the app: engine=chatgpt, app=<competitor>, outcome=missing. Full text: get_ai_answer. Read-only.',
      inputSchema: {
        ai_app_id: AI_APP_ID,
        ...AI_SCOPE,
        prompt_id: z.string().uuid().optional(),
        category: z.enum(['situation', 'task', 'discovery', 'comparison', 'brand']).optional(),
        q: z.string().max(200).optional().describe('Text in the prompt'),
        app: z.string().optional().describe('Answers naming this app or competitor'),
        domain: z.string().optional().describe('Answers citing this host'),
        outcome: z.enum(['named', 'missing', 'cited']).optional().describe('Whether it names the app, or cites its pages'),
        search_mode: z.enum(['web', 'memory']).optional().describe('ChatGPT only'),
        tone: z.enum(['positive', 'neutral', 'negative']).optional(),
        page: z.number().int().min(1).optional(),
        per_page: z.number().int().min(1).max(50).optional().describe('Default 20'),
      },
      annotations: READ_ONLY,
    },
    async ({ ai_app_id, prompt_id, category, q, app, domain, outcome, search_mode, tone, page, per_page, ...scope }) =>
      jsonResponse(
        await callApi(aiPath(ai_app_id, 'answers'), { params: aiParams(scope, { prompt_id, category, q, app, domain, outcome, search_mode, tone, page, per_page }) })
      )
  );

  registerTool(
    'get_ai_answer',
    {
      title: 'Get an AI answer',
      description:
        'Use this to read one AI answer in full. One answer in full: prompt, the engine\'s text, the tracked apps it named in order with the tone toward each, pages cited (url, type, passage used), web_searches, follow_ups. answer_id from list_ai_answers or get_ai_sentiment quotes. Read-only.',
      inputSchema: {
        ai_app_id: AI_APP_ID,
        answer_id: z.number().int().positive(),
      },
      annotations: READ_ONLY,
    },
    async ({ ai_app_id, answer_id }) => jsonResponse(await callApi(aiPath(ai_app_id, `answers/${answer_id}`)))
  );

  registerTool(
    'get_ai_sentiment',
    {
      title: 'Get AI sentiment',
      description:
        'Use this when the user asks what AI assistants say about their app or a competitor, good or bad. What the answers say about the app, or a competitor (`app`). summary and by_engine: net tone (-100 to 100, % positive minus % negative) with counts. apps: each tracked app\'s net tone and top drawbacks. drawbacks: what is held against it, with a quote. criticised, praised: excerpts. by_prompt: prompts treating it worst. when_asked_about_it: answers to direct questions about it. Prompt texts in `prompts`. Read-only.',
      inputSchema: {
        ai_app_id: AI_APP_ID,
        ...AI_SCOPE,
        app: z.string().optional().describe('A competitor, to read its tone instead'),
      },
      annotations: READ_ONLY,
    },
    async ({ ai_app_id, app, ...scope }) => jsonResponse(await callApi(aiPath(ai_app_id, 'sentiment'), { params: aiParams(scope, { app }) }))
  );

  registerTool(
    'get_ai_citations',
    {
      title: 'Get AI citations',
      description:
        'Use this when the user asks which web pages AI assistants cite when they answer. The pages the answers cite. citation_rate: % of answers citing the app\'s pages (summary, by_engine). source_types: share of news, review, forum, social, competitor, own, store, other. apps: whose pages are cited. domains, pages: the most cited. store_pages: store listings cited. domain=<host>: that domain\'s pages. Read-only.',
      inputSchema: {
        ai_app_id: AI_APP_ID,
        ...AI_SCOPE,
        limit: z.number().int().min(1).max(50).optional().describe('Rows per list (default 15)'),
        domain: z.string().optional().describe('e.g. nerdwallet.com'),
      },
      annotations: READ_ONLY,
    },
    async ({ ai_app_id, limit, domain, ...scope }) =>
      jsonResponse(await callApi(aiPath(ai_app_id, 'citations'), { params: aiParams(scope, { limit, domain }) }))
  );

  registerTool(
    'get_ai_opportunities',
    {
      title: 'Get AI opportunities',
      description:
        'Use this when the user asks how to get their app recommended more often by AI assistants. Where the app can gain ground, vs the previous window. within_reach: prompts one engine names it on and another not (missing), or ranks it third or lower (rank), with who is named instead and pages to get on. won: prompts won since. pages_to_get_on: pages cited in answers leaving it out. keywords_chatgpt_searched: ChatGPT\'s searches as store keywords (times_searched); to track one, track_keywords takes its application_id (as app_id), store, country, lang. named_instead: tracked competitors. Prompt texts in `prompts`. Read-only.',
      inputSchema: {
        ai_app_id: AI_APP_ID,
        ...AI_SCOPE,
        limit: z.number().int().min(1).max(50).optional().describe('Rows per list (default 10)'),
      },
      annotations: READ_ONLY,
    },
    async ({ ai_app_id, limit, ...scope }) => jsonResponse(await callApi(aiPath(ai_app_id, 'opportunities'), { params: aiParams(scope, { limit }) }))
  );

  registerTool(
    'list_ai_prompts',
    {
      title: 'List AI prompts',
      description:
        'Use this when the user asks which questions AI Visibility asks the assistants for their app. The app\'s prompts, each asked to ChatGPT and Gemini daily in one market: id, text, country, lang, category, status (active, paused, paused_by_plan), and over the window answers, visibility (% naming the app), latest outcome per engine. Managed in the Applyra dashboard only. Read-only.',
      inputSchema: {
        ai_app_id: AI_APP_ID,
        ...AI_SCOPE,
        status: z.enum(['active', 'paused']).optional(),
        category: z.enum(['situation', 'task', 'discovery', 'comparison', 'brand']).optional(),
        q: z.string().max(200).optional().describe('Text in the prompt'),
        outcome: z.enum(['named', 'missing']).optional().describe('Named in at least one answer of the window, or in none'),
        page: z.number().int().min(1).optional(),
        per_page: z.number().int().min(1).max(200).optional().describe('Default 50'),
      },
      annotations: READ_ONLY,
    },
    async ({ ai_app_id, status, category, q, outcome, page, per_page, ...scope }) =>
      jsonResponse(await callApi(aiPath(ai_app_id, 'prompts'), { params: aiParams(scope, { status, category, q, outcome, page, per_page }) }))
  );

  return server;
}
