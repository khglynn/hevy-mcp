/**
 * Two people, one server: can either ever reach the other's account?
 *
 * The same file sits in trakt-mcp, ynai (mcp/) and hevy-mcp, which grew from
 * one template, so all three face the same attempts. Change it in one, copy it
 * to the others. What differs per service (its pages, its upstream) is the
 * adapter in two-people.mjs.
 *
 * The Worker is the real one, run by wrangler's own test harness. Two things
 * make this more than a second smoke test: every request the Worker sends out
 * lands in the adapter's fake upstream, which knows whose key each call
 * carried; and the key store can be read and written directly, so "the key is
 * gone" is read off the store, and a write that lands late (a refresh
 * finishing after a disconnect) can be staged exactly instead of raced for.
 * No ports to clash over, no network, no real account.
 */

import { createHash, randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { createTestHarness } from "wrangler";

export const BASE = "https://connector.test";
export const CLIENT_REDIRECT = "https://claude.ai/api/mcp/auth_callback";

export const form = (o) => new URLSearchParams(o).toString();
/** Undo hono's HTML escaping, for a URL or JSON read out of a page. */
export const unescape = (h) =>
  h.replace(/&#39;/g, "'").replace(/&quot;|&#34;/g, '"').replace(/&amp;|&#38;/g, "&");
export const json = (status, body, headers = {}) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const b64url = (buf) => Buffer.from(buf).toString("base64url");

let passes = 0;
let failures = 0;
function check(name, cond, detail = "") {
  if (cond) passes++;
  else failures++;
  console.log(cond ? `  ok   ${name}` : `  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
}

async function startWorker(service) {
  const harness = createTestHarness({
    root: resolve(import.meta.dirname, ".."),
    workers: [{ configPath: "./wrangler.jsonc", secrets: service.secrets }],
  });
  // The harness sends the Worker's outgoing requests through this process's own
  // fetch, so this is the whole outside world from here on.
  globalThis.fetch = (url, init) => service.outbound(new Request(url, init), new URL(url));
  await harness.listen();
  const env = await harness.getWorker().getEnv();
  return { harness, kv: env.OAUTH_KV };
}

/**
 * `service`:
 *   secrets             the Worker's settings, all made up
 *   people              { alice, bob }, whatever the adapter needs about each
 *   outbound(req, url)  the fake upstream; answers for the real hosts only
 *   calls               [{ who, key }] for every upstream API call, in order
 *   strays              every outbound URL that was not the upstream's
 *   keys(who)           every upstream key ever handed out for that person
 *   expire(who)         from now on the upstream refuses that person's keys
 *   redirectAway        true: the upstream answers with a redirect elsewhere
 *   quoteKeys           true: the upstream refuses (422) with the key it was sent in the message
 *   signIn(app, who, authorizeUrl) → { redirectTo, status, replay? }
 *   read                { tool, args, shows(who) }: a read whose answer names its owner
 *   private             strings about a person that must stay out of the logs
 *   extra(t)            checks only this service has
 */
export async function twoPeople(service) {
  const { harness, kv } = await startWorker(service);
  /** Every answer the Worker gave, so the end can look for keys in all of them. */
  const answers = [];
  let ip = 0;
  const app = {
    async fetch(path, init = {}) {
      ip++;
      const headers = { "cf-connecting-ip": `10.1.${Math.floor(ip / 250)}.${(ip % 250) + 1}`, ...init.headers };
      const r = await harness.fetch(path.startsWith("http") ? path : BASE + path, { redirect: "manual", ...init, headers });
      const text = await r.text();
      answers.push(`${[...r.headers].map(([k, v]) => `${k}: ${v}`).join("\n")}\n${text}`);
      return { status: r.status, headers: r.headers, text };
    },
    post: (path, fields, headers = {}) =>
      app.fetch(path, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: form(fields) }),
  };
  const parse = (r) => {
    try {
      return JSON.parse(r.text);
    } catch {
      return {};
    }
  };
  const token = async (fields) => {
    const r = await app.post("/token", fields);
    return { status: r.status, body: parse(r) };
  };
  const register = async () => {
    const r = await app.fetch("/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "two-people", redirect_uris: [CLIENT_REDIRECT], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
    });
    return parse(r).client_id;
  };
  const mcp = async (bearer, method, params = {}, id = 1) => {
    const r = await app.fetch("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    const line = r.text.split("\n").find((l) => l.startsWith("data:"));
    let body = null;
    try {
      body = JSON.parse(line ? line.slice(5) : r.text);
    } catch {}
    return { status: r.status, id: body?.id, text: body?.result?.content?.[0]?.text ?? "", isError: body?.result?.isError === true };
  };
  const call = (bearer, name, args = {}, id = 1) => mcp(bearer, "tools/call", { name, arguments: args }, id);
  const read = (bearer, id) => call(bearer, service.read.tool, service.read.args ?? {}, id);
  const works = async (conn, who) => {
    const r = await read(conn.access);
    return r.status === 200 && !r.isError && r.text.includes(service.read.shows(who));
  };

  /** The browser's half of a connection: up to the code the app is handed. */
  const begin = (clientId) => {
    const verifier = b64url(randomBytes(32));
    const state = `app-state-${b64url(randomBytes(6))}`;
    const challenge = b64url(createHash("sha256").update(verifier).digest());
    return { clientId, verifier, state, url: `/authorize?${form({ client_id: clientId, redirect_uri: CLIENT_REDIRECT, response_type: "code", code_challenge: challenge, code_challenge_method: "S256", state })}` };
  };
  const codeOf = (redirectTo) => (redirectTo ? new URL(redirectTo).searchParams.get("code") : null);
  const exchange = (flow, code) =>
    token({ grant_type: "authorization_code", code: code ?? "", redirect_uri: CLIENT_REDIRECT, client_id: flow.clientId, code_verifier: flow.verifier });
  const refresh = (conn, over = {}) => token({ grant_type: "refresh_token", refresh_token: conn.refresh, client_id: conn.clientId, ...over });
  const asConn = (clientId, body) => {
    const [user, grant, secret] = (body.access_token ?? "::").split(":");
    return { clientId, access: body.access_token, refresh: body.refresh_token, user, grant, secret };
  };
  const connect = async (who, clientId) => {
    const flow = begin(clientId);
    const page = await service.signIn(app, who, flow.url);
    const code = codeOf(page.redirectTo);
    const t = await exchange(flow, code);
    if (t.status !== 200) throw new Error(`${who} could not connect: sign-in ${page.status}, token ${t.status} ${JSON.stringify(t.body)}`);
    return { ...asConn(clientId, t.body), code, flow, page };
  };

  const listKeys = async (prefix) => (await kv.list({ prefix })).keys.map((k) => k.name);
  const snapshot = async (prefixes) => {
    const out = [];
    for (const p of prefixes) for (const k of await listKeys(p)) out.push([k, await kv.get(k)]);
    return out;
  };
  const restore = async (records) => {
    for (const [k, v] of records) await kv.put(k, v, { expirationTtl: 3600 });
  };
  const recordsOf = (c) => [`grant:${c.user}:${c.grant}`, `token:${c.user}:${c.grant}:`];
  /** Everything at rest, gathered as it goes, so a key written and later deleted is still caught. */
  const atRest = [];
  const look = async () => atRest.push(...(await snapshot([""])).map(([k, v]) => `${k}=${v}`));

  try {
    console.log("\ntwo people, signing in at once");
    const clientId = await register();
    const otherApp = await register();
    const [a, b] = await Promise.all([connect("alice", clientId), connect("bob", clientId)]);
    check("both connect, as two different people", !!a.user && !!b.user && a.user !== b.user, `${a.user} ${b.user}`);
    check("alice's connection reads alice's account", await works(a, "alice"));
    check("bob's connection reads bob's account", await works(b, "bob"));
    await look();

    console.log("\nboth asking at the same moment");
    const before = service.calls.length;
    const many = await Promise.all(Array.from({ length: 40 }, (_, i) => read(i % 2 ? b.access : a.access, 7).then((r) => ({ r, who: i % 2 ? "bob" : "alice", other: i % 2 ? "alice" : "bob" }))));
    check("40 calls at once, all with the same request id: every answer is the asker's own", many.every(({ r, who, other }) => r.text.includes(service.read.shows(who)) && !r.text.includes(service.read.shows(other))));
    const sent = service.calls.slice(before);
    check("… and the upstream saw each person's own key, 20 times each", sent.filter((c) => c.who === "alice").length === 20 && sent.filter((c) => c.who === "bob").length === 20, JSON.stringify(sent.map((c) => c.who)));

    console.log("\nswapping ids");
    const mixes = [];
    for (const user of [a.user, b.user]) for (const grant of [a.grant, b.grant]) for (const secret of [a.secret, b.secret]) mixes.push(`${user}:${grant}:${secret}`);
    const forged = mixes.filter((t) => t !== a.access && t !== b.access);
    const forgedAnswers = await Promise.all(forged.map((t) => mcp(t, "tools/list")));
    check(`every mix of the two people's user id, connection id and secret is refused (${forged.length})`, forged.length === 6 && forgedAnswers.every((r) => r.status === 401), forgedAnswers.map((r) => r.status).join(","));
    const rs = (c) => c.refresh.split(":")[2];
    const forgedRefresh = await Promise.all([`${b.user}:${b.grant}:${rs(a)}`, `${a.user}:${b.grant}:${rs(a)}`, `${b.user}:${a.grant}:${rs(a)}`, a.access, `${b.user}:${b.grant}:${a.secret}`].map((t) => refresh({ clientId, refresh: t })));
    check("… and so is every such mix offered as a refresh token", forgedRefresh.every((r) => r.status === 400 && !r.body.access_token), forgedRefresh.map((r) => r.status).join(","));
    check("alice's refresh token is no good to another app", (await refresh(a, { client_id: otherApp })).status === 400);
    const reach = await call(a.access, "disconnect", { connection_id: b.grant });
    check("alice cannot disconnect bob by his connection id", reach.isError && (await works(b, "bob")), reach.text);
    const seen = await call(a.access, "list_connections");
    check("alice's list of connections names hers and not bob's", seen.text.includes(a.grant) && !seen.text.includes(b.grant) && !seen.text.includes(b.user), seen.text);
    await app.post("/token", { token: `${b.user}:${b.grant}:${rs(a)}`, client_id: clientId });
    await app.post("/token", { token: b.refresh, client_id: otherApp });
    check("a made-up or borrowed token cannot be used to cut bob off", await works(b, "bob"));

    console.log("\nreplaying an old sign-in");
    const flow = begin(clientId);
    const page = await service.signIn(app, "alice", flow.url);
    const code = codeOf(page.redirectTo);
    const wrongVerifier = await exchange({ ...flow, verifier: b.flow.verifier }, code);
    check("a stolen sign-in code is useless without the app's own secret half", wrongVerifier.status === 400 && !wrongVerifier.body.access_token, `${wrongVerifier.status}`);
    const first = await exchange(flow, code);
    const again = await exchange(flow, code);
    check("a sign-in code works once", first.status === 200 && again.status === 400 && !again.body.access_token, `${first.status} ${again.status}`);
    if (page.replay) {
      const replayed = await page.replay();
      check("… and the page it came from cannot be sent again", replayed.status === 400 && !/[?&;]code=/.test(replayed.text), `${replayed.status}`);
    }
    check("… with bob none the wiser", await works(b, "bob"));

    console.log("\nsigning in twice at once");
    const [a2, a3] = await Promise.all([connect("alice", clientId), connect("alice", clientId)]);
    check("the same person twice is two connections, both hers", a2.user === a.user && a3.user === a.user && a2.grant !== a3.grant && (await works(a2, "alice")) && (await works(a3, "alice")));
    const [ra, rb] = await Promise.all([refresh(a2), refresh(b)]);
    const a2b = asConn(clientId, ra.body);
    const b2 = asConn(clientId, rb.body);
    check("both people renewing at once each get their own connection back", ra.status === 200 && rb.status === 200 && (await works(a2b, "alice")) && (await works(b2, "bob")), `${ra.status} ${rb.status}`);
    await look();

    console.log("\nan expired sign-in");
    const [tokenKey] = (await listKeys(`token:${a3.user}:${a3.grant}:`)) ?? [];
    const record = JSON.parse(await kv.get(tokenKey));
    await kv.put(tokenKey, JSON.stringify({ ...record, expiresAt: Math.floor(Date.now() / 1000) - 5 }));
    check("an access token past its time is refused, even if its record is still there", (await mcp(a3.access, "tools/list")).status === 401);

    console.log("\ndisconnecting, and whether the key is really gone");
    const held = await snapshot(recordsOf(a2b));
    check("(a sealed copy of the key is in the store while connected)", held.length >= 2 && held.some(([k, v]) => k.startsWith("grant:") && JSON.parse(v).encryptedProps));
    const bye = await call(a2b.access, "disconnect");
    check("disconnect answers", !bye.isError && /Disconnected this app/.test(bye.text), bye.text);
    check("… and every sealed copy of that key is gone from the store", (await snapshot(recordsOf(a2b))).length === 0);
    check("… its token and its refresh token are dead", (await mcp(a2b.access, "tools/list")).status === 401 && (await refresh(a2b)).status === 400);
    // A refresh saves the connection back whatever happened meanwhile, and the
    // store can answer from a minute-old copy: put back what such a refresh writes.
    await restore(held);
    check("a renewal that lands after the disconnect does not bring it back", (await mcp(a2b.access, "tools/list")).status === 401);
    check("… and the sealed key it wrote is cleared again", (await snapshot(recordsOf(a2b))).length === 0, (await listKeys(`grant:${a2b.user}:${a2b.grant}`)).join(","));
    await restore(held);
    const late = await refresh(a2b);
    check("… nor can it be renewed", late.status === 400 && late.body.error === "invalid_grant", `${late.status} ${JSON.stringify(late.body).slice(0, 120)}`);
    check("… and again nothing of it is left", (await snapshot(recordsOf(a2b))).length === 0);
    check("alice's other app still works, and so does bob", (await works(a, "alice")) && (await works(b2, "bob")));

    console.log("\ndisconnecting everywhere");
    const a4 = await connect("alice", clientId);
    const missed = await snapshot(recordsOf(a4));
    const all = await call(a.access, "disconnect", { everywhere: true });
    check("disconnect everywhere answers", !all.isError && /Disconnected everywhere/.test(all.text), all.text);
    const left = [...(await snapshot([`grant:${a.user}:`, `token:${a.user}:`])).map(([k]) => k), ...(await listKeys("")).filter((k) => k.includes(a.user) && !/^(tomb|cutoff):/.test(k))];
    check("nothing of alice is left in the store but the note that she left", left.length === 0, left.join(","));
    // The store's listing can miss a connection made moments ago. Stage one it
    // missed: still there, and no note against it by name.
    for (const k of await listKeys(`tomb:${a4.user}:${a4.grant}`)) await kv.delete(k);
    await restore(missed);
    check("a connection the clean-up never saw is refused all the same", (await mcp(a4.access, "tools/list")).status === 401);
    await restore(missed);
    check("… and cannot be renewed", (await refresh(a4)).status === 400);
    check("bob never noticed", await works(b2, "bob"));
    // The cut-off is a time, so a sign-in in the same millisecond would be on the wrong side of it.
    await new Promise((r) => setTimeout(r, 5));
    const back = await connect("alice", clientId);
    check("alice can come back", await works(back, "alice"));

    console.log("\na key the upstream no longer accepts");
    await look();
    service.expire("alice");
    const dead = await read(back.access);
    check("alice is told, in words", dead.isError && /no longer (accepts|works)/.test(dead.text), dead.text);
    check("… and that connection is closed", (await mcp(back.access, "tools/list")).status === 401 && (await snapshot(recordsOf(back))).length === 0);
    check("… while bob's is not", await works(b2, "bob"));

    if (service.extra) await service.extra({ app, check, begin, connect, codeOf, exchange, refresh, asConn, works, mcp, call, read, kv, clientId, bob: b2 });

    console.log("\nan upstream that sends us somewhere else, or quotes the key in its errors");
    const b3 = await connect("bob", clientId);
    service.quoteKeys = true;
    const quoted = await read(b3.access);
    await call(b3.access, "whoami"); // some look the person up on a path of its own
    await service.signIn(app, "bob", begin(clientId).url);
    service.quoteKeys = false;
    check("(the upstream's error did reach the caller)", quoted.isError, quoted.text);
    service.redirectAway = true;
    await read(b3.access);
    await refresh(b3);
    service.redirectAway = false;
    check("a redirect is not followed, so no key goes along with it", service.strays.length === 0, service.strays.join(" "));

    console.log("\nwhere a key could show up");
    await look();
    await new Promise((r) => setTimeout(r, 200)); // the runtime's output arrives a beat later
    const log = harness.getLogs().map((l) => l.message).join("\n");
    const keys = [...service.keys("alice"), ...service.keys("bob"), ...service.serverSecrets];
    const ours = [a, b, a2, a3, a2b, b2, a4, back, b3].flatMap((c) => [c.access, c.refresh, c.code]).filter(Boolean);
    const found = (hay, needles) => needles.filter((n) => hay.includes(n)).length;
    check(`(${keys.length} keys and ${ours.length} tokens to look for, ${answers.length} answers, ${atRest.length} stored records, log on)`, keys.length > 1 && ours.length > 15 && /"event":/.test(log));
    check("no key in any page, answer or error", found(answers.join("\n"), keys) === 0, `${found(answers.join("\n"), keys)} found`);
    check("no key or token in the log", found(log, [...keys, ...ours]) === 0, `${found(log, [...keys, ...ours])} found`);
    check("… nor the pieces of one", found(log, ours.map((t) => t.split(":")[2])) === 0);
    check("… nor who anyone is", found(log, service.private) === 0);
    check("no key or token readable in the store", found(atRest.join("\n"), [...keys, ...ours]) === 0, `${found(atRest.join("\n"), [...keys, ...ours])} found`);
    check("each token was shown once, to the app it was made for", ours.every((t) => answers.filter((x) => x.includes(t) || x.includes(encodeURIComponent(t))).length === 1));
  } catch (e) {
    failures++;
    console.error("\ntwo-people crashed:", e);
    harness.debug();
  } finally {
    await harness.close();
  }
  console.log(`\n${passes + failures} checks run\n${failures ? `${failures} check(s) FAILED` : "all checks passed"}`);
  process.exit(failures ? 1 : 0);
}
