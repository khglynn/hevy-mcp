/**
 * Hevy MCP tools, built fresh for every request from the caller's own grant.
 *
 * Design notes:
 *  - `buildServer` runs once per HTTP request (stateless handler). The Hevy
 *    key comes from the decrypted OAuth props of the token on that request and
 *    is never stored anywhere else — there is no session object another user
 *    could reach and nothing at rest to clean up.
 *  - Write tools are registered only when the person ticked "let Claude add
 *    and edit" at connect time (`props.canWrite`).
 *  - Every handler is wrapped: Hevy errors come back as readable tool errors,
 *    and a Hevy 401 (dead key) revokes the person's grants so their client is
 *    forced back through OAuth instead of erroring forever.
 */

import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { FAVICON_DATA_URI, FAVICON_SIZE } from "./favicon";
import { type HevyAuth, HevyClient, HevyError, HevySignInError, validateHevyKey } from "./hevy";
import { type AppEnv, SIGNED_IN, deskOf, forgetPerson, hevyApi, leaveDesk, log, memberKeyFor, operatorName, revokeAllGrants, revokeOne, sha256Hex } from "./util";

/** A pasted key. Every connection made before signing in with Hevy existed is one of these, and goes on as it was. */
export const PROPS_VERSION = 3;
/** A sign-in with Hevy. A number of its own, so that code from before it (a rollback) answers 401 and the app asks to connect again. */
export const SIGN_IN_VERSION = 4;

/** What every grant carries. Anything else is treated as unauthenticated. */
interface CommonProps {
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
/** Someone who pasted a key: the key is in here and nowhere else. */
export interface KeyProps extends CommonProps {
  v: typeof PROPS_VERSION;
  hevyApiKey: string;
  /** Non-secret fingerprint of the key; also in grant metadata so a dead key revokes only its own grants. */
  keyFingerprint: string;
}
/** Someone who signed in with Hevy: the sign-in is on their desk (src/desk.ts), and this is this app's link to it. */
export interface SignInProps extends CommonProps {
  v: typeof SIGN_IN_VERSION;
  link: { id: string; secret: string };
  /** They said yes, in so many words, to body measurements. */
  measures: boolean;
}
export type HevyProps = KeyProps | SignInProps;

export function isHevyProps(p: unknown): p is HevyProps {
  if (!p || typeof p !== "object") return false;
  const o = p as Record<string, unknown>;
  if (typeof o.hevyUserId !== "string" || o.hevyUserId.length === 0 || typeof o.canWrite !== "boolean") return false;
  if (o.v === PROPS_VERSION) return typeof o.hevyApiKey === "string" && o.hevyApiKey.length > 0 && typeof o.keyFingerprint === "string";
  const link = o.link as { id?: unknown; secret?: unknown } | undefined;
  return o.v === SIGN_IN_VERSION && typeof link?.id === "string" && typeof link.secret === "string" && typeof o.measures === "boolean";
}
export const isSignIn = (p: HevyProps): p is SignInProps => p.v === SIGN_IN_VERSION;

/** What the client sends Hevy: the key, or tokens asked of the desk, which decides on every call what this link may do. */
function authFor({ env, props }: ToolContext): HevyAuth {
  if (!isSignIn(props)) return props.hevyApiKey;
  return {
    async token({ write, path }, refused) {
      const link = { id: props.link.id, hash: await sha256Hex(props.link.secret) };
      const r = await deskOf(env, props.hevyUserId).token(link, { write, measures: path.startsWith("/body_measurements"), refused });
      if ("access" in r) return r.access;
      throw new HevySignInError(r.no);
    },
  };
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

/**
 * Turn a failure into something a person can act on. The 401 branch is the
 * one that matters: Hevy rejected the key, so the grant is revoked here and
 * the client's next request gets an HTTP 401, which is what makes Claude
 * re-run OAuth. Without that, a revoked key means a connector that looks
 * healthy and errors forever.
 */
async function fail(e: unknown, ctx: ToolContext, isWrite: boolean) {
  const operator = operatorName(ctx.env);
  if (isSignIn(ctx.props)) {
    const said = await failSignedIn(e, ctx, ctx.props);
    if (said) return said;
  }
  if (e instanceof HevyError) {
    if (e.status === 401 && !isSignIn(ctx.props)) {
      // Confirm before tearing anything down: revoke only if the key itself is
      // rejected by Hevy's own user-info endpoint. A 401 from an odd path, a
      // gateway blip or a network error must not cost someone every connector.
      let confirmedDead = false;
      try {
        await validateHevyKey(ctx.props.hevyApiKey, hevyApi(ctx.env));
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
        revoked = await revokeAllGrants(ctx.env, ctx.props.hevyUserId, ctx.props.keyFingerprint);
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
      return errorResult(`Hevy is receiving too many requests. Your ${isSignIn(ctx.props) ? "connection" : "key"} is fine. Wait a minute, then try again.`);
    }
    if (e.status >= 500 || e.status === 0) {
      log("hevy.upstream_failure", { userId: ctx.props.hevyUserId, status: e.status, write: isWrite });
      return errorResult(
        isWrite
          ? "Hevy did not confirm whether it saved your change. Check the Hevy app before trying again so you do not make the change twice."
          : "Hevy didn't answer this time. Try again in a minute.",
      );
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
    log("hevy.network_failure", { userId: ctx.props.hevyUserId, write: isWrite });
    return errorResult(
      isWrite
        ? "Hevy did not confirm whether it saved your change. Check the Hevy app before trying again so you do not make the change twice."
        : "Hevy didn't answer this time. Try again in a minute.",
    );
  }
  log("tool.unexpected_error", { userId: ctx.props.hevyUserId, error: msg });
  return errorResult(`Something went wrong while using Hevy. Try once more. If it happens again, tell ${operator}.`);
}

/**
 * The answers that differ for someone who signed in with Hevy and has no key.
 * Null: the ones below fit as they are.
 */
async function failSignedIn(e: unknown, ctx: ToolContext, props: SignInProps) {
  const userId = props.hevyUserId;
  if (e instanceof HevySignInError) {
    log("signin.no_token", { userId, client: props.client, why: e.why });
    if (e.why === "gone") {
      // Cut off in Hevy's own settings, or disconnected from another app a moment
      // ago. Revoking is what makes the next request a 401 and the app ask again.
      // Every sign-in grant when the desk is empty; only this one when it isn't.
      if (ctx.grant) await revokeOne(ctx.env, userId, ctx.grant.id).catch((err) => log("signin.revoke_failed", { userId, error: String(err) }));
      return errorResult(`This app isn't connected to Hevy any more, so nothing was read or changed. To reconnect, choose Connect again in your app and sign in with Hevy: ${ctx.origin}/start`);
    }
    if (e.why === "read-only") return errorResult(`This connection is read only, so nothing was changed. To let ${props.client} add or edit, connect again and choose Read + write: ${ctx.origin}/start`);
    if (e.why === "measures") return errorResult(`This connection doesn't include body measurements, so none were read or changed. To include them, connect again and tick body measurements: ${ctx.origin}/start`);
    return errorResult("Hevy couldn't be reached just now, and nothing was changed. Try again in a minute.");
  }
  if (e instanceof HevyError && (e.status === 401 || e.status === 403)) {
    log("hevy.forbidden", { userId, status: e.status, signedIn: true });
    return errorResult("Hevy turned that request down, though this app is still connected. Nothing was changed. It may be a limit of a free Hevy account (4 routines, 7 custom exercises), or something in Hevy this connection isn't allowed to do.");
  }
  return null;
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
      const cache = { kv: ctx.env.OAUTH_KV, key: `tplcache:${ctx.props.hevyUserId}`, ttlSeconds: TEMPLATE_CACHE_TTL };
      const hevy = new HevyClient(authFor(ctx), cache, hevyApi(ctx.env));
      return ok(await handler(args, hevy));
    } catch (e) {
      return await fail(e, ctx, !readOnly);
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
  const signedIn = isSignIn(ctx.props);
  /** A key reaches everything. A sign-in reaches body measurements only for someone who said so. */
  const measures = !isSignIn(ctx.props) || ctx.props.measures;
  const server = new McpServer({
    name: "hevy-mcp",
    version: "0.3.0",
    title: "Hevy",
    icons: [{ src: FAVICON_DATA_URI, mimeType: "image/png", sizes: [`${FAVICON_SIZE}x${FAVICON_SIZE}`] }],
  });

  // ===== account =====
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
      ...(signedIn && { body_measurements: measures }),
      note: ctx.props.canWrite
        ? `${ctx.props.client} can log workouts and create routines, folders, custom exercises${measures ? ", and body measurements" : ""}. Hevy has no undo. Editing a workout replaces the saved version.`
        : `Read only. To let ${ctx.props.client} add or edit, remove the Hevy connection, add it again, and choose "Read + write": ${ctx.origin}/start`,
    }),
  );

  reg(
    server,
    ctx,
    "disconnect",
    "Disconnect this app from Hevy. Revokes this connection only; other apps connected to the same Hevy account keep working. Pass connection_id (from list_connections) to disconnect a different connection, or everywhere=true to disconnect every app connected to this Hevy account and delete every stored key for it. Ask the person before doing this.",
    {
      everywhere: z.boolean().optional().describe("true: disconnect every app connected to this Hevy account and delete every stored key for it. Default: only this app."),
      connection_id: z.string().optional().describe("A connection id from list_connections, to disconnect that connection instead of this one."),
    },
    async ({ everywhere, connection_id }) => {
      const userId = ctx.props.hevyUserId;
      try {
        return await disconnectImpl({ everywhere, connection_id, userId });
      } catch (e) {
        log("tool.unexpected_error", { userId, tool: "disconnect", error: String(e) });
        return errorResult(
          signedIn
            ? "This connection may not have been fully removed. Try again; if it keeps failing, disconnect it in Hevy: profile settings, Apps and AI plugins."
            : "This connection may not have been fully removed. Try again; if it keeps failing, remove the connector in your app and revoke the key on Hevy's Developer page: https://hevy.com/settings?developer",
        );
      }
    },
  );

  async function disconnectImpl({ everywhere, connection_id, userId }: { everywhere?: boolean; connection_id?: string; userId: string }) {
    {
      if (everywhere) {
        const { revoked, keysForgotten } = await forgetPerson(ctx.env, userId);
        log("user.disconnected", { userId, revoked, keysForgotten, scope: "everywhere" });
        const inviteNote = ctx.env.MCP_INVITE_CODE ? " You will need an invite link to reconnect." : "";
        if (signedIn) return `Disconnected everywhere. Removed ${revoked} app connection(s), and deleted the Hevy sign-in and any key stored for this account.${inviteNote} To take this server off Hevy's own list too: Hevy's profile settings, Apps and AI plugins. Reconnect anytime: ${ctx.origin}/start`;
        return `Disconnected everywhere. Removed ${revoked} app connection(s). This server deleted every stored key for this Hevy account and forgot it.${inviteNote} To stop the key everywhere, also revoke it on Hevy's Developer page: https://hevy.com/settings?developer. Reconnect anytime: ${ctx.origin}/start`;
      }
      if (connection_id && connection_id !== ctx.grant?.id) {
        // Grant records are keyed by this person's user id, so an id copied
        // from someone else's list cannot reach their connection.
        if ((await ctx.env.OAUTH_KV.get(`grant:${userId}:${connection_id}`)) === null) {
          return errorResult("No connection with that id on this Hevy account. Run list_connections and use one of its connection ids.");
        }
        await revokeOne(ctx.env, userId, connection_id);
        log("user.disconnected", { userId, scope: "other", client: ctx.props.client });
        return `Disconnected connection …${connection_id.slice(-6)}. This app's own connection is untouched.`;
      }
      if (!ctx.grant) {
        // Fail closed: a destructive action must not widen on its own.
        return errorResult("This connection could not be matched to one app, so nothing was changed. Ask again with everywhere=true to remove every app on this Hevy account.");
      }
      // The grant first: its refresh token lives inside it, and the provider
      // lists and deletes its access tokens (best effort). Then this call's
      // own token record by key, which is what makes THIS bearer stop working
      // at the origin at once. A failure between the two leaves the
      // security-relevant half done, since /mcp refuses tokens whose grant is
      // gone. The edge cache can still honour the old token for up to a minute.
      if (isSignIn(ctx.props)) await leaveDesk(ctx.env, userId, ctx.props.link.id);
      await ctx.env.OAUTH_PROVIDER.revokeGrant(ctx.grant.id, userId);
      await ctx.env.OAUTH_KV.delete(ctx.grant.tokenKey);
      log("user.disconnected", { userId, scope: "app", client: ctx.props.client });
      return `Disconnected this app. Other apps connected to the same Hevy account keep working; ask to "disconnect from Hevy everywhere" to remove them all. Reconnect anytime: ${ctx.origin}/start`;
    }
  }

  reg(
    server,
    ctx,
    "list_connections",
    "List every app connected to this Hevy account on this server: the app, read or read + write, when it connected, and its connection id (for disconnect). Reconnecting an app adds a connection and leaves the older one until it expires (a year) or is disconnected. A connection made in the last minute may not show yet.",
    {},
    async () => {
      const connections: { connection_id: string; app: string; access: string; connected_with: string; connected_at: string | null; this_app: boolean }[] = [];
      let cursor: string | undefined;
      do {
        const page = await ctx.env.OAUTH_PROVIDER.listUserGrants(ctx.props.hevyUserId, { cursor });
        for (const g of page.items) {
          const meta = (g.metadata ?? {}) as { client?: string; canWrite?: boolean; keyFingerprint?: string; connectedAt?: string | number };
          const at = typeof meta.connectedAt === "number" ? new Date(meta.connectedAt * 1000).toISOString() : meta.connectedAt;
          connections.push({
            connection_id: g.id,
            app: meta.client ?? g.clientId,
            access: meta.canWrite ? "read + write" : "read only",
            connected_with: meta.keyFingerprint === SIGNED_IN ? "sign-in with Hevy" : "a Hevy API key",
            connected_at: at ?? (g.createdAt ? new Date(g.createdAt * 1000).toISOString() : null),
            this_app: g.id === ctx.grant?.id,
          });
        }
        cursor = page.cursor;
      } while (cursor);
      connections.sort((a, b) => (b.connected_at ?? "").localeCompare(a.connected_at ?? ""));
      return { connections, note: "To remove one: disconnect with its connection_id. To remove all and forget the stored key: disconnect with everywhere=true." };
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

  if (measures) reg(
    server,
    ctx,
    "get_body_measurements",
    "List body-measurement entries (weight, body fat, circumferences), paginated.",
    { page, pageSize },
    ({ page, pageSize }, hevy) => hevy.getBodyMeasurements({ page: page ?? 1, pageSize: pageSize ?? 10 }),
  );

  if (measures) reg(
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
    "Create a custom exercise template. exercise_type / equipment_category / muscle_group are validated server-side by Hevy; an error response lists valid values if one is off.",
    {
      title: z.string(),
      exercise_type: z
        .string()
        .describe('Hevy CustomExerciseType, e.g. "weight_reps", "reps_only", "duration", "distance".'),
      equipment_category: z
        .string()
        .describe('e.g. "barbell", "dumbbell", "machine", "bodyweight", "cable", "other".'),
      muscle_group: z.string().describe('Primary muscle, e.g. "chest", "back", "legs", "biceps".'),
      other_muscles: z.array(z.string()).optional(),
    },
    (e, hevy) => hevy.createExerciseTemplate(e),
  );

  if (!measures) return server;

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
