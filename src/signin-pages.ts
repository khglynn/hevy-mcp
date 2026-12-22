/**
 * The pages for signing in with Hevy instead of pasting a key. Used only when
 * `signInReady` (src/signin.ts); without it `/authorize` shows the key form as
 * it always did.
 *
 *   /authorize      what may the app do, then "Sign in with Hevy": a plain link to hevy.com, so a phone with Hevy on it
 *                   opens Hevy. Everything they chose is in the link, marked so it can't be changed
 *   /hevy/back      Hevy sends them here with a code. The browser that opened the page: connected. Another one: a number
 *   /hevy/number    that number, typed where they began
 *   /hevy/waiting   has a number been given out for this page yet? For the page's own script
 *
 * What stops each trick:
 *  - Somebody sends you the Hevy link from their page. Your browser hasn't their
 *    cookie, so /hevy/back connects nothing and shows a number, with a warning
 *    not to pass it on. They would need the number, inside ten minutes and five tries.
 *  - Somebody gives your browser a code of theirs, so your assistant writes to
 *    their Hevy. The state has to match a cookie only your browser has, and only
 *    your own page ever held that state.
 *  - An app that isn't one we know. `identifyClient` runs on the page and again
 *    before the grant, on the request as the browser first brought it.
 *  - The page in a frame, with the button under something else: frame-ancestors 'none'.
 */

import type { AuthRequest } from "@cloudflare/workers-oauth-provider";
import type { Context, Hono } from "hono";
import { html, raw } from "hono/html";
import { type ClientLabel, describeClient, identifyClient } from "./clients";
import { layout } from "./layout";
import { SIGN_IN_VERSION } from "./mcp";
import { type Ask, type Choice, ASK_MS, hevyAt, makeState, randomHex, readState, sha256, signInReady, trade } from "./signin";
import { type AppEnv, SIGNED_IN, cookie, deriveUserId, deskOf, getCookie, leaveDesk, log, operatorName } from "./util";

type App = { Bindings: AppEnv; Variables: { nonce: string } };
type Ctx = Context<App>;

const YEAR_S = 365 * 24 * 60 * 60;
const askCookie = (browser: string) => `__Host-hevy-ask-${browser.slice(0, 8)}`;
const DONE = "done";

/** Offered on the published address only: Hevy sends people back to the one it was told about, and workers.dev isn't it. */
export const signInOffered = (c: Ctx): boolean => signInReady(c.env) && !new URL(c.req.url).hostname.endsWith(".workers.dev");

const PROVIDER: Record<ClientLabel, string> = {
  Claude: "Anthropic, which runs Claude,",
  "Claude Code": "Anthropic, which runs Claude,",
  ChatGPT: "OpenAI, which runs ChatGPT,",
  Cursor: "Cursor, and the company whose model you use in it,",
};

const CAME: Record<string, string> = {
  no: "Hevy isn't connected. If Hevy said this app has reached its user limit, only ten people can use it until Hevy has reviewed it. A Hevy key still works.",
  failed: "Hevy didn't connect. The link may have run out. Try again.",
  wrong: "That isn't the number. Have another look.",
  late: "That number has run out. Sign in with Hevy again for a new one.",
  six: "The number has six digits.",
};

/** The page `/authorize` shows. Null when the request is too long for a cookie, and then the key form still works. */
export async function signInPage(c: Ctx, client: ClientLabel): Promise<Response | null> {
  const url = new URL(c.req.url);
  const came = c.req.query("hevy") ?? "";
  // The page again after something went wrong keeps its secret: a number may be waiting for it.
  const again = await opened(c, c.req.query("hevy_ask") ?? "");
  for (const own of ["hevy", "hevy_key", "hevy_ask"]) url.searchParams.delete(own);
  const query = url.search.slice(1);
  const secret = again && again !== DONE && again.query === query ? again.secret : randomHex(32);
  const browser = await sha256(secret);
  const set = cookie(askCookie(browser), `${secret}.${query}`, ASK_MS / 1000);
  if (set.length > 3900) {
    log("signin.request_too_long", { client, length: set.length });
    return null;
  }
  c.header("Set-Cookie", set, { append: true });

  // One link for each way the choices can stand. The script only picks between them.
  const now = Date.now();
  const link = async (choice: Choice) => {
    const to = new URL(`${hevyAt(c.env).site}/oauth/authorize`);
    to.searchParams.set("client_id", String(c.env.HEVY_CLIENT_ID));
    to.searchParams.set("redirect_uri", `${url.origin}/hevy/back`);
    to.searchParams.set("state", await makeState(c.env, { ...choice, browser }, now));
    return to.href;
  };
  const links: Record<string, string> = {};
  for (const write of [false, true]) for (const measures of [false, true]) links[`${write ? 1 : 0}${measures ? 1 : 0}`] = await link({ write, measures });

  const operator = operatorName(c.env);
  const nonce = c.get("nonce");
  const ask = browser.slice(0, 8);
  return c.html(
    layout(
      html`<h1>Connect Hevy<br />to ${client}.</h1>
        ${Object.keys(CAME).includes(came) ? html`<div class="banner err" role="alert">${CAME[came]}</div>` : ""}
        <p class="lede">Sign in with Hevy and ${client} can use your log. No key to find, and no Hevy Pro needed.</p>
        <fieldset>
          <legend>What can ${client} do?</legend>
          <label class="opt"><input type="radio" name="write" value="1" checked /><span>Read + write<small>See your workouts, routines and exercises, log workouts and build routines. Hevy has no undo. Editing a saved workout replaces what was there.</small></span></label>
          <label class="opt"><input type="radio" name="write" value="0" /><span>Read only<small>See your workouts, routines and exercises. Change nothing.</small></span></label>
        </fieldset>
        <fieldset>
          <legend>Body measurements</legend>
          <label class="opt"><input type="checkbox" name="measures" value="1" /><span>Include them<small>I agree that ${client} may read my weight, body fat and tape measurements from Hevy, and record them if I chose Read + write, to answer what I ask about my body. This is health information. Leave it off and everything else still works.</small></span></label>
        </fieldset>
        <a class="btn wide" id="go" href="${links["00"]}">Sign in with Hevy</a>
        <noscript><p class="fine">JavaScript is off here, so this connects as read only, without body measurements.</p></noscript>
        <p class="after">Hevy asks you to allow it, then you're connected. Only go on if you have just asked ${describeClient(client)} to connect.</p>
        <div class="banner err" id="trouble" role="alert" hidden></div>
        <details id="carried" ${["wrong", "late", "six"].includes(came) ? "open" : ""}>
          <summary>Hevy's page gave me a number</summary>
          <form method="POST" action="/hevy/number">
            <input type="hidden" name="ask" value="${ask}" />
            <label for="digits">The number</label>
            <input type="text" id="digits" name="digits" inputmode="numeric" autocomplete="one-time-code" maxlength="7" placeholder="000 000" required />
            <button type="submit" class="btn wide">Connect</button>
          </form>
        </details>
        <p class="other"><a href="/authorize?${raw(escapeQuery(query))}&amp;hevy_key=1">Use a Hevy API key instead</a></p>
        <section class="strip">
          <p>What you ask for goes from Hevy to ${PROVIDER[client]} under its own terms. This server doesn't keep your workouts. It keeps your Hevy sign-in, encrypted; ${operator} runs the server and could technically use it. To leave, tell ${client} "disconnect from Hevy", or take it off in Hevy: profile settings, Apps and AI plugins. <a href="/privacy">See what's stored and for how long →</a></p>
        </section>
        <script nonce="${nonce}">
          (function () {
            var links = ${raw(JSON.stringify(links).replace(/</g, "\\u003c"))}, go = document.getElementById("go"), carried = document.getElementById("carried"), trouble = document.getElementById("trouble");
            function pick() {
              var w = document.querySelector("[name=write]:checked"), m = document.querySelector("[name=measures]");
              go.href = links[(w && w.value === "1" ? "1" : "0") + (m.checked ? "1" : "0")];
            }
            document.addEventListener("change", pick);
            // In front again after Hevy: has it given them a number somewhere else?
            function look() {
              if (document.visibilityState === "hidden") return;
              fetch("/hevy/waiting?ask=${ask}", { cache: "no-store" }).then(function (r) { return r.json(); }).then(function (r) {
                if (r.waiting && !carried.open) { carried.open = true; document.getElementById("digits").focus(); }
                if (r.cookie === false) { trouble.hidden = false; trouble.textContent = "This browser won't keep a cookie for this page, so it can't connect. Open the page in Safari or Chrome."; }
              }).catch(function () {});
            }
            document.addEventListener("visibilitychange", look);
            addEventListener("pageshow", function () { pick(); look(); });
          })();
        </script>`,
      `Connect Hevy to ${client}`,
      "sign-in",
      undefined,
      "pipes",
    ),
  );
}
/** A query string as it stands, safe inside a double-quoted attribute. */
const escapeQuery = (q: string) => q.replace(/&/g, "&amp;").replace(/"/g, "%22").replace(/'/g, "%27").replace(/</g, "%3C").replace(/>/g, "%3E");

const carryPage = (number: string) =>
  layout(
    html`<h1>One more step.</h1>
      <p class="lede">Hevy opened a different browser from the one you began in. Go back to where you were connecting Hevy, tap "Hevy's page gave me a number", and type this:</p>
      <div class="number">${number.slice(0, 3)} ${number.slice(3)}</div>
      <p>It works for ten minutes. Then close this page.</p>
      <p><b>Didn't start this yourself?</b> Close the page and nothing is connected. Don't give the number to anyone.</p>`,
    "One more step",
    "carry",
    undefined,
    "pipes",
  );

const plainPage = (heading: string, words: string, page: string) => layout(html`<h1>${heading}</h1><p class="lede">${words}</p>`, heading, page, undefined, "pipes");
const AGAIN = "Go back to your assistant and choose Connect again.";

interface Opened {
  browser: string;
  secret: string;
  query: string;
}
/** The request this browser opened the page with, or null when the cookie isn't here. `browser` may be cut to its first eight. */
async function opened(c: Ctx, browser: string): Promise<Opened | typeof DONE | null> {
  if (!/^[0-9a-f]{8,64}$/.test(browser)) return null;
  const held = getCookie(c.req.raw, askCookie(browser));
  if (held === DONE) return DONE;
  const dot = held?.indexOf(".") ?? -1;
  if (!held || dot < 0) return null;
  const secret = held.slice(0, dot);
  const is = await sha256(secret);
  return is.startsWith(browser) ? { browser: is, secret, query: held.slice(dot + 1) } : null;
}

const carriedOf = (env: AppEnv, browser: string) => async <T>(call: string, x: object = {}): Promise<T> =>
  (await (await env.HEVY_CARRIED.get(env.HEVY_CARRIED.idFromName(browser)).fetch("https://carried/", { method: "POST", body: JSON.stringify({ call, ...x }) })).json()) as T;

export interface Shared {
  successPage: (name: string, redirectTo: string, canWrite: boolean, client: string, operator: string, tip: string | null, skin?: "pipes") => ReturnType<typeof layout>;
  refusalPage: (operator: string) => ReturnType<typeof layout>;
  throttled: (c: Ctx) => Promise<boolean>;
  invited: (c: Ctx) => boolean;
  tip: (env: AppEnv) => string | null;
}

export function mountSignIn(app: Hono<App>, shared: Shared) {
  const back = (at: Opened, came: string) => `/authorize?${at.query}&hevy_ask=${at.browser.slice(0, 8)}&hevy=${came}`;

  /** The code is good and this is the browser that asked: trade it, open their desk, and answer the app. */
  async function finish(c: Ctx, at: Opened, code: string, choice: Choice): Promise<Response> {
    const { env } = c;
    let req: AuthRequest;
    try {
      req = await env.OAUTH_PROVIDER.parseAuthRequest(new Request(`${new URL(c.req.url).origin}/authorize?${at.query}`));
    } catch (e) {
      log("signin.invalid_request", { error: String(e) });
      return c.html(plainPage("Connection page expired.", AGAIN, "expired"), 400);
    }
    const client = identifyClient(req.redirectUri);
    if (!client) {
      log("signin.unknown_client", { clientId: req.clientId, redirectUri: req.redirectUri });
      return c.html(shared.refusalPage(operatorName(env)), 403);
    }
    // Before the code is spent. A cookie can only have come from a page that showed the button, but the invite may have changed.
    if (!shared.invited(c)) return c.redirect(back(at, "failed"), 303);

    const r = await trade(env, { grant_type: "authorization_code", code });
    if (!r.ok || !r.user) {
      log("signin.code_refused", { client, why: r.ok ? "no user" : r.why });
      return c.redirect(back(at, "failed"), 303);
    }
    const userId = await deriveUserId(r.user);
    const link = { id: randomHex(8), secret: randomHex(32) };
    await deskOf(env, userId).connect(r.tokens, { id: link.id, hash: await sha256(link.secret), write: choice.write, measures: choice.measures, client });
    const now = new Date().toISOString();
    let redirectTo: string;
    try {
      ({ redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
        request: req,
        userId,
        // `link` is only its name: enough to take it away, not to use it.
        metadata: { name: r.name, client, canWrite: choice.write, measures: choice.measures, connectedAt: now, keyFingerprint: SIGNED_IN, link: link.id },
        scope: req.scope,
        props: { v: SIGN_IN_VERSION, link, hevyUserId: userId, name: r.name, canWrite: choice.write, measures: choice.measures, client },
        revokeExistingGrants: false, // as in /approve: claude.ai is one client id for every claude.ai account
      }));
    } catch (e) {
      await leaveDesk(env, userId, link.id);
      throw e;
    }
    const member = `member:${userId}`;
    const had = await env.OAUTH_KV.get<{ firstConnectedAt?: string }>(member, "json");
    await env.OAUTH_KV.put(member, JSON.stringify({ name: r.name, firstConnectedAt: had?.firstConnectedAt ?? now, lastConnectedAt: now }), { expirationTtl: YEAR_S });
    log("signin.connected", { userId, client, canWrite: choice.write, measures: choice.measures, returning: !!had });
    // Kept as a word, so that reloading this page says it's done and doesn't start a number for a spent code.
    c.header("Set-Cookie", cookie(askCookie(at.browser), DONE, ASK_MS / 1000), { append: true });
    return c.html(shared.successPage(r.name, redirectTo, choice.write, client, operatorName(env), shared.tip(env), "pipes"));
  }

  app.get("/hevy/back", async (c) => {
    if (!signInOffered(c)) return c.notFound();
    if (await shared.throttled(c)) return c.html(plainPage("Too many tries.", "Wait a minute, then reload this page.", "throttled"), 429);
    const ask: Ask | null = await readState(c.env, c.req.query("state"), Date.now());
    if (!ask) return c.html(plainPage("Start again.", `This link has run out. ${AGAIN}`, "expired"), 400);
    const at = await opened(c, ask.browser);
    if (at === DONE) return c.html(plainPage("Already connected.", "Hevy is connected. Go back to your assistant.", "done"));
    const code = c.req.query("code") ?? "";
    // Cancel and "this app has reached its user limit" come back the same way: that page only leaves them the one button.
    if (c.req.query("error") || !code || code.length > 2000) {
      const came = c.req.query("error") === "access_denied" ? "no" : "failed";
      return at ? c.redirect(back(at, came), 303) : c.html(plainPage("Not connected.", AGAIN, "refused"));
    }
    if (at) return finish(c, at, code, ask);
    const number = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, "0");
    await carriedOf(c.env, ask.browser)("put", { code, number, write: ask.write, measures: ask.measures });
    log("signin.other_browser", {});
    return c.html(carryPage(number));
  });

  app.get("/hevy/waiting", async (c) => {
    if (!signInOffered(c)) return c.notFound();
    const at = await opened(c, c.req.query("ask") ?? "");
    if (!at) return c.json({ cookie: false });
    return c.json(at === DONE ? { waiting: false } : await carriedOf(c.env, at.browser)("waiting"));
  });

  app.post("/hevy/number", async (c) => {
    if (!signInOffered(c)) return c.notFound();
    if (await shared.throttled(c)) return c.html(plainPage("Too many tries.", "Wait a minute, then go back and try again.", "throttled"), 429);
    const body = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
    const at = await opened(c, String(body.ask ?? ""));
    if (at === DONE) return c.html(plainPage("Already connected.", "Hevy is connected. Go back to your assistant.", "done"));
    if (!at) return c.html(plainPage("Start again.", `This page has run out. ${AGAIN}`, "expired"), 400);
    const number = String(body.digits ?? "").replace(/\D/g, "");
    if (number.length !== 6) return c.redirect(back(at, "six"), 303);
    const r = await carriedOf(c.env, at.browser)<{ ok: true; code: string; write: boolean; measures: boolean } | { ok: false; wrong: boolean }>("take", { number });
    if (r.ok) return finish(c, at, r.code, r);
    log("signin.number_refused", { wrong: r.wrong });
    return c.redirect(back(at, r.wrong ? "wrong" : "late"), 303);
  });
}
