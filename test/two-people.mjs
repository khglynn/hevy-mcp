#!/usr/bin/env node
/** Two people on one hevy-mcp: `npm run test:two-people`. The attempts are in two-people-core.mjs; this is Hevy's side. */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { form, json, twoPeople, unescape } from "./two-people-core.mjs";

const people = {
  alice: { id: randomUUID(), name: "Alice Example", key: randomUUID(), folder: "Alice's leg days" },
  bob: { id: randomUUID(), name: "Bob Example", key: randomUUID(), folder: "Bob's bench plan" },
  // Only for the privacy checks, which need someone with no history here.
  carol: { id: randomUUID(), name: "Carol Example", key: randomUUID(), folder: "Carol's pull day" },
};
const dead = new Set();
const whose = (key) => Object.keys(people).find((w) => people[w].key === key && !dead.has(w));

const service = {
  // Open, as the real one runs, and no operator's name in the words, whatever a local .dev.vars says (CI writes one).
  secrets: { MCP_INVITE_CODE: "", OPERATOR_NAME: "" },
  serverSecrets: [],
  private: Object.values(people).flatMap((p) => [p.id, p.name, p.folder]),
  calls: [],
  strays: [],
  redirectAway: false,
  keys: (who) => [people[who].key],
  expire: (who) => dead.add(who),
  read: { tool: "get_routine_folders", shows: (who) => people[who].folder },

  async outbound(req, url) {
    const key = req.headers.get("api-key") ?? "";
    if (url.host !== "api.hevyapp.com") {
      service.strays.push(`${url.href} api-key: ${key}`);
      return json(200, {});
    }
    if (service.redirectAway) return new Response(null, { status: 307, headers: { location: "https://elsewhere.example/" } });
    if (service.quoteKeys) return new Response(`cannot use ${key}`, { status: 422 });
    const who = whose(key);
    service.calls.push({ who, key });
    if (!who) return new Response("InvalidApiKey", { status: 401 });
    if (url.pathname === "/v1/user/info") return json(200, { data: { id: people[who].id, name: people[who].name, url: "https://hevy.com/user/x" } });
    if (url.pathname === "/v1/routine_folders") return json(200, { page: 1, page_count: 1, routine_folders: [{ id: 1, title: people[who].folder }] });
    if (url.pathname === "/v1/exercise_templates") return json(200, { page: 1, page_count: 1, exercise_templates: [{ id: "T1", title: `${people[who].folder} squat`, is_custom: true }] });
    return json(404, { error: "not found" });
  },

  /** The page asks for the key itself, and carries the app's request in a hidden field. */
  async signIn(app, who, authorizeUrl) {
    const page = await app.fetch(authorizeUrl);
    const oauthReqInfo = unescape(page.text.match(/name="oauthReqInfo" value="([^"]+)"/)?.[1] ?? "");
    const done = await app.post("/approve", { oauthReqInfo, hevy_key: people[who].key });
    return { status: done.status, redirectTo: unescape(done.text.match(/url=(https:[^"]+)"/)?.[1] ?? "") };
  },

  async extra({ app, check, begin, call, bob, connect, asConn, kv, clientId }) {
    console.log("\nwhat this server keeps for a while");
    dead.clear();
    const alice = await connect("alice", clientId);
    const own = await call(alice.access, "search_exercise_templates", { query: "squat" });
    const his = await call(bob.access, "search_exercise_templates", { query: "squat" });
    const hersAgain = await call(alice.access, "search_exercise_templates", { query: "squat" });
    check("the saved exercise list is each person's own", [own, hersAgain].every((r) => r.text.includes(people.alice.folder) && !r.text.includes(people.bob.folder)) && his.text.includes(people.bob.folder) && !his.text.includes(people.alice.folder));

    console.log("\nwhat stays after a disconnect, and what the privacy page says about it");
    // The words are quoted here so that changing what is kept, or the words, fails until both are looked at.
    const promises = [
      `Disconnecting one app deletes that connection and the encrypted key stored with it. Your name, the dates you first and last connected, and the fingerprints of your account and key stay for up to a year after you last connected. Saying "disconnect from Hevy everywhere" in any app but a Cloudflare MCP portal deletes your name, those dates and the key's fingerprint too.`,
      `Either way, a note that the connection ended stays for up to a year: a one-way fingerprint of your account, the connection's id, and the time. Never your key or name.`,
      `Tell your assistant "disconnect from Hevy". Removes that app's connection and its copy of your key; other apps you connected keep working. Say "disconnect from Hevy everywhere" to remove every app and every stored copy of your key, and your name with them.`,
      `Connected through a Cloudflare MCP portal? It can remove only its own connection, because other people may be using it. To remove every app and your name, say "disconnect from Hevy everywhere" in another app you connected. If the portal is your only connection, connect another app first, or ask the person who runs this server to remove you.`,
      `Or revoke the key on Hevy's Developer page. It stops working everywhere at once; this server drops its copy the next time an app tries to use it. Your name stays for up to a year; to remove that too, disconnect everywhere first.`,
    ];
    /** A paragraph a line, without the HTML or the Markdown round the words. */
    const lines = (text) => text.replace(/<[^>]+>|\*\*|^- /gm, "").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").split("\n").map((l) => l.trim());
    const served = lines(unescape((await app.fetch("/privacy")).text));
    const written = lines(readFileSync(new URL("../PRIVACY.md", import.meta.url), "utf8"));
    const missing = promises.filter((p) => !served.includes(p) || !written.includes(p));
    check("the page and PRIVACY.md say it in the same words", missing.length === 0, missing.join(" | "));

    const carol = await connect("carol", clientId);
    await call(carol.access, "search_exercise_templates", { query: "squat" });
    /** Everything stored that names her, by her account's fingerprint. */
    const about = async () => {
      const out = [];
      for (const k of (await kv.list()).keys) {
        const value = await kv.get(k.name);
        if (`${k.name}=${value}`.includes(carol.user)) out.push({ kind: k.name.split(":")[0], name: k.name, value, days: (k.expiration - Date.now() / 1000) / 86400 });
      }
      return out.sort((x, y) => x.name.localeCompare(y.name));
    };
    const kinds = (records) => [...new Set(records.map((r) => r.kind))].join(" ");
    const isNote = (r) => (r.kind === "tomb" || r.kind === "cutoff") && !Number.isNaN(Date.parse(r.value)) && !`${r.name}${r.value}`.includes(people.carol.name);

    check("(while connected, the connection and its sealed key are stored)", kinds(await about()) === "grant member memberkey token tplcache", kinds(await about()));
    await call(carol.access, "disconnect");
    const after = await about();
    check("disconnecting one app: the connection is gone; name, dates, fingerprints, the six-hour list and the note stay", kinds(after) === "member memberkey tomb tplcache", kinds(after));
    const member = JSON.parse(after.find((r) => r.kind === "member").value);
    check("… the record that stays is a name and two dates, no more", Object.keys(member).sort().join(" ") === "firstConnectedAt lastConnectedAt name" && member.name === people.carol.name, Object.keys(member).join(" "));
    check("… the note is her account's fingerprint, the connection's id and a time", after.filter((r) => r.kind === "tomb").every((r) => isNote(r) && r.name === `tomb:${carol.user}:${carol.grant}`));
    check("… and all of it ends within a year, the list within six hours", after.every((r) => r.days > 0 && r.days <= (r.kind === "tplcache" ? 0.2501 : 365.01)), after.map((r) => `${r.kind} ${r.days}`).join(", "));

    const again = await connect("carol", clientId);
    await call(again.access, "disconnect", { everywhere: true });
    const last = await about();
    check("disconnecting everywhere: only notes stay, for up to a year, with no name in them", kinds(last) === "cutoff tomb" && last.every((r) => isNote(r) && r.days > 0 && r.days <= 365.01), kinds(last));

    console.log("\na sign-in form someone tampered with");
    const page = await app.fetch(begin(clientId).url);
    const info = JSON.parse(unescape(page.text.match(/name="oauthReqInfo" value="([^"]+)"/)?.[1] ?? "{}"));
    const elsewhere = await app.post("/approve", { oauthReqInfo: JSON.stringify({ ...info, redirectUri: "https://elsewhere.example/cb" }), hevy_key: people.alice.key });
    check("a form pointed at another address is refused", elsewhere.status === 403 && !/[?&;]code=/.test(elsewhere.text), `${elsewhere.status}`);
    const wrongApp = await app.post("/approve", { oauthReqInfo: JSON.stringify({ ...info, clientId: "no-such-app" }), hevy_key: people.alice.key });
    check("… and so is one for an app that never registered", wrongApp.status >= 400 && !/[?&;]code=/.test(wrongApp.text), `${wrongApp.status}`);
    const badKey = await app.post("/approve", { oauthReqInfo: JSON.stringify(info), hevy_key: `${people.alice.key}x` });
    check("a mistyped key is not shown back on the page", badKey.status === 400 && !badKey.text.includes(people.alice.key), `${badKey.status}`);

    console.log("\na Cloudflare MCP portal, from registering to the tools it is given");
    const portal = "https://oauth-callbacks.cloudflareaccess.com/cdn-cgi/access/outbound-oauth-callback";
    const register = async (redirect_uris) => {
      const body = JSON.stringify({ client_name: "portal", redirect_uris, token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] });
      const r = await app.fetch("/register", { method: "POST", headers: { "content-type": "application/json" }, body });
      return { status: r.status, id: JSON.parse(r.text).client_id };
    };
    const mixed = await register([portal, "https://elsewhere.example/cb"]);
    check("it can't bring an unknown address in with its own", mixed.status === 400, `${mixed.status}`);
    const { status: registered, id } = await register([portal]);
    check("it can register", registered === 201, `${registered}`);
    const throughPortal = async (who) => {
      const verifier = randomBytes(32).toString("base64url");
      const code_challenge = createHash("sha256").update(verifier).digest("base64url");
      const asked = await app.fetch(`/authorize?${form({ client_id: id, redirect_uri: portal, response_type: "code", code_challenge, code_challenge_method: "S256", state: "s" })}`);
      const oauthReqInfo = unescape(asked.text.match(/name="oauthReqInfo" value="([^"]+)"/)?.[1] ?? "");
      const done = await app.post("/approve", { oauthReqInfo, hevy_key: people[who].key, can_write: "on" });
      const back = unescape(done.text.match(/url=(https:[^"]+)"/)?.[1] ?? "");
      const code = back ? new URL(back).searchParams.get("code") : "";
      const t = await app.post("/token", { grant_type: "authorization_code", code, redirect_uri: portal, client_id: id, code_verifier: verifier });
      return { ...asConn(id, JSON.parse(t.text)), back };
    };
    const toolsOf = async (conn) => {
      const listed = await app.fetch("/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${conn.access}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      const line = listed.text.split("\n").find((l) => l.startsWith("data:"));
      return JSON.parse(line ? line.slice(5) : listed.text).result.tools;
    };
    const isOver = async (conn) => (await call(conn.access, "get_routine_folders")).status === 401;

    const hers = await throughPortal("alice");
    check("the code goes to Cloudflare's address", hers.back.startsWith(`${portal}?`), hers.back.split("?")[0]);
    check("it reads her account", (await call(hers.access, "get_routine_folders")).text.includes(people.alice.folder));
    const names = (await toolsOf(hers)).map((t) => t.name);
    check("it is given no tool that writes, though the form asked for writing", names.includes("get_workouts") && !names.some((t) => /^(create|update)_/.test(t)), names.join(" "));
    const everywhere = await call(hers.access, "disconnect", { everywhere: true });
    const another = await call(hers.access, "disconnect", { connection_id: alice.grant });
    check("it can't sign her other apps out", everywhere.isError && another.isError && !(await call(alice.access, "get_routine_folders")).isError, `${everywhere.text} ${another.text}`);
    const itself = await call(hers.access, "disconnect");
    check("it can end itself", !itself.isError && (await isOver(hers)), itself.text);

    console.log("\nleaving, when a portal is the only connection someone has");
    // Carol left everywhere above, so only notes are kept about her until she signs in through the portal.
    const only = await throughPortal("carol");
    const disconnectTool = JSON.stringify((await toolsOf(only)).find((t) => t.name === "disconnect"));
    const list = await call(only.access, "list_connections");
    const refused = await call(only.access, "disconnect", { everywhere: true });
    check("asking it to disconnect everywhere changes nothing", refused.isError && /nothing was changed/.test(refused.text) && kinds(await about()) === "cutoff grant member memberkey token tomb", kinds(await about()));
    const ended = await call(only.access, "disconnect");
    const stays = await about();
    check("it ends itself, its copy of the key goes, and it says the name stays, which it does", (await isOver(only)) && /The name stays here for up to a year/.test(ended.text) && kinds(stays) === "cutoff member memberkey tomb" && stays.some((r) => r.value.includes(people.carol.name)), `${kinds(stays)} ${ended.text}`);
    const told = [disconnectTool, list.text, refused.text, ended.text].map((t) => t.replaceAll('\\"', '"'));
    check("everything it is told names the way out, and nothing offers what it would refuse", told.every((t) => /say "disconnect from Hevy everywhere" in another app .*, or ask the person who runs this server to remove you/.test(t) && !/everywhere=true/.test(t)), told.join(" | "));
    const ownWords = [JSON.stringify(await toolsOf(alice)), (await call(alice.access, "list_connections")).text];
    check("… while her own app is still offered it", ownWords.every((t) => /everywhere=true/.test(t) && !/portal/i.test(t)));

    const reopened = await throughPortal("carol");
    const herApp = await connect("carol", clientId);
    const gone = await call(herApp.access, "disconnect", { everywhere: true });
    const nothing = await about();
    check("the way out works: said in an app she connects for it, the portal is cut off too and only notes stay, with no name", !gone.isError && (await isOver(reopened)) && kinds(nothing) === "cutoff tomb" && nothing.every(isNote), kinds(nothing));

    const withDeadKey = await throughPortal("carol");
    dead.add("carol");
    const answer = await call(withDeadKey.access, "get_routine_folders");
    const kept = await about();
    check("a key revoked at Hevy ends the portal, but the name stays, as the page says", answer.isError && (await isOver(withDeadKey)) && kinds(kept) === "cutoff member tomb" && kept.some((r) => r.value.includes(people.carol.name)), `${kinds(kept)} ${answer.text}`);
  },
};

await twoPeople(service);
