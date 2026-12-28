/**
 * Hevy MCP tools, built fresh for every request from the caller's own grant.
 *
 * Design notes:
 *  - `buildServer` runs once per HTTP request (stateless handler). The Hevy
 *    key comes from the decrypted OAuth props of the token on that request and
 *    is never stored anywhere else — there is no session object another user
 *    could reach and nothing at rest to clean up.
 *  - Write tools are registered only when the person chose "Read + write" at
 *    connect time (`props.canWrite`).
 *  - Every handler is wrapped: Hevy errors come back as readable tool errors,
 *    and a Hevy 401 (dead key) revokes the person's grants so their client is
 *    forced back through OAuth instead of erroring forever.
 */

import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { isPortal } from "./clients";
import { FAVICON_DATA_URI, FAVICON_SIZE } from "./favicon";
import { HevyClient, HevyError, validateHevyKey } from "./hevy";
import { type AppEnv, forgetPerson, log, memberKeyFor, operatorName, revokeAllGrants, revokeConnection } from "./util";

export const PROPS_VERSION = 3;

/** What a grant carries. Anything else is treated as unauthenticated. */
export interface HevyProps {
  v: number;
  hevyApiKey: string;
  /** Non-secret fingerprint of the key; also in grant metadata so a dead key revokes only its own grants. */
  keyFingerprint: string;
  /**
   * The OAuth user id: `hevy_` + 32 hex of SHA-256 over Hevy's own user id
   * (`deriveUserId`), never Hevy's id itself. It is also the first segment of
   * every token this provider mints, which the per-app disconnect relies on.
   */
  hevyUserId: string;
  name: string;
  canWrite: boolean;
  client: string;
}

export function isHevyProps(p: unknown): p is HevyProps {
  if (!p || typeof p !== "object") return false;
  const o = p as Record<string, unknown>;
  return (
    o.v === PROPS_VERSION &&
    typeof o.hevyApiKey === "string" &&
    o.hevyApiKey.length > 0 &&
    typeof o.keyFingerprint === "string" &&
    typeof o.hevyUserId === "string" &&
    o.hevyUserId.length > 0 &&
    typeof o.canWrite === "boolean"
  );
}

export interface ToolContext {
  env: AppEnv;
  props: HevyProps;
  origin: string;
  /**
   * The grant behind this request's bearer token, read off the token itself
   * (`userId:grantId:secret`, the provider's format) plus the KV key of the
   * token record that authorised this call. Lets `disconnect` revoke exactly
   * this connection without a KV list, which is eventually consistent in
   * production and can miss a grant created moments ago.
   */
  grant?: { id: string; tokenKey: string };
}

const TEMPLATE_CACHE_TTL = 6 * 60 * 60;

// ---------- result helpers ----------
function ok(data: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: typeof data === "string" ? data : JSON.stringify(data, null, 2),
      },
    ],
  };
}

function errorResult(text: string) {
  return { content: [{ type: "text" as const, text }], isError: true };
}

/** A refusal a handler built itself (`disconnect`'s are). ok() would wrap it into an answer that reads as success. */
function isToolResult(v: unknown): v is ReturnType<typeof errorResult> {
  return !!v && typeof v === "object" && Array.isArray((v as { content?: unknown }).content);
}

/**
 * Turn a failure into something a person can act on. The 401 branch is the
 * one that matters: Hevy rejected the key, so the grant is revoked here and
 * the client's next request gets an HTTP 401, which is what makes Claude
 * re-run OAuth. Without that, a revoked key means a connector that looks
 * healthy and errors forever.
 */
async function fail(e: unknown, ctx: ToolContext, tool: string, isWrite: boolean) {
  const operator = operatorName(ctx.env);
  const unanswered = () =>
    errorResult(
      isWrite
        ? "Hevy did not confirm whether it saved your change. Check the Hevy app before trying again so you do not make the change twice."
        : "Hevy didn't answer this time. Try again in a minute.",
    );
  if (e instanceof HevyError) {
    if (e.status === 401) {
      // Confirm before tearing anything down: revoke only if the key itself is
      // rejected by Hevy's own user-info endpoint. A 401 from an odd path, a
      // gateway blip or a network error must not cost someone every connector.
      let confirmedDead = false;
      try {
        await validateHevyKey(ctx.props.hevyApiKey);
      } catch (check) {
        confirmedDead = check instanceof HevyError && check.status === 401;
      }
      if (!confirmedDead) {
        log("hevy.unauthorized_unconfirmed", { userId: ctx.props.hevyUserId });
        return errorResult("Hevy rejected that request, but your key still works, so nothing changed. Try again. If it keeps failing, check that you asked for the right workout, routine, or exercise.");
      }
      let revoked = 0;
      try {
        // Only the grants carrying THIS key: a client that already reconnected with a new key keeps working.
        revoked = (await revokeAllGrants(ctx.env, ctx.props.hevyUserId, ctx.grant, ctx.props.keyFingerprint)).length;
        await ctx.env.OAUTH_KV.delete(await memberKeyFor(ctx.props.hevyApiKey));
      } catch (revokeErr) {
        log("hevy.revoke_failed", { userId: ctx.props.hevyUserId, error: String(revokeErr) });
      }
      log("hevy.key_rejected", { userId: ctx.props.hevyUserId, client: ctx.props.client, revoked });
      const inviteNote = ctx.env.MCP_INVITE_CODE ? ` Because it is a new key, the page will ask for the invite: open your original invite link, or ask ${operator} for it.` : "";
      return errorResult(
        `Your Hevy key no longer works. It may have been revoked or replaced on Hevy's Developer page. This server disconnected every app that used that key. ` +
          `To reconnect, remove and re-add the Hevy connection in your app and paste the current key.${inviteNote} Start here: ${ctx.origin}/start`,
      );
    }
    if (e.status === 403) {
      log("hevy.forbidden", { userId: ctx.props.hevyUserId });
      return errorResult("Hevy says your key is inactive. Your Hevy Pro subscription may have expired. Renew Pro, then try again with the same key.");
    }
    if (e.status === 429) {
      log("hevy.rate_limited", { userId: ctx.props.hevyUserId });
      return errorResult("Hevy is receiving too many requests. Your key is fine. Wait a minute, then try again.");
    }
    // A 5xx, a redirect or a 200 that couldn't be read (hevy.ts, unreadable) says nothing either way.
    if (!e.refused) {
      log("hevy.upstream_failure", { userId: ctx.props.hevyUserId, tool, status: e.status, write: isWrite, answer: e.status === 200 ? e.body : undefined });
      return unanswered();
    }
    // A 4xx with a reason: show only Hevy's own message, never the raw body.
    let reason = "";
    try {
      const parsed = JSON.parse(e.body) as { message?: unknown; error?: unknown };
      reason = typeof parsed.message === "string" ? parsed.message : typeof parsed.error === "string" ? parsed.error : "";
    } catch {
      reason = e.body.length < 160 ? e.body : "";
    }
    return errorResult(`Hevy couldn't complete that request${reason ? `: ${reason}` : ""}. Check the details and try again.`);
  }
  const msg = e instanceof Error ? e.message : String(e);
  if (/abort|timeout|network|fetch failed/i.test(msg)) {
    log("hevy.network_failure", { userId: ctx.props.hevyUserId, tool, write: isWrite });
    return unanswered();
  }
  log("tool.unexpected_error", { userId: ctx.props.hevyUserId, tool, error: msg });
  // Whatever broke, the save may already be in Hevy, so "try once more" is for reads alone.
  if (isWrite) return unanswered();
  return errorResult(`Something went wrong while using Hevy. Try once more. If it happens again, tell ${operator}.`);
}

/** "get_workout_count" -> "Get workout count" for a readable display title. */
function titleCase(name: string): string {
  const s = name.replace(/_/g, " ");
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * Register a tool whose handler is auto-wrapped with ok()/fail(). Read/write
 * is derived from the name prefix and exposed via annotations, so MCP clients
 * can group reads vs writes and auto-run read-only tools without a prompt.
 */
function reg<S extends z.ZodRawShape>(
  server: McpServer,
  ctx: ToolContext,
  name: string,
  description: string,
  shape: S,
  handler: (args: z.infer<z.ZodObject<S>>, hevy: HevyClient) => Promise<unknown>,
) {
  const readOnly = /^(get_|search_|list_|whoami)/.test(name);
  const destructive = /^(update_|disconnect)/.test(name); // update_workout overwrites; creates are additive
  const callback = async (args: any) => {
    try {
      const hevy = new HevyClient(ctx.props.hevyApiKey, {
        kv: ctx.env.OAUTH_KV,
        key: `tplcache:${ctx.props.hevyUserId}`,
        ttlSeconds: TEMPLATE_CACHE_TTL,
      });
      const result = await handler(args, hevy);
      if (isToolResult(result)) return result;
      // Hevy can answer a save with nothing at all, and a bare "null" doesn't read as saved.
      return ok(result === null && !readOnly ? "Saved in Hevy." : result);
    } catch (e) {
      return await fail(e, ctx, name, !readOnly);
    }
  };
  // Cast only at this boundary: the generic wrapper above erases the exact
  // arg/return types the SDK's registerTool callback expects. The runtime
  // shape (ok()/fail()) is a valid CallToolResult.
  server.registerTool(
    name,
    {
      title: titleCase(name),
      description,
      inputSchema: z.object(shape),
      annotations: { readOnlyHint: readOnly, destructiveHint: readOnly ? false : destructive },
    },
    callback as never,
  );
}

// ---------- shared schemas (match the Hevy OpenAPI spec) ----------
const page = z.number().int().min(1).optional().describe("Page number (default 1).");
const pageSize = z
  .number()
  .int()
  .min(1)
  .max(10)
  .optional()
  .describe("Items per page, max 10 (default 5).");

const setType = z
  .enum(["warmup", "normal", "failure", "dropset"])
  .describe("warmup | normal | failure | dropset");

const workoutSet = z.object({
  type: setType.default("normal"),
  weight_kg: z.number().nullable().optional(),
  reps: z.number().int().nullable().optional(),
  distance_meters: z.number().int().nullable().optional(),
  duration_seconds: z.number().int().nullable().optional(),
  custom_metric: z.number().nullable().optional().describe("e.g. steps or floors"),
  rpe: z
    .number()
    .nullable()
    .optional()
    .describe("Rating of Perceived Exertion — one of 6, 7, 7.5, 8, 8.5, 9, 9.5, 10"),
});

const workoutExercise = z.object({
  exercise_template_id: z
    .string()
    .describe("Get this from search_exercise_templates."),
  superset_id: z.number().int().nullable().optional(),
  notes: z.string().nullable().optional(),
  sets: z.array(workoutSet),
});

const routineSet = z.object({
  type: setType.default("normal"),
  weight_kg: z.number().nullable().optional(),
  reps: z.number().int().nullable().optional(),
  distance_meters: z.number().int().nullable().optional(),
  duration_seconds: z.number().int().nullable().optional(),
  custom_metric: z.number().nullable().optional(),
  rep_range: z
    .object({ start: z.number().nullable().optional(), end: z.number().nullable().optional() })
    .nullable()
    .optional()
    .describe("Target rep range, e.g. { start: 8, end: 12 }; one side may be empty."),
});

// Hevy's read shape (get_routine) and write shape differ: reads say
// `supersets_id`, writes want `superset_id`; reads can carry rest_seconds as a
// string. Both spellings are accepted so "read it, edit it, send it back" works.
const routineExercise = z.object({
  exercise_template_id: z.string(),
  superset_id: z.number().int().nullable().optional(),
  supersets_id: z.number().int().nullable().optional().describe("Same as superset_id; the name get_routine uses."),
  rest_seconds: z.coerce.number().int().nullable().optional(),
  notes: z.string().nullable().optional(),
  sets: z.array(routineSet),
});

/** Normalise a routine body for Hevy's PUT/POST: fold the read-shape alias into the write-shape field. */
function forHevyRoutine<T extends { exercises: z.infer<typeof routineExercise>[] }>(routine: T): T {
  return {
    ...routine,
    exercises: routine.exercises.map(({ supersets_id, superset_id, ...e }) => ({ ...e, superset_id: superset_id ?? supersets_id ?? null })),
  };
}

// ---------- the server, per request ----------
export function buildServer(ctx: ToolContext): McpServer {
  const server = new McpServer({
    name: "hevy-mcp",
    version: "0.3.0",
    title: "Hevy",
    icons: [{ src: FAVICON_DATA_URI, mimeType: "image/png", sizes: [`${FAVICON_SIZE}x${FAVICON_SIZE}`] }],
  });

  // ===== account =====
  // A portal's owner can let other people use its connection, so it may end itself and nothing else of the person's.
  // What it is told instead matches /privacy, and test/two-people.mjs follows it.
  const portal = isPortal(ctx.props.client);
  const leaveFully = `To remove every app and the name this server keeps, say "disconnect from Hevy everywhere" in another app connected to this Hevy account (connect one at ${ctx.origin}/start if there is none), or ask ${operatorName(ctx.env)} to remove you.`;

  reg(
    server,
    ctx,
    "whoami",
    "Show which Hevy account is connected, which app is using it, and whether the app has Read only or Read + write access. Use this first when something looks wrong.",
    {},
    async () => ({
      hevy_account: ctx.props.name,
      connected_via: ctx.props.client,
      can_write: ctx.props.canWrite,
      note: ctx.props.canWrite
        ? `${ctx.props.client} can log workouts and create routines, folders, custom exercises, and body measurements. Hevy has no undo. Editing a workout replaces the saved version.`
        : portal
          ? "Read only, as every connection through a Cloudflare MCP portal is."
          : `Read only. To let ${ctx.props.client} add or edit, remove the Hevy connection, add it again, and choose "Read + write": ${ctx.origin}/start`,
    }),
  );

  reg(
    server,
    ctx,
    "disconnect",
    portal
      ? `Disconnect this Cloudflare MCP portal from Hevy. It can end only its own connection. ${leaveFully} Ask the person before doing this.`
      : "Disconnect this app from Hevy. Revokes this connection only; other apps connected to the same Hevy account keep working. Pass connection_id (from list_connections) to disconnect a different connection, or everywhere=true to disconnect every app connected to this Hevy account and delete every stored key for it. Ask the person before doing this.",
    {
      // A portal keeps both: left out of the schema they'd be dropped unread, and "everywhere" would end the portal alone and sound done.
      everywhere: z.boolean().optional().describe(portal ? "Leave out. Refused for a portal." : "true: disconnect every app connected to this Hevy account and delete every stored key for it. Default: only this app."),
      connection_id: z.string().optional().describe(portal ? "Leave out. A portal can end only its own connection." : "A connection id from list_connections, to disconnect that connection instead of this one."),
    },
    async ({ everywhere, connection_id }) => {
      const userId = ctx.props.hevyUserId;
      try {
        return await disconnectImpl({ everywhere, connection_id, userId });
      } catch (e) {
        log("tool.unexpected_error", { userId, tool: "disconnect", error: String(e) });
        return errorResult(
          "This connection may not have been fully removed. Try again; if it keeps failing, remove the connector in your app and revoke the key on Hevy's Developer page: https://hevy.com/settings?developer",
        );
      }
    },
  );

  async function disconnectImpl({ everywhere, connection_id, userId }: { everywhere?: boolean; connection_id?: string; userId: string }) {
    {
      if (portal && (everywhere || (connection_id && connection_id !== ctx.grant?.id))) {
        return errorResult(
          `A Cloudflare MCP portal can end only its own connection, so nothing was changed. To end one other app's, ask in that app. ${leaveFully} ` +
            "Revoking the key on Hevy's Developer page stops every app at once, but the name stays here for up to a year: https://hevy.com/settings?developer",
        );
      }
      if (everywhere) {
        const { revoked, keysForgotten } = await forgetPerson(ctx.env, userId, ctx.grant);
        log("user.disconnected", { userId, revoked: revoked.length, keysForgotten, scope: "everywhere" });
        const inviteNote = ctx.env.MCP_INVITE_CODE ? " You will need an invite link to reconnect." : "";
        return `Disconnected everywhere. Removed ${revoked.length} app connection(s). This server deleted every stored key for this Hevy account and forgot it.${inviteNote} To stop the key everywhere, also revoke it on Hevy's Developer page: https://hevy.com/settings?developer. Reconnect anytime: ${ctx.origin}/start`;
      }
      if (connection_id && connection_id !== ctx.grant?.id) {
        // Grant records are keyed by this person's user id, so an id copied
        // from someone else's list cannot reach their connection.
        if ((await ctx.env.OAUTH_KV.get(`grant:${userId}:${connection_id}`)) === null) {
          return errorResult("No connection with that id on this Hevy account. Run list_connections and use one of its connection ids.");
        }
        await revokeConnection(ctx.env, userId, connection_id);
        log("user.disconnected", { userId, scope: "other", client: ctx.props.client });
        return `Disconnected connection …${connection_id.slice(-6)}. This app's own connection is untouched.`;
      }
      if (!ctx.grant) {
        // Fail closed: a destructive action must not widen on its own.
        return errorResult(`This connection could not be matched to one app, so nothing was changed. ${portal ? leaveFully : "Ask again with everywhere=true to remove every app on this Hevy account."}`);
      }
      // Its own token record goes by key, which is what makes THIS bearer stop
      // working at the origin at once. The edge cache can still honour the old
      // token for up to a minute.
      await revokeConnection(ctx.env, userId, ctx.grant.id, ctx.grant.tokenKey);
      log("user.disconnected", { userId, scope: "app", client: ctx.props.client });
      if (portal) return `Disconnected this portal and deleted its copy of the key. The name stays here for up to a year. ${leaveFully}`;
      return `Disconnected this app. Other apps connected to the same Hevy account keep working; ask to "disconnect from Hevy everywhere" to remove them all. Reconnect anytime: ${ctx.origin}/start`;
    }
  }

  reg(
    server,
    ctx,
    "list_connections",
    "List every app connected to this Hevy account on this server: the app, read or read + write, when it connected, and its connection id. Reconnecting an app adds a connection and leaves the older one until it expires (a year) or is disconnected. A connection made in the last minute may not show yet.",
    {},
    async () => {
      const connections: { connection_id: string; app: string; access: string; connected_at: string | null; this_app: boolean }[] = [];
      let cursor: string | undefined;
      do {
        const page = await ctx.env.OAUTH_PROVIDER.listUserGrants(ctx.props.hevyUserId, { cursor });
        for (const g of page.items) {
          const meta = (g.metadata ?? {}) as { client?: string; canWrite?: boolean; connectedAt?: string | number };
          const at = typeof meta.connectedAt === "number" ? new Date(meta.connectedAt * 1000).toISOString() : meta.connectedAt;
          connections.push({
            connection_id: g.id,
            app: meta.client ?? g.clientId,
            access: meta.canWrite ? "read + write" : "read only",
            connected_at: at ?? (g.createdAt ? new Date(g.createdAt * 1000).toISOString() : null),
            this_app: g.id === ctx.grant?.id,
          });
        }
        cursor = page.cursor;
      } while (cursor);
      connections.sort((a, b) => (b.connected_at ?? "").localeCompare(a.connected_at ?? ""));
      const note = portal
        ? `This portal can end only its own connection. ${leaveFully}`
        : "To remove one: disconnect with its connection_id. To remove all and forget the stored key: disconnect with everywhere=true.";
      return { connections, note };
    },
  );

  // ===== reads =====
  reg(server, ctx, "get_user_info", "Get the authenticated Hevy user's basic info.", {}, (_a, hevy) =>
    hevy.getUserInfo(),
  );

  reg(
    server,
    ctx,
    "get_workout_count",
    "Get the total number of workouts on the account.",
    {},
    (_a, hevy) => hevy.getWorkoutCount(),
  );

  reg(
    server,
    ctx,
    "get_workouts",
    "List workouts, newest first, paginated. Each workout includes its exercises and sets (weight_kg, reps, rpe, etc.).",
    { page, pageSize },
    ({ page, pageSize }, hevy) => hevy.getWorkouts({ page: page ?? 1, pageSize: pageSize ?? 5 }),
  );

  reg(
    server,
    ctx,
    "get_workout",
    "Get a single workout by its id, with full exercise and set detail.",
    { workoutId: z.string().describe("The workout id (UUID).") },
    ({ workoutId }, hevy) => hevy.getWorkout(workoutId),
  );

  reg(
    server,
    ctx,
    "get_routines",
    "List saved routines (workout templates), paginated.",
    { page, pageSize },
    ({ page, pageSize }, hevy) => hevy.getRoutines({ page: page ?? 1, pageSize: pageSize ?? 5 }),
  );

  reg(
    server,
    ctx,
    "get_routine",
    "Get a single routine by its id.",
    { routineId: z.string().describe("The routine id (UUID).") },
    ({ routineId }, hevy) => hevy.getRoutine(routineId),
  );

  reg(
    server,
    ctx,
    "get_routine_folder",
    "Get a single routine folder by its id.",
    { folderId: z.coerce.number().int().describe("The folder id (a number, from get_routine_folders or a routine's folder_id).") },
    ({ folderId }, hevy) => hevy.getRoutineFolder(folderId),
  );

  reg(
    server,
    ctx,
    "get_exercise_template",
    "Get one exercise template by its id: name, type, equipment, muscle groups, and whether it is custom.",
    { exerciseTemplateId: z.string().describe("Exercise template id, from search_exercise_templates or a workout's exercises.") },
    ({ exerciseTemplateId }, hevy) => hevy.getExerciseTemplate(exerciseTemplateId),
  );

  reg(
    server,
    ctx,
    "get_routine_folders",
    "List routine folders (used to organize routines), paginated.",
    { page, pageSize },
    ({ page, pageSize }, hevy) => hevy.getRoutineFolders({ page: page ?? 1, pageSize: pageSize ?? 5 }),
  );

  reg(
    server,
    ctx,
    "search_exercise_templates",
    "Find exercise templates by name (case-insensitive), across the person's whole library. Returns { page, page_count, total, exercise_templates }; each match carries its exercise_template_id, the id you need to log a workout or build a routine. When page_count is more than 1, ask for the next `page` before deciding an exercise doesn't exist. Omit `query` to list every template, a page at a time.",
    {
      query: z.string().optional().describe('Substring of the exercise title, e.g. "bench".'),
      limit: z.number().int().min(1).max(100).optional().describe("Results per page (default 20, max 100)."),
      page,
    },
    ({ query, limit, page }, hevy) => hevy.searchExerciseTemplates({ query, limit, page }),
  );

  reg(
    server,
    ctx,
    "get_exercise_history",
    "Get the logged history for one exercise (progress over time). Defaults to the last 12 months and at most 200 most-recent entries; pass start_date/end_date to move the window.",
    {
      exerciseTemplateId: z
        .string()
        .describe("Exercise template id, from search_exercise_templates."),
      start_date: z.string().optional().describe("ISO 8601 date-time, e.g. 2026-01-01T00:00:00Z. Default: 12 months ago."),
      end_date: z.string().optional().describe("ISO 8601 date-time. Default: now."),
    },
    async ({ exerciseTemplateId, start_date, end_date }, hevy) => {
      const start = start_date ?? new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString();
      const data = await hevy.getExerciseHistory(exerciseTemplateId, { start_date: start, end_date });
      const history: unknown[] = Array.isArray(data?.exercise_history) ? data.exercise_history : [];
      const cap = 200;
      if (history.length <= cap) return { ...data, window: { start_date: start, end_date: end_date ?? "now" } };
      return {
        ...data,
        exercise_history: history.slice(-cap),
        window: { start_date: start, end_date: end_date ?? "now" },
        note: `${history.length} entries in this window; showing the most recent ${cap}. Narrow start_date/end_date for the rest.`,
      };
    },
  );

  reg(
    server,
    ctx,
    "get_workout_events",
    'List workout changes (updated or deleted) since a date, newest first, so a cached copy of someone\'s workouts can be brought up to date without re-reading every page. Each event is { type: "updated", workout } or { type: "deleted", id, deleted_at }.',
    {
      since: z.string().optional().describe("ISO 8601 date-time, e.g. 2026-08-01T00:00:00Z. Default 1970-01-01T00:00:00Z, which lists every workout as an 'updated' event."),
      page,
      pageSize: z.number().int().min(1).max(10).optional().describe("Events per page (default 5, max 10)."),
    },
    // Hevy's spec says `since` defaults to 1970, but the live endpoint answers
    // an omitted `since` with `{ workouts: [] }` and no events at all
    // (checked with a real key 2026-09-02), so the default is sent explicitly.
    ({ since, page, pageSize }, hevy) => hevy.getWorkoutEvents({ since: since ?? "1970-01-01T00:00:00Z", page: page ?? 1, pageSize: pageSize ?? 5 }),
  );

  reg(
    server,
    ctx,
    "get_body_measurements",
    "List body-measurement entries (weight, body fat, circumferences), paginated.",
    { page, pageSize },
    ({ page, pageSize }, hevy) => hevy.getBodyMeasurements({ page: page ?? 1, pageSize: pageSize ?? 10 }),
  );

  reg(
    server,
    ctx,
    "get_body_measurement",
    "Get the body-measurement entry for one date (YYYY-MM-DD).",
    { date: z.string().describe("YYYY-MM-DD") },
    ({ date }, hevy) => hevy.getBodyMeasurement(date),
  );

  if (!ctx.props.canWrite) return server;

  // ===== writes (only when the person opted in at connect time) =====
  reg(
    server,
    ctx,
    "create_workout",
    "Log a completed workout. Times are ISO 8601 (e.g. 2026-06-03T18:00:00Z). Each exercise needs an exercise_template_id (from search_exercise_templates) and its sets.",
    {
      title: z.string(),
      description: z.string().nullable().optional(),
      start_time: z.string().describe("ISO 8601 start time."),
      end_time: z.string().describe("ISO 8601 end time."),
      is_private: z.boolean().optional(),
      exercises: z.array(workoutExercise),
    },
    (w, hevy) => hevy.createWorkout(w),
  );

  // The same log, but it can only ever be private: there is no is_private to
  // pass, and the handler sets it after the caller's fields, so nothing sent
  // here can make it public. For an operator who lets an assistant log
  // workouts but not post to the person's followers: allow this tool and deny
  // create_workout and update_workout (a tool-permission rule sees a tool's
  // name, not whether an optional flag was set).
  reg(
    server,
    ctx,
    "create_private_workout",
    "Log a completed workout that only the account owner can see: it is always saved as private and never shown to followers or in the feed. Same fields as create_workout, without is_private. To make it public later, the person changes it in the Hevy app.",
    {
      title: z.string(),
      description: z.string().nullable().optional(),
      start_time: z.string().describe("ISO 8601 start time."),
      end_time: z.string().describe("ISO 8601 end time."),
      exercises: z.array(workoutExercise),
    },
    (w, hevy) => hevy.createWorkout({ ...w, is_private: true }),
  );

  reg(
    server,
    ctx,
    "update_workout",
    "Replace an existing workout's contents (full overwrite of the provided fields). Hevy has no undo: sets you leave out are gone. Read the workout first and send everything you want kept.",
    {
      workoutId: z.string(),
      title: z.string(),
      description: z.string().nullable().optional(),
      start_time: z.string(),
      end_time: z.string(),
      is_private: z.boolean().optional(),
      exercises: z.array(workoutExercise),
    },
    ({ workoutId, ...workout }, hevy) => hevy.updateWorkout(workoutId, workout),
  );

  reg(
    server,
    ctx,
    "create_routine",
    "Create a saved routine (workout template). Pass folder_id to file it, or omit/null for the default folder.",
    {
      title: z.string(),
      folder_id: z.number().nullable().optional(),
      notes: z.string().optional(),
      exercises: z.array(routineExercise),
    },
    (r, hevy) => hevy.createRoutine(forHevyRoutine(r)),
  );

  reg(
    server,
    ctx,
    "update_routine",
    "Replace an existing routine's contents: title, folder, notes, exercises and their sets. Hevy has no undo and no partial update, so exercises you leave out are gone. Read the routine with get_routine first and send back everything you want kept. Hevy's read does NOT include the routine's own notes, so `notes` is required here: pass the notes to keep (ask the person if you do not have them) or null to clear them.",
    {
      routineId: z.string().describe("The routine id (UUID)."),
      title: z.string(),
      folder_id: z.number().nullable().optional().describe("Folder id, or null for the default 'My Routines' folder."),
      notes: z.string().nullable().describe("The routine's notes. Required: get_routine does not return them, so send the notes to keep, or null to clear them."),
      exercises: z.array(routineExercise),
    },
    ({ routineId, ...routine }, hevy) => hevy.updateRoutine(routineId, forHevyRoutine(routine)),
  );

  reg(
    server,
    ctx,
    "create_routine_folder",
    "Create a new routine folder (inserted at the top; existing folders shift down).",
    { title: z.string() },
    ({ title }, hevy) => hevy.createRoutineFolder(title),
  );

  reg(
    server,
    ctx,
    "create_exercise_template",
    "Create a custom exercise template; returns its { id }. Hevy checks exercise_type / equipment_category / muscle_group against the values listed on each. Search the library first: Hevy allows two templates with the same title, and this connector can't delete one (the person removes a copy in the Hevy app).",
    {
      title: z.string(),
      exercise_type: z
        .string()
        .describe('One of: "weight_reps", "reps_only", "bodyweight_reps", "bodyweight_assisted_reps", "duration", "weight_duration", "distance_duration", "short_distance_weight".'),
      equipment_category: z
        .string()
        .describe('One of: "none" (bodyweight), "barbell", "dumbbell", "kettlebell", "machine" (cables too), "plate", "resistance_band", "suspension", "other".'),
      muscle_group: z
        .string()
        .describe('Primary muscle, one of: "abdominals", "shoulders", "biceps", "triceps", "forearms", "quadriceps", "hamstrings", "calves", "glutes", "abductors", "adductors", "lats", "upper_back", "traps", "lower_back", "chest", "cardio", "neck", "full_body", "other".'),
      other_muscles: z.array(z.string()).optional().describe("Secondary muscles, from the same list as muscle_group."),
    },
    (e, hevy) => hevy.createExerciseTemplate(e),
  );

  const cm = (what: string) => z.number().nullable().optional().describe(`${what}, in centimetres.`);
  // Hevy returns these seven without the unit suffix (get_body_measurement),
  // so both spellings are accepted; the suffixed one wins when both are sent.
  const alias = (of: string) => z.number().nullable().optional().describe(`Same as ${of}; the name Hevy uses when it returns a measurement.`);
  reg(
    server,
    ctx,
    "create_body_measurement",
    "Record a body measurement for a date (YYYY-MM-DD). Weights in kg, circumferences in centimetres. One entry per date — fails with 409 if the date already exists.",
    {
      date: z.string().describe("YYYY-MM-DD"),
      weight_kg: z.number().nullable().optional().describe("Body weight, in kilograms."),
      lean_mass_kg: z.number().nullable().optional().describe("Lean mass, in kilograms."),
      fat_percent: z.number().nullable().optional().describe("Body fat, percent."),
      neck_cm: cm("Neck"),
      shoulder_cm: cm("Shoulders"),
      chest_cm: cm("Chest"),
      left_bicep_cm: cm("Left bicep"),
      right_bicep_cm: cm("Right bicep"),
      left_forearm_cm: cm("Left forearm"),
      right_forearm_cm: cm("Right forearm"),
      abdomen_cm: cm("Abdomen"),
      waist_cm: cm("Waist"),
      hips_cm: cm("Hips"),
      left_thigh_cm: cm("Left thigh"),
      right_thigh_cm: cm("Right thigh"),
      left_calf_cm: cm("Left calf"),
      right_calf_cm: cm("Right calf"),
      abdomen: alias("abdomen_cm"),
      waist: alias("waist_cm"),
      hips: alias("hips_cm"),
      left_thigh: alias("left_thigh_cm"),
      right_thigh: alias("right_thigh_cm"),
      left_calf: alias("left_calf_cm"),
      right_calf: alias("right_calf_cm"),
    },
    ({ abdomen_cm, abdomen, waist_cm, waist, hips_cm, hips, left_thigh_cm, left_thigh, right_thigh_cm, right_thigh, left_calf_cm, left_calf, right_calf_cm, right_calf, ...rest }, hevy) =>
      // Hevy's wire format leaves these seven unsuffixed; the model-facing names carry the unit.
      hevy.createBodyMeasurement({
        ...rest,
        abdomen: abdomen_cm ?? abdomen,
        waist: waist_cm ?? waist,
        hips: hips_cm ?? hips,
        left_thigh: left_thigh_cm ?? left_thigh,
        right_thigh: right_thigh_cm ?? right_thigh,
        left_calf: left_calf_cm ?? left_calf,
        right_calf: right_calf_cm ?? right_calf,
      }),
  );

  reg(
    server,
    ctx,
    "update_body_measurement",
    "Overwrite the body-measurement entry for a date (YYYY-MM-DD). Every field is replaced and fields you omit become empty, so read the entry first (get_body_measurement) and send back everything you want kept. Fails with 404 when no entry exists for that date; use create_body_measurement for a new date.",
    {
      date: z.string().describe("YYYY-MM-DD"),
      weight_kg: z.number().nullable().optional().describe("Body weight, in kilograms."),
      lean_mass_kg: z.number().nullable().optional().describe("Lean mass, in kilograms."),
      fat_percent: z.number().nullable().optional().describe("Body fat, percent."),
      neck_cm: cm("Neck"),
      shoulder_cm: cm("Shoulders"),
      chest_cm: cm("Chest"),
      left_bicep_cm: cm("Left bicep"),
      right_bicep_cm: cm("Right bicep"),
      left_forearm_cm: cm("Left forearm"),
      right_forearm_cm: cm("Right forearm"),
      abdomen_cm: cm("Abdomen"),
      waist_cm: cm("Waist"),
      hips_cm: cm("Hips"),
      left_thigh_cm: cm("Left thigh"),
      right_thigh_cm: cm("Right thigh"),
      left_calf_cm: cm("Left calf"),
      right_calf_cm: cm("Right calf"),
      abdomen: alias("abdomen_cm"),
      waist: alias("waist_cm"),
      hips: alias("hips_cm"),
      left_thigh: alias("left_thigh_cm"),
      right_thigh: alias("right_thigh_cm"),
      left_calf: alias("left_calf_cm"),
      right_calf: alias("right_calf_cm"),
    },
    ({ date, abdomen_cm, abdomen, waist_cm, waist, hips_cm, hips, left_thigh_cm, left_thigh, right_thigh_cm, right_thigh, left_calf_cm, left_calf, right_calf_cm, right_calf, ...rest }, hevy) =>
      // Hevy's wire format leaves these seven unsuffixed; the model-facing names carry the unit.
      hevy.updateBodyMeasurement(date, {
        ...rest,
        abdomen: abdomen_cm ?? abdomen,
        waist: waist_cm ?? waist,
        hips: hips_cm ?? hips,
        left_thigh: left_thigh_cm ?? left_thigh,
        right_thigh: right_thigh_cm ?? right_thigh,
        left_calf: left_calf_cm ?? left_calf,
        right_calf: right_calf_cm ?? right_calf,
      }),
  );

  return server;
}
