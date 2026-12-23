#!/usr/bin/env node
/** Two people on one hevy-mcp: `npm run test:two-people`. The attempts are in two-people-core.mjs; this is Hevy's side. */

import { randomUUID } from "node:crypto";
import { json, twoPeople, unescape } from "./two-people-core.mjs";

const people = {
  alice: { id: randomUUID(), name: "Alice Example", key: randomUUID(), folder: "Alice's leg days" },
  bob: { id: randomUUID(), name: "Bob Example", key: randomUUID(), folder: "Bob's bench plan" },
};
const dead = new Set();
const whose = (key) => Object.keys(people).find((w) => people[w].key === key && !dead.has(w));

const service = {
  // Open, as the real one runs, whatever a local .dev.vars says (CI writes one).
  secrets: { MCP_INVITE_CODE: "" },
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

  async extra({ app, check, begin, call, bob, connect, clientId }) {
    console.log("\nwhat this server keeps for a while");
    dead.clear();
    const alice = await connect("alice", clientId);
    const own = await call(alice.access, "search_exercise_templates", { query: "squat" });
    const his = await call(bob.access, "search_exercise_templates", { query: "squat" });
    const hersAgain = await call(alice.access, "search_exercise_templates", { query: "squat" });
    check("the saved exercise list is each person's own", [own, hersAgain].every((r) => r.text.includes(people.alice.folder) && !r.text.includes(people.bob.folder)) && his.text.includes(people.bob.folder) && !his.text.includes(people.alice.folder));

    console.log("\na sign-in form someone tampered with");
    const page = await app.fetch(begin(clientId).url);
    const info = JSON.parse(unescape(page.text.match(/name="oauthReqInfo" value="([^"]+)"/)?.[1] ?? "{}"));
    const elsewhere = await app.post("/approve", { oauthReqInfo: JSON.stringify({ ...info, redirectUri: "https://elsewhere.example/cb" }), hevy_key: people.alice.key });
    check("a form pointed at another address is refused", elsewhere.status === 403 && !/[?&;]code=/.test(elsewhere.text), `${elsewhere.status}`);
    const wrongApp = await app.post("/approve", { oauthReqInfo: JSON.stringify({ ...info, clientId: "no-such-app" }), hevy_key: people.alice.key });
    check("… and so is one for an app that never registered", wrongApp.status >= 400 && !/[?&;]code=/.test(wrongApp.text), `${wrongApp.status}`);
    const badKey = await app.post("/approve", { oauthReqInfo: JSON.stringify(info), hevy_key: `${people.alice.key}x` });
    check("a mistyped key is not shown back on the page", badKey.status === 400 && !badKey.text.includes(people.alice.key), `${badKey.status}`);
  },
};

await twoPeople(service);
