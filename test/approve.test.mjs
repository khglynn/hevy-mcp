// Unit tests for the end of the sign-in (POST /approve) with a fake Hevy, a
// Map for KV and a stand-in OAuth provider: no key, no wrangler. The smoke
// test walks the same step for real, but only when it is given a Hevy key,
// which CI never has.
import { registerHooks } from "node:module";
import { test } from "node:test";
import assert from "node:assert/strict";

// The source imports its neighbours without ".ts", as wrangler's bundler allows and Node doesn't.
const SRC = new URL("../src/", import.meta.url).href;
registerHooks({
  resolve: (specifier, context, next) =>
    next(specifier.startsWith("./") && context.parentURL?.startsWith(SRC) ? `${specifier}.ts` : specifier, context),
});
const { default: pages } = await import("../src/pages.ts");
const { identifyClient } = await import("../src/clients.ts");

const KEY = "11111111-2222-4333-8444-555555555555";
const CLAUDE = "https://claude.ai/api/mcp/auth_callback";
const PORTAL = "https://oauth-callbacks.cloudflareaccess.com/cdn-cgi/access/outbound-oauth-callback";
const CODE_URL = (redirectUri) => `${redirectUri}?code=the-code&state=the-state`;

async function approve({ redirectUri = CLAUDE, hevyStatus = 200, completeAuthorization, put, stored = [], limits = {} } = {}) {
  const store = new Map(stored);
  const env = {
    ...limits,
    OAUTH_KV: { get: async (k) => store.get(k) ?? null, put: put ?? (async (k, v) => void store.set(k, v)) },
    OAUTH_PROVIDER: { completeAuthorization: completeAuthorization ?? (async ({ request }) => ({ redirectTo: CODE_URL(request.redirectUri) })) },
  };
  const body = new URLSearchParams({ oauthReqInfo: JSON.stringify({ redirectUri, scope: [], state: "the-state" }), hevy_key: KEY, can_write: "on" });
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ data: { id: "u1", name: "Sam" } }), { status: hevyStatus });
  try {
    const res = await pages.request("https://hevy.example/approve", { method: "POST", body }, env);
    return { status: res.status, html: await res.text() };
  } finally {
    globalThis.fetch = real;
  }
}

for (const [client, redirectUri] of [
  ["Claude", CLAUDE],
  ["Claude Code", "http://localhost:51234/callback"],
  ["Cursor", "cursor://anysphere.cursor-mcp/oauth/callback"],
  ["Cloudflare", PORTAL],
]) {
  test(`${client} gets its code the moment the connection exists`, async () => {
    const { status, html } = await approve({ redirectUri });
    assert.equal(status, 200);
    const target = CODE_URL(redirectUri).replaceAll("&", "&amp;");
    assert.ok(html.includes(`http-equiv="refresh" content="0;url=${target}"`), "leaves at once");
    assert.ok(html.includes(`<a href="${target}">Continue to ${client}</a>`), "and has a link if it doesn't");
    // The link repeats a code that works once, so it can't be tapped while the first use may still be under way.
    assert.match(html, /<p class="later">[^<]*<a /, "the link is in the part that waits");
    assert.match(html, /\.later \{ visibility: hidden; animation: show 0s 8s forwards; \}/);
    assert.match(html, /@keyframes show \{ to \{ visibility: visible; \} \}/, "and it does appear");
    // A refresh waits for the page to finish loading, so anything it loads holds the code back.
    assert.doesNotMatch(html, /<link|<script|<img|src=|@import|url\(/i);
    assert.doesNotMatch(html, /connected/i, "only the client can say that");
  });
}

test("a grant that fails says nothing is connected, and hands nothing back", async () => {
  const { status, html } = await approve({ completeAuthorization: async () => { throw new Error("no such client"); } });
  assert.equal(status, 503);
  assert.match(html, /nothing is connected/);
  assert.doesNotMatch(html, /http-equiv="refresh"/);
});

test("a record that can't be saved stops before any grant is made", async () => {
  let asked = false;
  const { status, html } = await approve({
    put: async () => { throw new Error("KV is down"); },
    completeAuthorization: async () => { asked = true; return { redirectTo: "https://claude.ai/" }; },
  });
  assert.equal(status, 503);
  assert.match(html, /nothing is connected/);
  assert.equal(asked, false);
});

test("a key Hevy refuses still says so on the form", async () => {
  const { status, html } = await approve({ hevyStatus: 401 });
  assert.equal(status, 401);
  assert.match(html, /recogni[sz]e that key/);
  assert.doesNotMatch(html, /http-equiv="refresh"/);
});

test("too many tries says how long the wait really is", async () => {
  // Refused keys are counted for an hour after the last one; the other brake is per minute.
  const failed = await approve({ stored: [["approve-fail:unknown", "20"]] });
  assert.equal(failed.status, 429);
  assert.match(failed.html, /Wait an hour, then try again/);
  const fast = await approve({ limits: { APPROVE_RL: { limit: async () => ({ success: false }) } } });
  assert.equal(fast.status, 429);
  assert.match(fast.html, /Wait a minute, then try again/);
});

// Cloudflare's MCP portals: anyone can run one, and every one of them comes back to the same address.
async function connectPage(redirectUri) {
  const env = { OAUTH_KV: { get: async () => null }, OAUTH_PROVIDER: { parseAuthRequest: async () => ({ redirectUri, scope: [], state: "s" }) } };
  const res = await pages.request("https://hevy.example/authorize", {}, env);
  return { status: res.status, html: await res.text() };
}

test("only Cloudflare's own callback counts as a portal", () => {
  assert.equal(identifyClient(PORTAL), "Cloudflare");
  for (const other of [
    PORTAL.replace("https:", "http:"),
    PORTAL.replace("oauth-callbacks.", "someone."), // any Cloudflare team has a name here
    PORTAL.replace("cloudflareaccess.com", "cloudflareaccess.com.evil.example"),
    PORTAL.replace("https://", "https://user@"),
    `${PORTAL}/more`,
    `${PORTAL}?next=https://evil.example`,
    "https://oauth-callbacks.cloudflareaccess.com/",
    "https://portal.example.com/servers-callback",
  ])
    assert.equal(identifyClient(other), null, other);
});

test("a portal's page says who could see the account, and offers no writing", async () => {
  const { status, html } = await connectPage(PORTAL);
  assert.equal(status, 200);
  assert.match(html, /Did someone send you this link\?/);
  assert.match(html, /anyone they let in, will be able to see your workouts/);
  assert.doesNotMatch(html, /can_write|read \+ write/i, "nor does the preview a pasted link shows");
  const own = await connectPage(CLAUDE);
  assert.match(own.html, /name="can_write" value="on"/);
  assert.doesNotMatch(own.html, /Did someone send you/);
});

test("a portal's connection is read only even when the form asks to write", async () => {
  const made = async (redirectUri) => {
    let grant;
    await approve({ redirectUri, completeAuthorization: async (o) => { grant = o; return { redirectTo: CODE_URL(redirectUri) }; } });
    return [grant.props.canWrite, grant.metadata.canWrite];
  };
  assert.deepEqual(await made(PORTAL), [false, false]);
  assert.deepEqual(await made(CLAUDE), [true, true]);
});
