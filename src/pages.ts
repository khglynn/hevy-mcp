/**
 * Every page a person sees: /start (the link the operator sends), /authorize and
 * /approve (the OAuth consent step where they paste their own Hevy key),
 * /privacy, and /admin (owner only). workers-oauth-provider owns the actual
 * OAuth endpoints (/token, /register); this app only renders the login step
 * and completes the grant.
 *
 * Order of checks on /approve: throttle → known client → key shape → invite
 * (only when the deployment sets MCP_INVITE_CODE) → Hevy → membership. With an
 * invite configured, Hevy is only asked about a key when the caller holds the
 * invite or presents a key that connected before; without one, the per-IP
 * throttles are the brake. Kevin's own deployment runs open: the key is the
 * credential, and a stranger connecting only reaches their own Hevy account.
 *
 * The frame, the stylesheet and the copper pipework are in layout.ts. Copy was
 * reviewed by Codex on 2026-09-01.
 */

import type { AuthRequest } from "@cloudflare/workers-oauth-provider";
import { type Context, Hono } from "hono";
import { html } from "hono/html";
import { type ClientLabel, KNOWN_CLIENTS, describeClient, identifyClient, isPortal } from "./clients";
import { ART_NAMES, artBytes } from "./art";
import { faviconPngBytes, touchPngBytes } from "./favicon";
import { back, connectTitle, dial, layout, line, out, plate, to, withArrows } from "./layout";
import { ogPngBytes } from "./og-image";
import { HevyError, validateHevyKey } from "./hevy";
import { PROPS_VERSION } from "./mcp";
import {
  type AppEnv,
  UUID_RE,
  clientIp,
  constantTimeEqual,
  cookie,
  deriveUserId,
  getCookie,
  keyFingerprint,
  log,
  memberKeyFor,
  operatorName,
  randomToken,
  revokeConnection,
  forgetPerson,
  sha256Hex,
  tipUrl,
} from "./util";

type Vars = { nonce: string };
const app = new Hono<{ Bindings: AppEnv; Variables: Vars }>();

const INVITE_COOKIE = "hevy_invite";
const OWNER_COOKIE = "hevy_owner";
const DAY = 24 * 60 * 60;
const MAX_FAILS_PER_HOUR = 20;
const HEVY_DEVELOPER_URL = "https://hevy.com/settings?developer";

// ---------- security headers on every page (nosniff/referrer/HSTS are added for ALL routes in index.ts) ----------
app.use("*", async (c, next) => {
  const nonce = randomToken();
  c.set("nonce", nonce);
  await next();
  c.header(
    "Content-Security-Policy",
    `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'`,
  );
  if (!STATIC_PATHS.has(c.req.path)) c.header("Cache-Control", "no-store");
});

/** Images that may be cached; every page is no-store. */
const STATIC_PATHS = new Set(["/favicon.png", "/favicon.ico", "/apple-touch-icon.png", "/apple-touch-icon-precomposed.png", "/og.png", ...ART_NAMES.map((name) => `/art/${name}.webp`)]);

// ---------- static bits ----------
app.get("/favicon.png", (c) =>
  c.body(faviconPngBytes(), 200, { "content-type": "image/png", "cache-control": "public, max-age=86400" }),
);
app.get("/favicon.ico", (c) =>
  c.body(faviconPngBytes(), 200, { "content-type": "image/png", "cache-control": "public, max-age=86400" }),
);
app.get("/apple-touch-icon.png", (c) =>
  c.body(touchPngBytes(), 200, { "content-type": "image/png", "cache-control": "public, max-age=86400" }),
);
app.get("/apple-touch-icon-precomposed.png", (c) =>
  c.body(touchPngBytes(), 200, { "content-type": "image/png", "cache-control": "public, max-age=86400" }),
);
app.get("/og.png", (c) =>
  c.body(ogPngBytes(), 200, { "content-type": "image/png", "cache-control": "public, max-age=86400" }),
);

for (const name of ART_NAMES)
  app.get(`/art/${name}.webp`, (c) => c.body(artBytes(name), 200, { "content-type": "image/webp", "cache-control": "public, max-age=86400" }));

// ---------- /start — the link the operator sends ----------
/**
 * Claude's own "Add custom connector" dialog with the name and address filled
 * in; the person still confirms it there. Without a name Claude makes one up
 * from the address. Format: https://claude.com/docs/connectors/building/directory-vs-custom
 */
const addToClaudeUrl = (origin: string) =>
  `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Hevy&connectorUrl=${encodeURIComponent(`${origin}/mcp`)}`;

function startPage(origin: string, inviteState: "ok" | "bad" | "none", operator: string, tip: string | null, nonce: string) {
  return layout(
    html`${connectTitle("Claude")}
      <div class="say">
      <p class="lede">Build routines, add exercises, log workouts, and pull your whole Hevy history into any<sup><a href="#any-ai">*</a></sup> AI assistant.</p>
      ${inviteState === "ok" ? html`<div class="banner ok">Invite saved. Follow the steps below.</div>` : ""}
      ${inviteState === "bad" ? html`<div class="banner err">This invite link isn't right. Open the original link exactly as it was sent to you.</div>` : ""}
      <div class="pre"><span class="k">Before you start</span><p id="mobile">Open this link on a computer. You can't finish setup on a phone.</p><p>You need Hevy Pro to get a key.</p></div>
      </div>
      ${line}

      <ol class="run rail">
        <li class="step">
          ${plate(1)}
          <div class="body">
            <h2>Copy your Hevy key</h2>
            <a class="text-btn" href="${HEVY_DEVELOPER_URL}" target="_blank" rel="noopener noreferrer">Open Hevy's Developer ${out("page")}</a>
            <p>Copy the key next to Revoke. It stays there until you revoke it.</p>
          </div>
        </li>
        <li class="step">
          ${plate(2)}
          <div class="body">
            <h2>Add the connector to Claude</h2>
            <p>This opens Claude with the name and address filled in. Check them, keep the <span class="keep">sign-in</span> settings it suggests, and continue.</p>
            <a class="btn" href="${addToClaudeUrl(origin)}" target="_blank" rel="noopener noreferrer">${out("Add to Claude")}</a>
            <p>Or add it by hand: in Claude, go to <b>Customize${to} Connectors${to} +${to} Add custom connector</b>, paste this address, and name it Hevy.</p>
            <div class="url"><code>${origin}<wbr />/mcp</code><button class="copy" id="copy" type="button" data-url="${origin}/mcp">Copy</button></div>
            <p class="fine">Personal Claude plans work, including Free, which allows one custom connector. On Team or Enterprise, an Owner must add it first under Organization settings${to} Connectors. Once it's set up, you can use it on your phone.</p>
          </div>
        </li>
        <li class="step">
          ${plate(3)}
          <div class="body">
            <h2>Connect your account</h2>
            <p>Claude opens this server's connection page. Paste your key there.</p>
          </div>
        </li>
      </ol>

      <section class="strip">
        <p id="any-ai">* Claude on the web, desktop, or Claude Code. Also ChatGPT on the web (Business, Enterprise, and Edu plans) and Cursor: add the same address in that app.</p>
        <p>This server runs on ${operator}'s Cloudflare account. It stores your key in encrypted form and uses it only to reach Hevy for you. ${operator} could technically read the key. To leave, tell Claude "disconnect from Hevy" or revoke the key on Hevy's Developer page. <a href="/privacy">See what's stored and for how long${to}</a></p>
        ${tip ? html`<p class="tip">Built by ${operator}. <a href="${tip}" target="_blank" rel="noopener noreferrer">Buy him a coffee?</a></p>` : ""}
      </section>
      <script nonce="${nonce}">
        (function () {
          var b = document.getElementById("copy");
          if (b) b.addEventListener("click", function () {
            navigator.clipboard.writeText(b.dataset.url).then(function () { b.textContent = "Copied"; setTimeout(function () { b.textContent = "Copy"; }, 1500); });
          });
          if (/Android|iPhone|iPad|Mobile/i.test(navigator.userAgent)) { var m = document.getElementById("mobile"); if (m) m.style.display = "block"; }
        })();
      </script>`,
    "Connect Hevy to Claude",
    "start",
    { origin, description: "Build routines, log workouts, and pull your whole Hevy history into any AI assistant. Bring your own Hevy API key." },
  );
}

app.get("/", (c) => handleStart(c));
app.get("/start", (c) => handleStart(c));

function handleStart(c: Context<{ Bindings: AppEnv; Variables: Vars }>) {
  const origin = new URL(c.req.url).origin;
  const invite = c.req.query("invite");
  let state: "ok" | "bad" | "none" = "none";
  if (invite && c.env.MCP_INVITE_CODE) {
    if (constantTimeEqual(invite, c.env.MCP_INVITE_CODE)) {
      state = "ok";
      c.header("Set-Cookie", cookie(INVITE_COOKIE, invite, 365 * DAY));
    } else {
      state = "bad";
      log("start.bad_invite", {});
    }
  }
  return c.html(startPage(origin, state, operatorName(c.env), tipUrl(c.env), c.get("nonce")));
}

// ---------- /privacy ----------
app.get("/privacy", (c) => {
  const operator = operatorName(c.env);
  const tip = tipUrl(c.env);
  return c.html(
    layout(
      html`<h1>What this<br />server keeps.</h1>
        ${line}
        <div class="run words">
        <p><b>Your Hevy API key.</b> Stored encrypted in Cloudflare. Only your connected app can unlock it, and only while a request is on its way to Hevy. It is never logged and never stored in the clear.</p>
        <p><b>Your name and connection details.</b> Your Hevy display name, one-way fingerprints of your account and key, the date you connected, and the app you used. That is how ${operator} sees who is connected, and how you reconnect later.</p>
        <p><b>Not your workouts.</b> Nothing from your training log is stored here; requests go to Hevy and back. One exception: your exercise list is cached for six hours so the server doesn't ask Hevy for it on every search.</p>
        <h2>How long</h2>
        <p>One year from the day you connect, however often you use it. Your app refreshes its short-term access every seven days in the background; that doesn't extend the year. After a year the connection and the encrypted key are deleted and your assistant asks for the key again.</p>
        <p>Disconnecting one app deletes that connection and the encrypted key stored with it. Your name, the dates you first and last connected, and the fingerprints of your account and key stay for up to a year after you last connected. Saying "disconnect from Hevy everywhere" in any app but a Cloudflare MCP portal deletes your name, those dates and the key's fingerprint too.</p>
        <p>Either way, a note that the connection ended stays for up to a year: a one-way fingerprint of your account, the connection's id, and the time. Never your key or name.</p>
        <h2>Who can read it</h2>
        <p>${operator} runs this server and could technically read your key while it is in use. Nobody else can read the stored copy. It is a personal project with no support promise, and Hevy doesn't make or endorse it. Hevy can change its API or cut off access to it.</p>
        <h2>Leaving</h2>
        <p><b>Tell your assistant "disconnect from Hevy".</b> Removes that app's connection and its copy of your key; other apps you connected keep working. Say "disconnect from Hevy everywhere" to remove every app and every stored copy of your key, and your name with them.</p>
        <p><b>Connected through a Cloudflare MCP portal?</b> It can remove only its own connection, because other people may be using it. To remove every app and your name, say "disconnect from Hevy everywhere" in another app you connected. If the portal is your only connection, <a href="/start">connect another app</a> first, or ask ${operator} to remove you.</p>
        <p><b>Or revoke the key on <a href="${HEVY_DEVELOPER_URL}" target="_blank" rel="noopener noreferrer">Hevy's Developer page</a>.</b> It stops working everywhere at once; this server drops its copy the next time an app tries to use it. Your name stays for up to a year; to remove that too, disconnect everywhere first.</p>
        <p>Removing the connection inside Claude does not delete the stored key.</p>
        <section class="strip">
          <p><a class="alone" href="/start">${back} Back to the start page</a></p>
          ${tip ? html`<p class="tip">Built by ${operator}. <a href="${tip}" target="_blank" rel="noopener noreferrer">Buy him a coffee?</a></p>` : ""}
        </section>
        </div>`,
      "What this server keeps",
      "privacy",
      { origin: new URL(c.req.url).origin, description: "Your Hevy API key, encrypted per connection, nothing else. What this server stores, for how long, and how to leave." },
    ),
  );
});

// ---------- /authorize — the OAuth consent step ----------
interface ConnectPageOpts {
  origin: string;
  client: ClientLabel;
  req: AuthRequest;
  showInvite: boolean;
  operator: string;
  nonce: string;
  error?: string;
  /** Which box the error is about, when it's about one. */
  wrong?: "key" | "invite";
  canWrite?: boolean;
  /** Render-only: the button is disabled and a banner says so. */
  preview?: boolean;
}

function connectPage(o: ConnectPageOpts) {
  const who = describeClient(o.client);
  const mark = (box: "key" | "invite") => (o.wrong === box ? html` aria-invalid="true" aria-describedby="err"` : "");
  return layout(
    html`${connectTitle(o.client)}
      <div class="say">
      <p class="lede">You're connecting <b>${who}</b> to your own Hevy account.${isPortal(o.client) ? "" : " No one else's account is involved."}</p>
      ${isPortal(o.client) ? html`<div class="banner err">Did someone send you this link? Close this page unless you trust them with your Hevy data. Whoever runs the portal, and anyone they let in, will be able to see your workouts, routines, and measurements.</div>` : ""}
      ${o.preview ? html`<div class="banner note preview">Preview only. The real version of this page opens from ${o.client} when you add the connector.</div>` : ""}
      </div>
      ${line}
      <form class="run joined" action="/approve" method="POST" id="f">
        ${o.error ? html`<div class="banner err" id="err">${withArrows(o.error)}</div>` : ""}
        <input type="hidden" name="oauthReqInfo" value="${JSON.stringify(o.req)}" />
        <label for="hevy_key">Hevy API key</label>
        <div class="field">
          <input type="text" id="hevy_key" name="hevy_key" placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
                 autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" required${mark("key")} />
          <button type="button" id="toggle" class="toggle" aria-label="Hide key">Hide</button>
        </div>
        <p class="fine" style="margin-top:10px">On Hevy's website, go to Settings${to} Developer and copy your key. Hevy Pro is required. <a href="${HEVY_DEVELOPER_URL}" target="_blank" rel="noopener noreferrer">Open Hevy's Developer ${out("page")}</a></p>
        ${o.showInvite
          ? html`<label for="invite">Invite code</label>
              <input type="text" id="invite" name="invite" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"${mark("invite")} />
              <p class="fine" style="margin-top:10px">Paste the invite code, or open the invite link in this browser and return here. If you connected before with this same key, leave it blank.</p>`
          : ""}
        ${isPortal(o.client)
          ? html`<p class="fine">This connection is read only. A portal can view your workouts, routines, and measurements but can't change them.</p>`
          : html`<fieldset>
              <legend>Choose access</legend>
              <label class="opt"><input type="radio" name="can_write" value="on" ${o.canWrite === false ? "" : "checked"} /><span>Read + write<small>${o.client} can log workouts and build routines as well as read them. Hevy has no undo. Editing a saved workout replaces what was there.</small></span></label>
              <label class="opt"><input type="radio" name="can_write" value="" ${o.canWrite === false ? "checked" : ""} /><span>Read only<small>${o.client} can view your workouts, routines, and measurements but can't change them.</small></span></label>
            </fieldset>`}
        <button type="submit" class="btn wide${o.preview ? " off" : ""}" id="submit" ${o.preview ? "disabled" : ""}>Connect</button>
      </form>
      <section class="strip">
        <p>This server stores your key in encrypted form and uses it only to reach Hevy for you. ${o.operator} runs the server and could technically read the key. ${isPortal(o.client) ? "To cut the portal off, " : html`To leave, tell ${who} "disconnect from Hevy" or `}revoke the key on Hevy's Developer page. <a href="/privacy">See what's stored and for how long${to}</a></p>
      </section>
      <script nonce="${o.nonce}">
        (function () {
          var i = document.getElementById("hevy_key"), t = document.getElementById("toggle"), f = document.getElementById("f"), s = document.getElementById("submit");
          if (t && i) t.addEventListener("click", function () {
            var hiding = i.type === "text"; i.type = hiding ? "password" : "text"; t.textContent = hiding ? "Show" : "Hide"; i.focus();
          });
          if (f && s) f.addEventListener("submit", function () { s.disabled = true; s.textContent = "Checking with Hevy…"; });
        })();
      </script>`,
    `Connect Hevy to ${o.client}`,
    "connect",
    { origin: o.origin, description: isPortal(o.client) ? "Lets a Cloudflare MCP portal, and the people its owner lets in, read your Hevy account." : "Paste your Hevy API key, choose read-only or read + write, and you're connected." },
  );
}

const expiredPage = () =>
  layout(
    html`${dial("empty")}
      <h1>Connection page expired.</h1>
      <p>Return to your assistant and choose Connect again. If this keeps happening, open <a href="/start">the start page</a> and follow the steps again.</p>`,
    "Connection page expired",
    "expired",
  );

const refusalPage = (operator: string) =>
  layout(
    html`${dial("empty")}
      <h1>We didn't recognise<br />this app.</h1>
      <p>This server connects only to ${KNOWN_CLIENTS}, so it did not show the key form. If you are using one of those apps, tell ${operator}.</p>`,
    "App not recognised",
    "refused",
  );

/** A render-only look at the consent page, for design review. */
app.get("/preview/connect", (c) => {
  const origin = new URL(c.req.url).origin;
  const req = { responseType: "code", clientId: "preview", redirectUri: "https://claude.ai/api/mcp/auth_callback", scope: [], state: "preview" } as unknown as AuthRequest;
  return c.html(
    connectPage({ origin, client: "Claude", req, showInvite: false, operator: operatorName(c.env), nonce: c.get("nonce"), preview: true }),
  );
});

app.get("/authorize", async (c) => {
  const origin = new URL(c.req.url).origin;
  let req: AuthRequest;
  try {
    req = await c.env.OAUTH_PROVIDER.parseAuthRequest(c.req.raw);
  } catch (e) {
    log("authorize.invalid_request", { error: String(e) });
    return c.html(expiredPage(), 400);
  }
  const client = identifyClient(req.redirectUri);
  if (!client) {
    log("authorize.unknown_client", { clientId: req.clientId, redirectUri: req.redirectUri });
    return c.html(refusalPage(operatorName(c.env)), 403);
  }
  const inviteCookie = getCookie(c.req.raw, INVITE_COOKIE);
  const inviteRequired = !!c.env.MCP_INVITE_CODE;
  const haveInvite = !!(inviteRequired && inviteCookie && constantTimeEqual(inviteCookie, c.env.MCP_INVITE_CODE as string));
  return c.html(connectPage({ origin, client, req, showInvite: inviteRequired && !haveInvite, operator: operatorName(c.env), nonce: c.get("nonce") }));
});

// ---------- /approve — validate, then complete the grant ----------
function describeHevyFailure(e: unknown): string {
  if (e instanceof HevyError) {
    if (e.status === 401)
      return "Hevy didn't recognise that key. Copy it again from Hevy → Settings → Developer, and make sure there are no spaces before or after it.";
    if (e.status === 403) return "Hevy says this key is inactive. Your Hevy Pro subscription may have expired. Renew Pro, then try the same key again.";
    if (e.status === 429) return "Hevy is receiving too many requests. Your key is fine. Wait a minute, then select Connect again.";
  }
  return "We couldn't reach Hevy. Your key may still be fine. Wait a minute, then try again.";
}

async function bumpFails(env: AppEnv, key: string): Promise<void> {
  const n = Number((await env.OAUTH_KV.get(key)) ?? 0) + 1;
  await env.OAUTH_KV.put(key, String(n), { expirationTtl: 60 * 60 });
}

/**
 * The last hop. `redirectTo` carries the code the client still has to exchange,
 * so nothing is connected until the browser gets there: this page leaves at
 * once, loads nothing (a refresh waits for the page's own files), and never
 * says "connected". The client says that, once it is true.
 *
 * A page and not a 302, because browsers hold a redirect that follows a form
 * POST to the form's own `form-action`, which is 'self' here to keep the key
 * from being posted anywhere else. It also leaves something to read, and a
 * link, when the client is an app (cursor://) and the tab stays behind.
 *
 * The link repeats the same code, and a code works once: used again, it ends
 * the connection the first use made. So it stays hidden, and can't be tapped,
 * for the eight seconds a client may take to answer. CSS alone does that, so
 * the page still loads and runs nothing.
 */
const returnPage = (redirectTo: string, client: string) => html`<!doctype html>
  <html lang="en">
    <head>
      <meta charset="UTF-8" />
      <meta http-equiv="refresh" content="0;url=${redirectTo}" />
      <meta name="viewport" content="width=device-width, initial-scale=1.0" />
      <title>Back to ${client}</title>
      <style>
        :root { color-scheme: light; }
        body { margin: 0; padding: 56px 22px; background: #ff2f8e; color: #1c0408; font: 17px/1.5 "Helvetica Neue", Arial, sans-serif; }
        main { max-width: 640px; margin: 0 auto; }
        a { color: inherit; text-underline-offset: 3px; }
        .later { visibility: hidden; animation: show 0s 8s forwards; }
        @keyframes show { to { visibility: visible; } }
      </style>
    </head>
    <body>
      <main data-page="returning">
        <p>Taking you back to ${client} to finish connecting…</p>
        <p class="later">Nothing happened? <a href="${redirectTo}">Continue to ${client}</a></p>
      </main>
    </body>
  </html>`;

app.post("/approve", async (c) => {
  const origin = new URL(c.req.url).origin;
  const ip = clientIp(c.req.raw);

  // Brakes first. The rate-limit binding is best-effort (per Cloudflare
  // location); the KV counter is best-effort too (read-modify-write, eventually
  // consistent) — it bounds sustained abuse over an hour, not a burst.
  const failKey = `approve-fail:${ip}`;
  const [rl, fails] = await Promise.all([
    rateLimit(c.env.APPROVE_RL, ip),
    c.env.OAUTH_KV.get(failKey).then((v) => Number(v ?? 0)),
  ]);
  const tooManyFails = fails >= MAX_FAILS_PER_HOUR; // bumpFails keeps the count for an hour after the last one
  if (!rl.success || tooManyFails) {
    log("approve.throttled", { fails, rateLimited: !rl.success });
    return c.html(
      layout(
        html`${dial("full")}
          <h1>Too many tries.</h1>
          <p>Wait ${tooManyFails ? "an hour" : "a minute"}, then try again. If it still fails, tell ${operatorName(c.env)}.</p>`,
        "Too many tries",
        "throttled",
      ),
      429,
    );
  }

  let body: Record<string, unknown>;
  try {
    body = await c.req.parseBody();
  } catch {
    return c.html(expiredPage(), 400);
  }
  let req: AuthRequest | null = null;
  try {
    req = JSON.parse(String(body.oauthReqInfo)) as AuthRequest;
  } catch {
    req = null;
  }
  if (!req || typeof req.redirectUri !== "string") return c.html(expiredPage(), 400);

  const client = identifyClient(req.redirectUri);
  if (!client) {
    log("approve.unknown_client", { clientId: req.clientId, redirectUri: req.redirectUri });
    return c.html(refusalPage(operatorName(c.env)), 403);
  }

  const canWrite = body.can_write === "on" && !isPortal(client);
  const key = String(body.hevy_key ?? "").trim();
  // Invite gate, only when this deployment configured one. The cookie is a hint
  // that can only help: a stale one (rotated invite) is treated as absent, never
  // as a wrong answer. Only a typed code can be "wrong".
  const inviteRequired = !!c.env.MCP_INVITE_CODE;
  const inviteCode = c.env.MCP_INVITE_CODE ?? "";
  const typedInvite = String(body.invite ?? "").trim();
  const cookieInvite = getCookie(c.req.raw, INVITE_COOKIE) || "";
  const typedOk = inviteRequired && typedInvite.length > 0 && constantTimeEqual(typedInvite, inviteCode);
  const inviteOk = !inviteRequired || typedOk || (cookieInvite.length > 0 && constantTimeEqual(cookieInvite, inviteCode));
  if (typedOk) c.header("Set-Cookie", cookie(INVITE_COOKIE, typedInvite, 365 * DAY));

  const again = (error: string, status: 400 | 401 | 403 | 503) =>
    c.html(connectPage({ origin, client, req: req as AuthRequest, showInvite: inviteRequired && !inviteOk, operator: operatorName(c.env), nonce: c.get("nonce"), error, wrong: status === 503 ? undefined : status === 403 ? "invite" : "key", canWrite }), status);

  if (!UUID_RE.test(key)) {
    return again(
      "That doesn't look like a Hevy key. Copy the full key from Hevy → Settings → Developer. It should look like xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx.",
      400,
    );
  }

  if (!inviteOk && typedInvite.length > 0) {
    await bumpFails(c.env, failKey);
    log("approve.bad_invite", { client });
    return again("That invite code isn't right. Open the original invite link in this browser, then try again.", 403);
  }

  // Invite configured but not presented: only a key this server has seen before
  // gets as far as Hevy. Decided from a hash of the key, so a stranger cannot
  // use this page to ask Hevy whether an arbitrary key is valid.
  const memberKey = await memberKeyFor(key);
  if (!inviteOk) {
    const seenBefore = await c.env.OAUTH_KV.get(memberKey);
    if (!seenBefore) {
      await bumpFails(c.env, failKey);
      log("approve.invite_missing", { client });
      return again("This server is invite-only. Open the invite link you were sent in this browser, then return here and connect. If you last connected with a different key, you need the invite link again.", 403);
    }
  }

  // Ask Hevy who owns the key. A 401 means the key is bad, full stop; anything
  // else is Hevy's problem or ours and must not read as "your key is wrong".
  let user;
  try {
    user = await validateHevyKey(key);
  } catch (e) {
    const status = e instanceof HevyError ? e.status : 0;
    if (status === 401) await bumpFails(c.env, failKey);
    log("approve.key_rejected", { client, status });
    const credentialProblem = status === 401 || status === 403;
    return again(describeHevyFailure(e), credentialProblem ? 401 : 503);
  }

  // The OAuth user id (`hevy_` + hash of Hevy's id), the first segment of every token; see HevyProps.hevyUserId.
  const userId = await deriveUserId(user.id);
  const memberRecordKey = `member:${userId}`;
  const now = new Date().toISOString();
  const fingerprint = await keyFingerprint(key);
  // The membership record goes first: after the grant exists nothing is left
  // that can fail, so a failure here always means "not connected".
  let redirectTo: string;
  try {
    const existing = await c.env.OAUTH_KV.get<{ firstConnectedAt?: string }>(memberRecordKey, "json");
    await Promise.all([
      c.env.OAUTH_KV.put(
        memberRecordKey,
        JSON.stringify({ name: user.name, firstConnectedAt: existing?.firstConnectedAt ?? now, lastConnectedAt: now }),
        { expirationTtl: 365 * DAY }, // the privacy page promises a year; each connect restarts it
      ),
      c.env.OAUTH_KV.put(memberKey, userId, { expirationTtl: 365 * DAY }),
    ]);
    ({ redirectTo } = await c.env.OAUTH_PROVIDER.completeAuthorization({
      request: req,
      userId,
      metadata: { name: user.name, client, canWrite, connectedAt: now, keyFingerprint: fingerprint },
      scope: req.scope,
      props: { v: PROPS_VERSION, hevyApiKey: key, keyFingerprint: fingerprint, hevyUserId: userId, name: user.name, canWrite, client },
      // The library default revokes this person's earlier grants for the same
      // client id + redirect URI. Claude.ai is ONE client id for every claude.ai
      // account, so with the default a second claude.ai account connecting the
      // same Hevy key silently logged the first one out (Worker logs, 2026-09-02:
      // 401, refresh 400, "Authentication required"). Every connection is its
      // own grant; stale ones expire with their refresh token.
      revokeExistingGrants: false,
    }));
    log("approve.connected", { userId, client, canWrite, returning: !!existing });
  } catch (e) {
    log("approve.complete_failed", { client, error: String(e) });
    return again(`Your key is fine, but the connection couldn't be completed, so nothing is connected. Paste your key and select Connect to try again. If it keeps failing, start again from ${client}.`, 503);
  }
  return c.html(returnPage(redirectTo, client));
});

// ---------- /admin — owner only ----------
// Login is a POST with the token in the body (never a query string, which
// lands in logs and browser history). The cookie holds an opaque session id
// whose hash lives in KV for a day, scoped to /admin.
async function rateLimit(binding: RateLimit | undefined, key: string): Promise<{ success: boolean }> {
  if (!binding) return { success: true };
  try {
    return await binding.limit({ key });
  } catch {
    return { success: true };
  }
}

async function ownerOk(c: Context<{ Bindings: AppEnv; Variables: Vars }>): Promise<boolean> {
  if (!c.env.OWNER_TOKEN) return false;
  const sid = getCookie(c.req.raw, OWNER_COOKIE);
  if (!sid) return false;
  const stored = await c.env.OAUTH_KV.get(`adminsession:${await sha256Hex(sid)}`);
  return stored === "1";
}

const adminLoginPage = (error?: string) =>
  layout(
    html`<div class="say"><div class="eyebrow">Hevy${to} Claude · owner</div>
      <h1>Owner sign-in.</h1>
      </div>
      ${line}
      <form class="run joined" method="POST" action="/admin/login">
        ${error ? html`<div class="banner err">${error}</div>` : ""}
        <label for="token">Owner token</label>
        <input type="password" id="token" name="token" autocomplete="off" required />
        <button type="submit" class="btn wide">Sign in</button>
      </form>`,
    "Owner sign-in",
    "admin-login",
  );

app.get("/admin/login", (c) => (c.env.OWNER_TOKEN ? c.html(adminLoginPage()) : c.notFound()));

app.post("/admin/login", async (c) => {
  if (!c.env.OWNER_TOKEN) return c.notFound();
  const ip = clientIp(c.req.raw);
  const rl = await rateLimit(c.env.ADMIN_RL, ip);
  if (!rl.success) {
    log("admin.throttled", {});
    return c.html(adminLoginPage("Too many attempts. Wait a minute."), 429);
  }
  let body: Record<string, unknown>;
  try {
    body = await c.req.parseBody();
  } catch {
    return c.html(adminLoginPage("We couldn't read that sign-in. Try again."), 400);
  }
  const token = String(body.token ?? "");
  if (!token || !constantTimeEqual(token, c.env.OWNER_TOKEN)) {
    log("admin.denied", {});
    return c.html(adminLoginPage("That token isn't right."), 401);
  }
  const sid = randomToken();
  await c.env.OAUTH_KV.put(`adminsession:${await sha256Hex(sid)}`, "1", { expirationTtl: DAY });
  c.header("Set-Cookie", cookie(OWNER_COOKIE, sid, DAY, "/admin"));
  log("admin.signed_in", {});
  return c.redirect("/admin");
});

interface GrantRecord {
  id: string;
  clientId: string;
  userId: string;
  createdAt: number;
  metadata?: { name?: string; client?: string; canWrite?: boolean; connectedAt?: string };
}

/** Grants accumulate (reconnects add, nothing prunes until expiry), so the admin page reads in parallel and stops at a cap. */
const ADMIN_LIST_CAP = 500;
async function listPrefix<T>(kv: KVNamespace, prefix: string): Promise<{ items: T[]; truncated: boolean }> {
  const items: T[] = [];
  let cursor: string | undefined;
  let truncated = false;
  do {
    const page = await kv.list({ prefix, cursor, limit: 100 });
    const values = await Promise.all(page.keys.map((k) => kv.get<T>(k.name, "json")));
    for (const v of values) if (v) items.push(v);
    cursor = page.list_complete ? undefined : page.cursor;
    if (items.length >= ADMIN_LIST_CAP && cursor) {
      truncated = true;
      break;
    }
  } while (cursor);
  return { items, truncated };
}

app.get("/admin", async (c) => {
  if (!c.env.OWNER_TOKEN) return c.notFound();
  if (!(await ownerOk(c))) return c.redirect("/admin/login");

  const { items: grants, truncated } = await listPrefix<GrantRecord>(c.env.OAUTH_KV, "grant:");
  grants.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  const inviteOn = !!c.env.MCP_INVITE_CODE;
  const rows = grants.map(
    (g) => html`<tr>
      <td>${g.metadata?.name ?? "—"}<br /><span class="small">${g.userId}</span></td>
      <td>${g.metadata?.client ?? "—"}<br /><span class="small">${g.clientId.length > 28 ? g.clientId.slice(0, 28) + "…" : g.clientId}</span></td>
      <td>${g.metadata?.canWrite ? "read + write" : "read only"}</td>
      <td>${g.createdAt ? new Date(g.createdAt * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "—"}<br /><span class="small">grant …${g.id.slice(-6)}</span></td>
      <td style="white-space:nowrap">
        <form method="POST" action="/admin/revoke" style="margin:0;display:inline">
          <input type="hidden" name="userId" value="${g.userId}" /><input type="hidden" name="grantId" value="${g.id}" />
          <button class="copy" type="submit" style="padding:6px 10px">Disconnect app</button>
        </form>
        <form method="POST" action="/admin/remove" class="remove" style="margin:0;display:inline" data-name="${g.metadata?.name ?? g.userId}">
          <input type="hidden" name="userId" value="${g.userId}" />
          <button class="copy" type="submit" style="padding:6px 10px" title="Disconnect every app and forget this person">Remove person</button>
        </form>
      </td>
    </tr>`,
  );
  return c.html(
    layout(
      html`<div class="eyebrow">Hevy${to} Claude · owner</div>
        <h1>Connected accounts</h1>
        <p class="fine">Connections: ${grants.length}${truncated ? ` (showing the first ${ADMIN_LIST_CAP})` : ""}; a person who reconnected an app appears once per connection. <b>Disconnect app</b> disconnects that app and deletes the key stored with that connection; the person can reconnect from /start. <b>Remove person</b> disconnects all of their apps and forgets their account${inviteOn ? ", so they will need the invite link to reconnect" : ""}.</p>
        <div style="overflow-x:auto;margin-top:18px">
          <table>
            <thead><tr><th>Who</th><th>App</th><th>Access</th><th>Since</th><th></th></tr></thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
        <script nonce="${c.get("nonce")}">
          document.querySelectorAll("form.remove").forEach(function (f) {
            f.addEventListener("submit", function (e) {
              if (!confirm("Disconnect every app for " + (f.getAttribute("data-name") || "this person") + " and forget them?")) e.preventDefault();
            });
          });
        </script>`,
      "Connected accounts",
      "admin",
    ),
  );
});

app.post("/admin/revoke", async (c) => {
  if (!c.env.OWNER_TOKEN || !(await ownerOk(c))) return c.notFound();
  const body = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
  const userId = String(body.userId ?? "");
  const grantId = String(body.grantId ?? "");
  if (userId && grantId) {
    await revokeConnection(c.env, userId, grantId);
    log("admin.revoked", { userId, grantId });
  }
  return c.redirect("/admin");
});

/** Forget a person entirely: every grant, the membership record, every key hash pointing at them, the template cache. */
app.post("/admin/remove", async (c) => {
  if (!c.env.OWNER_TOKEN || !(await ownerOk(c))) return c.notFound();
  const body = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
  const userId = String(body.userId ?? "");
  if (userId) {
    const { revoked, keysForgotten } = await forgetPerson(c.env, userId);
    log("admin.removed", { userId, revoked: revoked.length, keysForgotten });
  }
  return c.redirect("/admin");
});

export default app;
