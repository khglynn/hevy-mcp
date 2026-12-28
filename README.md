# hevy-mcp

A remote MCP server for the [Hevy](https://hevy.com) workout app that anyone can connect to with **their own Hevy API key**. Runs on Cloudflare Workers, speaks real OAuth 2.1 (so Claude, ChatGPT, Claude Code and Cursor all accept it, and it should work with Cloudflare's MCP portals, though none has connected yet), and holds each person's key encrypted inside their own OAuth grant, plus their Hevy display name so the operator can see who is connected.

Two ways to use it: connect to an instance someone runs for you, or deploy your own in about ten minutes.

## Connect (you were sent a link)

Use a computer for setup. You need Hevy Pro.

1. Open the link you were sent. It shows the connection address with a Copy button.
2. On Hevy's website, go to Settings → Developer. Copy the API key next to Revoke. The key stays there until you revoke it.
3. On the page, select **Add to Claude**. Claude opens with the name and address filled in; check them, keep the sign-in settings it suggests, and continue. To add it by hand instead, go to **Customize → Connectors → + → Add custom connector**, paste the address, and name it Hevy.
4. Claude opens the connection page. Paste your Hevy key, choose **Read only** or **Read + write**, and select **Connect**.
5. You go straight back to Claude, which finishes the connection and shows it as connected.

On Team or Enterprise, an Owner must first add the connector under **Organization settings → Connectors**. You can then select **Connect**.

Choose **Read only** if you only want Claude to view workouts, routines, and measurements. Choose **Read + write** if you also want it to log workouts and build routines. Hevy has no undo: editing a saved workout replaces what was there.

You must set this up on a computer. After that, you can use the connection on your phone. Using ChatGPT, Claude Code, or Cursor? Add the same address in that app.

To leave, tell your assistant **"disconnect from Hevy"**. That removes the connection for the app you said it in; other apps you connected keep working. Say **"disconnect from Hevy everywhere"** to remove every app, the stored key and your name. A Cloudflare MCP portal can remove only its own connection, so say it in another app you connected (connect one first if the portal is all you have), or ask whoever runs the server to remove you. You can also revoke the key on Hevy's Developer page. Revoking it makes every stored copy stop working immediately; this server clears its copy the next time an app tries to use it, and your name stays for up to a year. See [PRIVACY.md](./PRIVACY.md) for what is stored and for how long.

## Deploy your own

Prerequisites: a free Cloudflare account, Node 22 or newer (wrangler 4.x requires it), and `npx wrangler login` done.

```bash
git clone https://github.com/khglynn/hevy-mcp && cd hevy-mcp
npm install
npx wrangler kv namespace create OAUTH_KV     # paste the id into wrangler.jsonc
# edit wrangler.jsonc: your KV id; change or delete the custom-domain "routes"
# line; give the three rate-limit "namespace_id"s fresh integers — a reused id
# shares its counter with another Worker in your account
OWNER=$(openssl rand -hex 16); echo "owner token: $OWNER"
printf '%s' "$OWNER" | npx wrangler secret put OWNER_TOKEN        # optional, unlocks /admin
printf '%s' "Your Name" | npx wrangler secret put OPERATOR_NAME   # named on the connect + privacy pages
printf '%s' "https://buymeacoffee.com/you" | npx wrangler secret put TIP_URL   # optional tip link on two pages
npx wrangler deploy
```

Write the owner token down now — Cloudflare will not show it again.

**Open or invite-only.** Out of the box anyone who has the address can connect their own Hevy account (they only ever reach their own data; per-IP throttles are the brake). To require an invite instead, set `MCP_INVITE_CODE` (`openssl rand -hex 16 | tr -d '\n' | npx wrangler secret put MCP_INVITE_CODE`) and send people `https://<your-host>/start?invite=<code>`; the link saves the invite in their browser and the connect page asks for it only when that browser lacks it. The trade: an OAuth pop-up that opens in a different browser profile will ask for the code, which is exactly the confusion that made the maintainer's own deployment run open.

**Set your name.** The connect and privacy pages tell people who is holding their key ("a server run by …"). Until `OPERATOR_NAME` is set they say "the person who runs this server". It is set as a secret only so it survives deploys and stays out of the repo.

**Your icon.** `src/favicon.ts` holds two PNGs as base64 strings; replace both with your own (`base64 < icon.png | tr -d '\n'`). `FAVICON_PNG_B64` (256×256, see-through round the mark) is the browser-tab icon, the OAuth `logo_uri`, and the MCP server icon. `TOUCH_PNG_B64` (180×180, solid to the edges) is the iPhone home screen icon. Leave them and you ship someone else's mark.

Then send people `https://<your-host>/start`.

`/admin` (sign in with the owner token) shows who is connected (name, app, access, since when), with **Disconnect app** for one app and **Remove person** to disconnect everything they hold and forget them.

Optional: set the repository variable `CANARY_BASE` to your origin for the weekly uptime check in `.github/workflows/canary.yml`, or delete that file.

Local development:

```bash
printf 'OWNER_TOKEN=local\nMCP_INVITE_CODE=local\n' > .dev.vars   # all optional; wrangler.jsonc's top comment lists them
npm run dev                      # http://localhost:8787
npm run type-check
INVITE=<value from .dev.vars> OWNER_TOKEN=<value> HEVY_API_KEY=<your key> npm run test:smoke
```

The smoke test (it prints how many checks it ran) covers, against the dev server, a full OAuth code exchange, a token refresh, MCP `initialize`, `tools/list` for read-only and write grants, one real Hevy call, and revocation. Without `HEVY_API_KEY` it stops after the unauthenticated checks (the count it prints), which is what CI runs on every push.

`npm run test:two-people` runs after it, or by itself: two made-up people on one server, neither able to reach the other. No key needed.

## How it works

```
Claude ──OAuth──▶ /authorize (paste Hevy key, choose read-only or write)
                   └─ key validated against Hevy → stored ENCRYPTED in the grant
Claude ──token──▶ /mcp ──▶ fresh McpServer per request ──▶ api.hevyapp.com
```

- **Per request, no sessions.** `createMcpHandler` (Cloudflare Agents SDK) builds a new server on every call from the token's decrypted props. Nothing is written to Durable Object storage; there is no session another user could reach.
- **The key is the credential.** `@cloudflare/workers-oauth-provider` encrypts grant props with the access token as key material. A stored grant is unreadable without a live token.
- **Only known clients get the key form.** Redirect URIs are allowlisted (claude.ai, claude.com, chatgpt.com, loopback for Claude Code, Cursor, Cloudflare's portal callback) at `/authorize` and at `/register`. Anything else sees a refusal, not a key field.
- **Throttled, and optionally gated.** Failed connection attempts are counted per IP and rate-limited; with `MCP_INVITE_CODE` set, a key reaches Hevy for validation only when the caller holds the invite or presents a key this server has seen before.
- **A dead key heals itself.** If Hevy answers 401 to a tool call, the server revokes the grants using that key and explains; the client's next request gets HTTP 401 and re-runs OAuth.
- **Tokens:** 7-day access, refreshed silently; the connection itself lasts a year from the day of connecting (the refresh clock does not slide), then the person pastes their key again. S256 PKCE only.
- **Writes are per connection.** The write tools exist only on grants where the person chose **Read + write**, and never on one made for a Cloudflare MCP portal: anyone can run a portal, and its owner can let others use the one connection, so the connect page says that and offers reading only.

## Tools

| | Tool | Notes |
|---|---|---|
| account | `whoami`, `list_connections` | Which Hevy account, which client, read or write; every connection on the account with its id |
| account | `disconnect` | Revokes this app's connection; `connection_id` picks another one from the list; `everywhere: true` revokes every app connected to this Hevy account and forgets every key it stored, and the name. Through a Cloudflare MCP portal it ends that connection and no other |
| write | `create_body_measurement` | Weights in kg, circumferences in centimetres (field names carry the unit) |
| read | `get_user_info`, `get_workout_count`, `get_workouts`, `get_workout`, `get_routines`, `get_routine`, `get_routine_folders`, `get_routine_folder`, `get_exercise_template`, `get_exercise_history`, `get_body_measurements`, `get_body_measurement` | Paginated where Hevy paginates (`pageSize` ≤ 10) |
| read | `get_workout_events` | Workouts updated or deleted since a date, newest first: the delta feed for keeping a cached copy current without re-reading every page |
| read | `search_exercise_templates` | Searches the whole library (up to 2,000 exercises; past that the answer says the search was partial); results come a page at a time (`limit` up to 100, `page`) with `page_count` and `total`. Template list cached per user for 6 hours |
| write | `create_private_workout` | Logs a workout that is always private (no `is_private` to pass; the server sets it), so it never reaches followers or the feed. Lets an operator allow private logging while denying `create_workout` and `update_workout` by name |
| write | `create_workout`, `update_workout`, `create_routine`, `update_routine`, `create_routine_folder`, `create_exercise_template`, `update_body_measurement` | The `update_*` tools are full overwrites (read first, send back everything you want kept); Hevy has no delete or undo, and no way to edit or delete an exercise template |

## Clients

- **Claude** (web, desktop, Claude Code, mobile once added elsewhere): all plans, Free limited to one custom connector; Team and Enterprise need an Owner to add it.
- **ChatGPT (web):** Business, Enterprise and Edu support custom MCP servers, writes included. OpenAI's help article names no personal plan (checked December 2026). Platform limits, not this server's.
- **Cursor:** works via its own OAuth callback.
- **[Cloudflare's MCP server portals](https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/mcp-portals/):** add the address as a server with automatic OAuth and sign in once, as the portal's admin. Reading only, and it can disconnect only itself. A portal set to have each person sign in for themselves uses its own address for that, which this server refuses unless **Use the Cloudflare-hosted OAuth callback** is on.

## Limits and honesty

- Hevy's API (https://developers.hevy.com) needs Hevy Pro for a key, has rate limits (past one, tools say so and you wait a few minutes), and can't delete workouts, routines or measurements. Its terms let Hevy restrict or suspend access.
- This is a personal project. No support promised. The privacy statement is [PRIVACY.md](./PRIVACY.md).

MIT © Kevin HG. Prior art worth knowing: [chrisdoc/hevy-mcp](https://github.com/chrisdoc/hevy-mcp), a larger project with a local install and its own hosted endpoint.
