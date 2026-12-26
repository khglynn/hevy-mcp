/**
 * Thin client for the Hevy API (https://api.hevyapp.com/v1).
 *
 * Three realities this client handles so the tools don't have to:
 *  - Pagination: every list endpoint caps `pageSize` at 10 (except exercise
 *    templates at 100). `paginate()` loops pages up to a safety cap.
 *  - Rate limiting: over one of Hevy's limits (AGENTS.md, Hevy API realities)
 *    it answers 429; `request()` retries with backoff, briefly.
 *  - Template search is the most-called tool and reads the whole template
 *    list (one upstream request per 100 templates), so the list is cached
 *    per user in KV.
 */

const BASE = "https://api.hevyapp.com/v1";

export class HevyError extends Error {
  status: number;
  body: string;

  constructor(status: number, body: string) {
    super(`Hevy API ${status}: ${body.slice(0, 200)}`);
    this.name = "HevyError";
    this.status = status;
    this.body = body;
  }

  /** Hevy said no, so nothing was saved. Any other failure leaves that open. */
  get refused(): boolean {
    return this.status >= 400 && this.status < 500;
  }
}

export interface HevyUser {
  id: string;
  name: string;
  url: string;
}

/**
 * Prove a key is real by asking Hevy who it belongs to. One request, no
 * retries: a 401 here means "Hevy rejected the key", and that is the answer.
 */
export async function validateHevyKey(apiKey: string): Promise<HevyUser> {
  const res = await fetch(`${BASE}/user/info`, { headers: { "api-key": apiKey }, redirect: "manual", signal: AbortSignal.timeout(10_000) });
  const text = await res.text();
  if (!res.ok) throw new HevyError(res.status, text.replaceAll(apiKey, "[key]"));
  let data: Partial<HevyUser> | undefined;
  try {
    data = (JSON.parse(text) as { data?: Partial<HevyUser> }).data;
  } catch {
    throw new HevyError(502, "user info was not JSON");
  }
  if (!data || typeof data.id !== "string" || !data.id) throw new HevyError(502, "user info had no id");
  return {
    id: data.id,
    name: typeof data.name === "string" ? data.name : "",
    url: typeof data.url === "string" ? data.url : "",
  };
}

export interface TemplateCache {
  kv: KVNamespace;
  key: string;
  ttlSeconds: number;
}

type Query = Record<string, string | number | boolean | undefined | null>;

/** One budget per tool call: Hevy's Retry-After is honoured only inside it, so a rate-limit episode surfaces as a readable 429 instead of a client timeout. */
const CALL_DEADLINE_MS = 15_000;
const PER_REQUEST_TIMEOUT_MS = 10_000;

/** Hevy's largest page for exercise templates. */
const TEMPLATE_PAGE_SIZE = 100;
/**
 * A stop sized to what one call can read: 20 requests fit the 15-second call
 * budget and a Worker's outgoing-request allowance, retries included, so a
 * library up to 2,000 templates is read whole. The list is read to Hevy's own
 * `page_count`; until 2026-11-12 it stopped at six pages, so a library past
 * 600 (the operator's had 860) lost the rest without a word. Past this stop,
 * search results say so.
 */
const TEMPLATE_MAX_PAGES = 20;
/** Bumped when the cached shape changes, so an older entry is read as a miss. */
const TEMPLATE_CACHE_VERSION = 2;

interface TemplateList {
  templates: any[];
  /** False when the read stopped at TEMPLATE_MAX_PAGES with pages left. */
  complete: boolean;
}

export interface TemplateSearchResult {
  page: number;
  page_count: number;
  /** How many templates matched, across every page. */
  total: number;
  exercise_templates: any[];
  /** Present only when the library could not be read whole. */
  note?: string;
}

/**
 * A success that can't be read. The status stays 200, so the log tells it from Hevy being down, and
 * the log gets the answer's length and first 12 characters: enough to know a bare id, a page or cut-off
 * JSON by (the bare exercise id was found that way), too few to hold anything from a workout.
 */
function unreadable(text: string, why: string): HevyError {
  return new HevyError(200, `${why}: ${text.length} characters, starting ${JSON.stringify(text.trim().slice(0, 12))}`);
}

/**
 * What a 2xx answer says: its JSON, or null for an empty one (all Hevy sends for a saved body
 * measurement). Anything else, such as an error page sent as a success, throws: a read is never taken
 * (or cached) as a short list, and a save is told as "not confirmed" (`fail()` in mcp.ts), never as
 * saved and never as "try again".
 */
function parseBody(text: string): unknown {
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    throw unreadable(text, "not JSON");
  }
}

/** For a save: Express, which Hevy runs on, can put a status's own name in an otherwise empty body. */
function parseSaved(text: string): unknown {
  return /^(ok|created)$/i.test(text.trim()) ? null : parseBody(text);
}

/**
 * The new exercise's id. Hevy's spec says `{"id": ...}`, but it answers the id as bare text
 * ("ab09c224-8…", seen in the Worker's logs 2026-12-13 and 12-14; read as JSON, it made a saved
 * exercise look failed until #37, 2026-12-22). Express sends bare text and error pages under one
 * content type, so only the text tells them apart: one word with a digit in it, as every uuid has.
 * Without an id nothing shows the exercise was saved, so that throws too.
 */
function parseCreatedId(text: string): { id: string | number } {
  const bare = text.trim().replace(/^"(.*)"$/, "$1");
  if (/^(?=.*\d)[\w-]+$/.test(bare)) return { id: bare };
  const id = (parseSaved(text) as { id?: unknown } | null)?.id;
  if ((typeof id === "string" && id) || typeof id === "number") return { id };
  throw unreadable(text, "no exercise id");
}

export class HevyClient {
  private deadline = Date.now() + CALL_DEADLINE_MS;
  private apiKey: string;
  private cache?: TemplateCache;

  constructor(apiKey: string, cache?: TemplateCache) {
    this.apiKey = apiKey;
    this.cache = cache;
  }

  private async request(
    method: string,
    path: string,
    opts: { query?: Query; body?: unknown; parse?: (text: string) => unknown } = {},
  ): Promise<any> {
    const url = new URL(BASE + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }

    const headers: Record<string, string> = { "api-key": this.apiKey };
    let body: string | undefined;
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(opts.body);
    }

    const maxAttempts = 4;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (Date.now() > this.deadline) throw new HevyError(429, "Rate limited: call budget exhausted");
      // Never follow a redirect, here or above: the key goes in a header of
      // Hevy's own, which fetch would carry along to wherever it was sent.
      const res = await fetch(url.toString(), { method, headers, body, redirect: "manual", signal: AbortSignal.timeout(PER_REQUEST_TIMEOUT_MS) });

      if (res.status === 429 && attempt < maxAttempts) {
        const retryAfter = Number(res.headers.get("retry-after"));
        const delayMs =
          Number.isFinite(retryAfter) && retryAfter > 0
            ? retryAfter * 1000
            : 400 * 2 ** (attempt - 1); // 400ms, 800ms, 1600ms
        // Honour Retry-After only if the wait fits the call budget; otherwise
        // stop now and let the tool report "Hevy is rate-limiting" instead of hanging.
        if (Date.now() + delayMs > this.deadline) throw new HevyError(429, "Rate limited: Retry-After exceeds call budget");
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }

      // The tools show Hevy's own words and the log a few of them, so the key never gets to be part of any.
      const text = (await res.text()).replaceAll(this.apiKey, "[key]");
      if (!res.ok) throw new HevyError(res.status, text);
      return (opts.parse ?? (method === "GET" ? parseBody : parseSaved))(text);
    }
    throw new HevyError(429, "Rate limited after retries");
  }

  /**
   * Loop pages to Hevy's own `page_count`, collecting items found under `key`.
   * `complete` is false only when maxPages stopped the loop with pages left.
   */
  private async paginate(
    path: string,
    key: string,
    opts: { pageSize: number; maxPages: number; query?: Query },
  ): Promise<{ items: any[]; complete: boolean }> {
    const items: any[] = [];
    for (let page = 1; page <= opts.maxPages; page++) {
      const data = await this.request("GET", path, {
        query: { ...opts.query, page, pageSize: opts.pageSize },
      });
      const batch: any[] = data?.[key] ?? [];
      items.push(...batch);
      const pageCount: number = data?.page_count ?? 1;
      if (page >= pageCount || batch.length === 0) return { items, complete: true };
    }
    return { items, complete: false };
  }

  // ---------- reads ----------
  getUserInfo() {
    return this.request("GET", "/user/info");
  }
  getWorkoutCount() {
    return this.request("GET", "/workouts/count");
  }
  getWorkouts(query: { page?: number; pageSize?: number }) {
    return this.request("GET", "/workouts", { query });
  }
  getWorkout(id: string) {
    return this.request("GET", `/workouts/${encodeURIComponent(id)}`);
  }
  getRoutines(query: { page?: number; pageSize?: number }) {
    return this.request("GET", "/routines", { query });
  }
  getRoutine(id: string) {
    return this.request("GET", `/routines/${encodeURIComponent(id)}`);
  }
  getRoutineFolders(query: { page?: number; pageSize?: number }) {
    return this.request("GET", "/routine_folders", { query });
  }
  getExerciseHistory(exerciseTemplateId: string, query: { start_date?: string; end_date?: string } = {}) {
    return this.request("GET", `/exercise_history/${encodeURIComponent(exerciseTemplateId)}`, { query });
  }
  getBodyMeasurements(query: { page?: number; pageSize?: number }) {
    return this.request("GET", "/body_measurements", { query });
  }

  /**
   * The full template list (Hevy's built-ins plus this user's customs), cached
   * per user. Near-static data; the cache is dropped when a custom template is
   * created and expires on its own otherwise.
   */
  private async allTemplates(): Promise<TemplateList> {
    if (this.cache) {
      // An entry from before the version stamp is a bare array that may have
      // been cut at 600: it fails this check and the list is read again.
      const hit = await this.cache.kv.get<{ v?: number; templates?: unknown; complete?: unknown }>(this.cache.key, "json");
      if (hit && hit.v === TEMPLATE_CACHE_VERSION && Array.isArray(hit.templates)) {
        return { templates: hit.templates, complete: hit.complete !== false };
      }
    }
    const { items, complete } = await this.paginate("/exercise_templates", "exercise_templates", {
      pageSize: TEMPLATE_PAGE_SIZE,
      maxPages: TEMPLATE_MAX_PAGES,
    });
    if (this.cache && items.length > 0) {
      await this.cache.kv.put(
        this.cache.key,
        JSON.stringify({ v: TEMPLATE_CACHE_VERSION, templates: items, complete }),
        { expirationTtl: this.cache.ttlSeconds },
      );
    }
    return { templates: items, complete };
  }

  /**
   * Search exercise templates by title (case-insensitive substring) — how you
   * get the `exercise_template_id` needed to build workouts/routines. Results
   * come a page at a time (`limit` per page) with the total, so a caller can
   * tell "no such exercise" from "more on the next page", and can list a whole
   * library by omitting `query` and walking the pages.
   */
  async searchExerciseTemplates(q: { query?: string; limit?: number; page?: number }): Promise<TemplateSearchResult> {
    const limit = q.limit ?? 20;
    const page = q.page ?? 1;
    const { templates, complete } = await this.allTemplates();
    const needle = q.query?.trim().toLowerCase();
    const matched = needle
      ? templates.filter((t) => String(t.title ?? "").toLowerCase().includes(needle))
      : templates;
    const result: TemplateSearchResult = {
      page,
      page_count: Math.max(1, Math.ceil(matched.length / limit)),
      total: matched.length,
      exercise_templates: matched.slice((page - 1) * limit, page * limit),
    };
    if (!complete) {
      result.note = `This library has more than ${TEMPLATE_MAX_PAGES * TEMPLATE_PAGE_SIZE} exercise templates and only the first ${templates.length} were searched, so a missing match may still exist in Hevy.`;
    }
    return result;
  }

  // ---------- writes ----------
  createWorkout(workout: unknown) {
    return this.request("POST", "/workouts", { body: { workout } });
  }
  updateWorkout(id: string, workout: unknown) {
    return this.request("PUT", `/workouts/${encodeURIComponent(id)}`, { body: { workout } });
  }
  createRoutine(routine: unknown) {
    return this.request("POST", "/routines", { body: { routine } });
  }
  createRoutineFolder(title: string) {
    return this.request("POST", "/routine_folders", {
      body: { routine_folder: { title } },
    });
  }
  /**
   * The cached library goes unless Hevy refused the exercise: one that did land, confirmed or not, has
   * to turn up in the next search, or it looks missing and gets made again.
   */
  async createExerciseTemplate(exercise: unknown): Promise<{ id: string | number; note?: string }> {
    let created: { id: string | number };
    try {
      created = await this.request("POST", "/exercise_templates", { body: { exercise }, parse: parseCreatedId });
    } catch (e) {
      if (!(e instanceof HevyError && e.refused)) await this.forgetTemplates();
      throw e;
    }
    if (await this.forgetTemplates()) return created;
    return { ...created, note: "Hevy saved this exercise. Search may not list it for a few hours, so use this id and do not create it again." };
  }

  /**
   * Drops the cached library; false when it could not be. KV takes one write a second to a key, so of
   * two exercises made at once the second drop is refused (429): it gets one more try, past that second.
   */
  private async forgetTemplates(): Promise<boolean> {
    if (!this.cache) return true;
    for (const waitMs of [0, 1_100]) {
      if (waitMs) await new Promise((r) => setTimeout(r, waitMs));
      try {
        await this.cache.kv.delete(this.cache.key);
        return true;
      } catch {
        // Hevy's answer stands either way, so this never throws.
      }
    }
    return false;
  }
  createBodyMeasurement(measurement: unknown) {
    return this.request("POST", "/body_measurements", { body: measurement });
  }
  getBodyMeasurement(date: string) {
    return this.request("GET", `/body_measurements/${encodeURIComponent(date)}`);
  }
  updateBodyMeasurement(date: string, measurement: unknown) {
    return this.request("PUT", `/body_measurements/${encodeURIComponent(date)}`, { body: measurement });
  }
  getRoutineFolder(id: number | string) {
    return this.request("GET", `/routine_folders/${encodeURIComponent(String(id))}`);
  }
  getExerciseTemplate(id: string) {
    return this.request("GET", `/exercise_templates/${encodeURIComponent(id)}`);
  }
  /** Workout changes (updated / deleted) since a date, newest first — the delta feed for a cached copy. */
  getWorkoutEvents(query: { since?: string; page?: number; pageSize?: number }) {
    return this.request("GET", "/workouts/events", { query });
  }
  updateRoutine(id: string, routine: unknown) {
    return this.request("PUT", `/routines/${encodeURIComponent(id)}`, { body: { routine } });
  }
}
