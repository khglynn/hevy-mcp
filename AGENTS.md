# hevy-mcp — Agent Instructions

**Last verified:** 2026-12-22

A Cloudflare Worker MCP server wrapping the Hevy workout API, where every person connects with their own Hevy API key. Part of Kevin's `self-hosted-mcps` collection, a private repo of its own whose AGENTS.md has the shared pattern (not always the parent folder: on his Air the repos sit side by side). The 2026-09-01 rebuild is recorded in `claude-plans/2026-09-01-friends-multi-user-decision.md`.

## Architecture

`workers-oauth-provider` (0.10.3, pinned) wraps everything and owns `/token`, `/register`, token verification and revocation. Authenticated `/mcp` traffic reaches `src/index.ts`'s `api` handler with the grant's decrypted props on `ctx.props`; it builds a fresh `McpServer` per request via `createMcpHandler` from `agents/mcp/server` (`src/mcp.ts`). Everything else is the Hono app in `src/pages.ts`: `/start`, `/authorize`, `/approve`, `/privacy`, `/admin`.

- **Stateless per request, on purpose.** `McpAgent` (a Durable Object per session) was deprecated by the Agents SDK in 0.20.0 and, worse for a multi-user server, kept the Hevy key in DO storage addressed by a client-supplied session id. There is no DO now; the key exists only inside the encrypted grant and in memory during a request. Do not reintroduce per-session state.
- **Props shape is versioned.** `{ v: 3, hevyApiKey, keyFingerprint, hevyUserId, name, canWrite, client }` (`HevyProps` in `src/mcp.ts`). Anything else gets an HTTP 401 with `WWW-Authenticate` so the client re-runs OAuth. Bump `PROPS_VERSION` when the shape changes; every existing grant then self-heals through a reconnect instead of breaking silently.
- **userId** is `hevy_` + 32 hex of SHA-256 over Hevy's user id (`deriveUserId`). Never pass the raw id: the provider joins token strings and KV keys on `:`.
- **Client allowlist** lives in `src/clients.ts` and is enforced at `/authorize` and `/approve` (the gate that matters) and via `clientRegistrationCallback` at `/register`. Add a client there, nowhere else.
- **Invite gate is optional, and Kevin's deployment runs open** (decided 2026-09-01 after his first live test: the OAuth pop-up opened in a browser profile without the invite cookie and the field confused him; with bring-your-own-key there is no shared secret to protect, and a stranger connecting only reaches their own account). When `MCP_INVITE_CODE` is set the gate is enforced; when unset, the per-IP throttles are the brake. `/start?invite=…` stores it in the `hevy_invite` cookie (a year); `/authorize` shows the field unless the cookie holds the current code; someone reconnecting with a key they already connected with needs no invite. The cookie is a hint that can only help — a stale one is treated as absent, never as a wrong answer. Order of checks in `/approve`: throttle → known client → invite configured → key shape → invite, or a key this server has seen before (`memberkey:<hash>`) → Hevy → membership record. Hevy is asked about a key only behind the invite or a previously seen key, and failures count against the caller's IP, so `/approve` is never a free key-validation oracle. `disconnect` with `everywhere: true` and `/admin` → **Remove person** both call `forgetPerson`: the member record, the template cache, and every `memberkey:` hash pointing at that person, so on an invite-gated deployment they need the invite link again; the default per-app disconnect leaves all of that alone. `memberkey:` entries carry a 365-day TTL.
- **Dead keys.** A Hevy 401 inside a tool is re-checked against `GET /user/info` before any grant is revoked. Only a confirmed-dead key makes `fail()` in `src/mcp.ts` revoke the grants carrying it and return the reconnect message: this connection by id, then the rest through `revokeAllGrants` in `src/util.ts`, which filters `env.OAUTH_PROVIDER.listUserGrants` by `metadata.keyFingerprint`; so a client that already reconnected with a new key keeps working. `disconnect everywhere` and the admin **Remove person** share `forgetPerson` (every grant, the member record, every key hash pointing at the person, the template cache).
- **Ending a connection has one door, `revokeConnection()` in `src/util.ts`, and one question, `whyRefused()`.** Anything here that ends a connection goes through the first: `disconnect`, a dead key, `/admin`. (An app can also revoke its own at `/token`; the provider answers that itself, without the marker below.) It writes `tomb:<userId>:<grantId>`, then deletes the grant and its access tokens. The second is asked on every `/mcp` request and before every token refresh, because a KV list can miss a record made moments ago and the provider saves a grant at the end of a refresh without looking again: a deleted record alone doesn't settle it, the marker does. If a record is there though the connection is over, asking clears it, so the sealed key goes too. `forgetPerson` also writes `cutoff:<userId>`: every connection made before it is over, listed or not, and connecting again works. **A new way to end a connection goes through `revokeConnection()`.** (Same design as ynai-mcp and trakt-mcp.)
- **`disconnect` is per app** (since 2026-09-02). The API handler in `src/index.ts` reads the grant id off the bearer token itself (`userId:grantId:secret`, the provider's format) and hashes the token to the KV key of the record that authorised the call, so both go by key rather than by list. This came out of the Worker logs: the smoke test signs in with Kevin's real key and used to end with the old revoke-everything `disconnect`, so every test run logged Kevin out of claude.ai and Claude Code ("Authentication required to use this tool"). `everywhere: true` calls `forgetPerson`.
- **The key goes to `api.hevyapp.com` and nowhere else.** `src/hevy.ts` follows no redirect (the `api-key` header would go along) and masks the key in any error text it passes on.
- **Writes are opt-in** per grant (`canWrite`). Registering a different tool set per grant is only possible because the server is built per request.

## Library behaviors worth knowing

- `completeAuthorization` is called with `revokeExistingGrants: false`. The library default revokes the person's earlier grants for the same client id (and, for CIMD clients, the same redirect URI). Claude.ai is one CIMD client id for every claude.ai account, so with the default, connecting a second claude.ai account to the same Hevy key silently logged the first one out; the Worker logs on 2026-09-02 showed the shape (an `/mcp` 401, a `/token` refresh 400, then a fresh `/authorize`). Every connection is now its own grant and stale ones expire with their refresh token, which means reconnecting an app leaves the older connection (its refresh token and encrypted key) in place for up to a year; `list_connections` shows them, `disconnect` takes a `connection_id` or `everywhere: true`, and `/admin` sees every one (parallel reads, capped at 500 with a note).
- TTLs are set explicitly in `src/index.ts`: access 7d, refresh 365d, client registration 365d. The refresh clock does **not** slide: the grant's `expiresAt` is written once at code exchange (`dist/oauth-provider.js`, verified 2026-09-01), so a connection is a hard year and the copy says so. The library's own defaults changed in 0.5.0 (refresh 30d, registration 90d); never rely on them.
- `allowPlainPKCE: false`. Discovery must advertise `["S256"]` only.
- Revocation is KV-backed and therefore eventually consistent in production: token reads sit behind KV's ~60s edge cache, and `revokeExistingGrants` / `revokeAllGrants` enumerate with a KV list that can miss a grant written seconds earlier. Seen 2026-09-01: the smoke test's "re-auth revokes the earlier grant" check holds locally and not on production, so it is local-only. A stray grant expires with its year; a revoked token can answer for up to a minute at one edge.
- The same cache reaches `/token`: the code exchange reads the grant record (caching the pre-exchange copy at that colo) and then rewrites it with the refresh-token hash, so a refresh within about a minute of the exchange can be answered from the stale copy with `invalid_grant` "Invalid refresh token" (seen 2026-09-02, refreshes 2s and 5s after the exchange). Real clients refresh days later, so nobody hits it; the smoke test waits it out with `settles()`.
- The provider injects `env.OAUTH_PROVIDER` for both the pages app and the API handler.
- `GET /v1/routines` and `GET /v1/routines/{id}` do not return the routine's own `notes` (checked 2026-09-02), so a read-then-write through `update_routine` would silently clear them; the tool makes `notes` required so the caller has to supply them (the wkt notes workflow always has them).
- Hevy's read and write shapes differ in small ways that break "read it, edit it, send it back": routines come back with `supersets_id` but are written with `superset_id`, `rest_seconds` can arrive as a string, a `rep_range` can be one-sided, and body measurements come back with `abdomen`/`waist`/`hips`/`left_thigh`/`right_thigh`/`left_calf`/`right_calf` where the tools name them `*_cm`. The zod shapes accept both spellings and normalise before the call (`forHevyRoutine`, the `alias` fields).
- Hevy quirk: `GET /v1/workouts/events` without `since` answers `{ page, page_count, workouts: [] }`, no events at all, although the spec says `since` defaults to 1970 (checked with a real key 2026-09-02). `get_workout_events` always sends `since`. Ground-truth every new Hevy endpoint with one real call before trusting the spec's shape.
- `createMcpHandler` is given `allowedOriginHostnames: "*"`: agents 0.22.0 otherwise allowlists localhost only and 403s every request that carries an Origin header on the custom domain. `/mcp` is bearer-only and cookie-free, so Origin checks buy nothing there.

## Observability

Every notable event goes through `log()` in `src/util.ts` as one JSON line (`event`, redacted fields) into Workers Logs (`observability.enabled` in `wrangler.jsonc`; the Free plan keeps three days). Live: `npx wrangler tail`. Past hours, from the REST API with the personal Cloudflare token (this is how the 2026-09-02 logout was traced):

```bash
NOW=$(date +%s); curl -sS -X POST "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/observability/telemetry/query" \
  -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H "content-type: application/json" \
  --data "{\"queryId\":\"hevy\",\"timeframe\":{\"from\":$(( (NOW-6*3600)*1000 )),\"to\":$(( NOW*1000 ))},\"parameters\":{\"datasets\":[\"cloudflare-workers\"],\"filters\":[{\"key\":\"\$metadata.service\",\"operation\":\"eq\",\"value\":\"hevy-mcp\",\"type\":\"string\"}]},\"view\":\"events\",\"limit\":500}"
```

Each event carries the request (method, URL, status) under `$workers.event` and our log line under `$metadata.message`. There is no alerting: nothing pages anyone on a 5xx or a spike of 401s. The weekly canary (`.github/workflows/canary.yml`) is the only unattended check. If that ever matters, `@sentry/cloudflare` is the small step (one wrapper, one DSN secret).

## Secrets — never commit

`MCP_INVITE_CODE` (optional; unset on Kevin's deployment), `OWNER_TOKEN` (optional), `TIP_URL` (optional) and `OPERATOR_NAME` (optional; Kevin's name on the pages, set with `wrangler secret put` only so it survives deploys and stays out of the public repo — there is no `vars` entry) live in `.dev.vars` (gitignored, one `NAME=value` a line; the comment at the top of `wrangler.jsonc` says what each does) and in `wrangler secret put` for prod. `/admin` signs in by POST form and keeps an opaque session id (hashed in KV, one day, cookie scoped to `/admin`); login attempts are throttled by `ADMIN_RL` and logged as `admin.denied`. Pipe with `printf '%s'` or `tr -d '\n'` — a trailing newline breaks constant-time compares. The old `HEVY_API_KEY` and `MCP_PASSPHRASE` secrets are gone from the code since the 2026-09-01 rebuild; if `npx wrangler secret list` still shows either on the deployed Worker, delete it.

## Deploy = personal Cloudflare, qualified token

```bash
source ~/.env && export CLOUDFLARE_API_TOKEN="$CLOUDFLARE_API_TOKEN_PERSONAL" CLOUDFLARE_ACCOUNT_ID="$CLOUDFLARE_ACCOUNT_ID_PERSONAL"
npx wrangler whoami   # must show the personal account (not a Tecovas one) before any deploy
npx wrangler deploy
```

Never deploy this to a Tecovas account. `wrangler.jsonc` carries the custom domain `hevy.kevinhg.com` (the zone is on the personal account; deploy creates the DNS record) and the `v2` migration that deletes the old `HevyMCP` Durable Object class.

Nothing deploys on merge: there is no deploy workflow, so production moves only when someone runs `npx wrangler deploy` from main, and a merged change (Dependabot's self-merged updates included) waits for that.

**Changing the props shape:** bump `PROPS_VERSION` and deploy. Every older grant then answers 401 and its app reconnects; after `npx wrangler rollback` the newer ones do the same. Run the smoke test against production afterwards. The 2026-09-01 rebuild also emptied KV so every client signed in again at once: `node scripts/kv-snapshot-and-purge.mjs` snapshots to the gitignored `backups/`, and `--purge` then deletes every key, member records and client registrations included. A version bump doesn't need that.

## Brand assets

`assets/` holds the source HTML and rendered PNGs for the link-preview card (`/og.png`) and the icon (`/favicon.png`, `/apple-touch-icon.png`); the bytes are embedded as base64 in `src/og-image.ts` and `src/favicon.ts`. `assets/README.md` has the re-render recipe. Pages that people paste into chats (start, connect, privacy) pass a `ShareMeta` to `layout()`, which emits the `og:*` and `twitter:card` tags with an absolute image URL.

## Testing

`npm run test:unit` checks exercise search and exercise creation against a fake Hevy (no key, no wrangler; Node 22.18 or newer) and runs by itself before every `npm run test:smoke`, CI's included. `npm run test:smoke` against `wrangler dev` (more checks run locally with the invite configured than against production, which runs open; the run prints its count, and `test/smoke.mjs` has the list). **It signs in with the operator's real Hevy key, so it must only ever revoke the grants it created**: each of its two grants disconnects itself (per app) at the end and the run asserts the other survives. Never add a check that revokes by user id; until 2026-09-02 one did, and every run logged Kevin out of his live connections. With `HEVY_API_KEY` it walks the whole path: DCR, `/authorize`, `/approve`, code exchange, refresh, MCP `initialize`, `tools/list` for both grant kinds, a real Hevy read, and revocation; admin runs whenever `OWNER_TOKEN` is set. CI runs the unauthenticated subset on push (it prints the count). A weekly canary hits production discovery and the 401 via the repo variable `CANARY_BASE`; GitHub silently disables scheduled workflows after 60 days without a commit, so re-enable it from the Actions tab (or `workflow_dispatch`) when the repo has been quiet.

`wrangler kv key list` returned `[]` for the live namespace while the REST API showed keys (2026-09-01). Inventory KV through the API.

`npm run test:two-people` is two made-up people on one server, trying to reach each other's account: swapped ids, replayed sign-ins, both at once, disconnecting, and a search for keys in every answer, log line and stored record. It needs no key and no network, takes seconds, and runs by itself after every `npm run test:smoke`, CI's included. `test/two-people-core.mjs` is the same file in ynai-mcp and trakt-mcp: change it in all three.

## Icon

Claude renders a connector's icon from the parent domain's site icon, not from anything the server declares (the collection's LESSONS.md, 2026-08-10). The custom domain `hevy.kevinhg.com` is what gives the connector Kevin's mark. `logo_uri` injection and `serverInfo.icons` stay in place at near-zero cost.

## Hevy API realities (baked into hevy.ts)

Hevy's docs moved to https://developers.hevy.com, spec at `/openapi.json` (read 2026-12-22). Hevy also has its own OAuth sign-in for apps now, which needs Hevy's review but no Pro plan from the people connecting; this server still takes a pasted key.

- Base `https://api.hevyapp.com/v1`, header `api-key` (a UUID). **Requires Hevy Pro.** `GET /user/info` returns `{ data: { id, name, url } }`; a bad key is a 401 with body `InvalidApiKey`.
- `pageSize` max 10 everywhere except `exercise_templates` and `pinned_notes` (100; this server doesn't call the second). The template list is read to Hevy's own `page_count` (one request per 100; until 2026-11-12 it stopped at 600 and a bigger library lost the rest silently), cached per user in KV (`tplcache:<userId>`, 6h, stored as `{ v, templates, complete }`) and dropped when a custom template is created. `search_exercise_templates` answers `{ page, page_count, total, exercise_templates }`, so listing a library is `limit: 100` and a walk through the pages.
- `POST /exercise_templates` answers the new id as bare text (`ab09c224-…`), not the spec's `{"id": …}` (seen in the Worker's logs 2026-12-13/14). So a write's non-JSON 2xx body comes back as text, and `createExerciseTemplate` returns `{ id }`; reads still must be JSON.
- Rate limits are published (https://developers.hevy.com/rate-limits): 1,000 requests per 5 minutes per IP address, shared by everyone on this server and perhaps by other Cloudflare Workers, plus lower per-account limits on writes (`PUT /routines/{id}` is 20 per 5 minutes). Over one, Hevy answers 429 with an empty body and no `Retry-After` until the window ends, so the client's backoff (about 3 seconds in all) can't wait it out and the tool reports the limit.
- Only pinned notes can be deleted; nothing else has a DELETE. Routine folders have no update; body-measurement PUT is a full overwrite. Routine reads omit `rep_range` (though the spec lists it) and `rpe`; workout reads carry `rpe`.
- An exercise's `notes` is deprecated for `pinned_notes`, a list. This server still writes `notes`, which by Hevy's spec is saved as a single note, so expect an `update_routine` on an exercise with several pinned notes to leave it with one.

## ChatGPT caveat

Per OpenAI's help article "Connecting custom MCP servers in ChatGPT" (checked 2026-12-22): Business, Enterprise and Edu get custom MCP servers, writes included, on the web only. It names no personal plan, and no longer mentions the read-only access Pro had. Not a server bug — don't try to "fix" it server-side, and don't promise ChatGPT to a non-developer. Discovery advertises `offline_access` (`scopesSupported`) because OpenAI keys refresh on it.
