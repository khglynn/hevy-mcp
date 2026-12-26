// Unit tests for exercise search, and for what a save says when Hevy confirms
// it, doesn't, or answers something odd: no network, no key, no wrangler. Hevy
// is a fake `fetch`; the per-user cache is a Map. The save tests call the tools
// themselves, so they check the words Claude reads. Run with `npm run test:unit`
// (Node 22.18 or newer, which imports the TypeScript source directly).
import { registerHooks } from "node:module";
import { test } from "node:test";
import assert from "node:assert/strict";
import { InMemoryTransport } from "@modelcontextprotocol/server";

// The source imports its neighbours without ".ts", as wrangler's bundler allows and Node doesn't.
const SRC = new URL("../src/", import.meta.url).href;
registerHooks({
  resolve: (specifier, context, next) =>
    next(specifier.startsWith("./") && context.parentURL?.startsWith(SRC) ? `${specifier}.ts` : specifier, context),
});
const { HevyClient } = await import("../src/hevy.ts");
const { buildServer, PROPS_VERSION } = await import("../src/mcp.ts");

/** A fake Hevy holding `count` templates; records each page it was asked for. */
function fakeHevy(count) {
  const library = Array.from({ length: count }, (_, i) => ({
    id: `T${String(i + 1).padStart(4, "0")}`,
    title: i === count - 1 ? "Walking Lunge" : `Exercise ${i + 1}`,
  }));
  const pagesAsked = [];
  const fetchImpl = async (url) => {
    const u = new URL(url);
    assert.equal(u.pathname, "/v1/exercise_templates");
    const page = Number(u.searchParams.get("page"));
    const pageSize = Number(u.searchParams.get("pageSize"));
    pagesAsked.push(page);
    const body = {
      page,
      page_count: Math.ceil(library.length / pageSize),
      exercise_templates: library.slice((page - 1) * pageSize, page * pageSize),
    };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  return { library, pagesAsked, fetchImpl };
}

function fakeCache() {
  const store = new Map();
  return {
    store,
    cache: {
      key: "tplcache:test-user",
      ttlSeconds: 60,
      kv: {
        get: async (key) => (store.has(key) ? JSON.parse(store.get(key)) : null),
        put: async (key, value) => void store.set(key, value),
        delete: async (key) => void store.delete(key),
      },
    },
  };
}

async function withFetch(fetchImpl, run) {
  const real = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    return await run();
  } finally {
    globalThis.fetch = real;
  }
}

test("a library past 600 templates is searched whole", async () => {
  const hevy = fakeHevy(860);
  await withFetch(hevy.fetchImpl, async () => {
    const found = await new HevyClient("key").searchExerciseTemplates({ query: "walking lunge" });
    // The match is template 860 of 860: the old six-page stop never saw it.
    assert.equal(found.total, 1);
    assert.equal(found.exercise_templates[0].id, "T0860");
    assert.equal(found.note, undefined);
    assert.deepEqual(hevy.pagesAsked, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });
});

test("paging walks every template once, and says how many pages there are", async () => {
  const hevy = fakeHevy(860);
  const { cache } = fakeCache();
  await withFetch(hevy.fetchImpl, async () => {
    const seen = [];
    let page = 1;
    let pageCount = 1;
    do {
      const got = await new HevyClient("key", cache).searchExerciseTemplates({ limit: 100, page });
      assert.equal(got.page, page);
      assert.equal(got.total, 860);
      pageCount = got.page_count;
      seen.push(...got.exercise_templates.map((t) => t.id));
      page++;
    } while (page <= pageCount);
    assert.equal(pageCount, 9);
    assert.deepEqual(seen, hevy.library.map((t) => t.id));
    // Nine tool calls, one read of Hevy: the rest came from the cache.
    assert.deepEqual(hevy.pagesAsked, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });
});

test("the default is the first 20, and a page past the end is empty, not an error", async () => {
  const hevy = fakeHevy(45);
  await withFetch(hevy.fetchImpl, async () => {
    const first = await new HevyClient("key").searchExerciseTemplates({ query: "exercise" });
    assert.equal(first.exercise_templates.length, 20);
    assert.deepEqual([first.page, first.page_count, first.total], [1, 3, 44]);
    const past = await new HevyClient("key").searchExerciseTemplates({ query: "exercise", page: 4 });
    assert.deepEqual(past.exercise_templates, []);
    const none = await new HevyClient("key").searchExerciseTemplates({ query: "no such thing" });
    assert.deepEqual([none.page_count, none.total, none.exercise_templates.length], [1, 0, 0]);
  });
});

test("a cached list from before this change (a bare array, maybe cut at 600) is read again", async () => {
  const hevy = fakeHevy(860);
  const { cache, store } = fakeCache();
  store.set(cache.key, JSON.stringify(hevy.library.slice(0, 600)));
  await withFetch(hevy.fetchImpl, async () => {
    const found = await new HevyClient("key", cache).searchExerciseTemplates({ query: "walking lunge" });
    assert.equal(found.total, 1);
    assert.equal(hevy.pagesAsked.length, 9);
    assert.equal(JSON.parse(store.get(cache.key)).templates.length, 860);
  });
});

test("a library too big to read whole says so instead of looking complete", async () => {
  const hevy = fakeHevy(2100);
  const { cache } = fakeCache();
  await withFetch(hevy.fetchImpl, async () => {
    const found = await new HevyClient("key", cache).searchExerciseTemplates({ query: "walking lunge" });
    assert.equal(found.total, 0);
    assert.match(found.note, /only the first 2000 were searched/);
    assert.equal(hevy.pagesAsked.length, 20);
    // The warning survives the cache.
    const again = await new HevyClient("key", cache).searchExerciseTemplates({ query: "walking lunge" });
    assert.match(again.note, /only the first 2000 were searched/);
    assert.equal(hevy.pagesAsked.length, 20);
  });
});

// ---------- what a save says ----------

/** Ask this server's own tools something, as an app does, with `fetchImpl` as Hevy. */
async function ask(method, params, fetchImpl, kv = fakeCache().cache.kv) {
  const server = buildServer({
    env: { OAUTH_KV: kv },
    origin: "https://hevy.example",
    props: { v: PROPS_VERSION, hevyApiKey: "key", keyFingerprint: "f", hevyUserId: "test-user", name: "Sam", canWrite: true, client: "Claude" },
  });
  const [app, wire] = InMemoryTransport.createLinkedPair();
  const answers = new Map();
  app.onmessage = (m) => answers.get(m.id)?.(m.result ?? m.error);
  await app.start();
  await server.connect(wire);
  const send = (id, method, params) =>
    new Promise((resolve) => {
      answers.set(id, resolve);
      void app.send({ jsonrpc: "2.0", id, method, params });
    });
  try {
    await send(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    return await withFetch(fetchImpl, () => send(2, method, params));
  } finally {
    await server.close();
  }
}

async function callTool(name, args, fetchImpl, kv) {
  const { content, isError = false } = await ask("tools/call", { name, arguments: args }, fetchImpl, kv);
  return { text: content[0].text, isError };
}

/** Express sends bare text and error pages alike as text/html, so nothing but the text tells them apart. */
const says = (body, status = 200) => async () => new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });

const ERROR_PAGE = "<!DOCTYPE html><html><head><title>Error</title></head><body><pre>Application error 503</pre></body></html>";
const NOT_CONFIRMED = /^Hevy did not confirm whether it saved your change\. Check the Hevy app before trying again/;
const NEW_ID = "ab09c224-8f3e-4d1a-9c2b-0e5f6a7b8c9d";

const workout = { title: "Legs", start_time: "2026-12-01T18:00:00Z", end_time: "2026-12-01T19:00:00Z", exercises: [] };
const exercise = { title: "Wall Slides", exercise_type: "reps_only", equipment_category: "none", muscle_group: "shoulders" };
const SAVES = {
  create_workout: workout,
  create_private_workout: workout,
  update_workout: { workoutId: "w1", ...workout },
  create_routine: { title: "A", exercises: [] },
  update_routine: { routineId: "r1", title: "A", notes: null, exercises: [] },
  create_routine_folder: { title: "Block 1" },
  create_exercise_template: exercise,
  create_body_measurement: { date: "2026-12-01", weight_kg: 80 },
  update_body_measurement: { date: "2026-12-01", weight_kg: 80 },
};

test("the list of saves below is every tool that writes to Hevy", async () => {
  const { tools } = await ask("tools/list", {}, says("{}"));
  const writes = tools.filter((t) => !t.annotations.readOnlyHint && t.name !== "disconnect").map((t) => t.name);
  assert.deepEqual(writes.sort(), Object.keys(SAVES).sort());
});

for (const [tool, args] of Object.entries(SAVES)) {
  test(`${tool}: an answer that doesn't confirm the save says so, and never "try again"`, async () => {
    for (const [what, hevy] of [
      ["an error page sent as a success", says(ERROR_PAGE)],
      ["an error page", says(ERROR_PAGE, 503)],
      ["a redirect", says("", 302)],
      ["a dropped connection", async () => { throw new Error("internal error; reference = abc"); }],
    ]) {
      const { text, isError } = await callTool(tool, args, hevy);
      assert.equal(isError, true, what);
      assert.match(text, NOT_CONFIRMED, what);
    }
  });
}

test("a saved body measurement reads as saved, though Hevy sends nothing back for it", async () => {
  for (const body of ["", "OK", "Created"]) {
    for (const tool of ["create_body_measurement", "update_body_measurement"]) {
      assert.deepEqual(await callTool(tool, SAVES[tool], says(body)), { text: "Saved in Hevy.", isError: false });
    }
  }
});

test("a saved workout comes back as Hevy sent it, and a no from Hevy keeps its reason", async () => {
  const saved = await callTool("create_workout", workout, says(JSON.stringify({ workout: [{ id: "w9" }] }), 201));
  assert.deepEqual([saved.isError, JSON.parse(saved.text)], [false, { workout: [{ id: "w9" }] }]);
  const refused = await callTool("create_workout", workout, says(JSON.stringify({ error: "end_time is before start_time" }), 400));
  assert.deepEqual([refused.isError, /end_time is before start_time/.test(refused.text)], [true, true]);
});

// Hevy answers a created exercise with its bare id as text; its spec says {"id": ...}. Read as JSON, that id made
// the tool report a failure after Hevy had saved the exercise, so each retry saved another copy (2026-12-13/14).
for (const [what, body, id] of [
  ["a bare uuid", NEW_ID, NEW_ID],
  ["a uuid that starts with digits", "9a5d2975-15b8-4049-a1e5-1b19c413be19\n", "9a5d2975-15b8-4049-a1e5-1b19c413be19"],
  ["a uuid that starts with 0 and a digit", "03f1c2d4-15b8-4049-a1e5-1b19c413be19", "03f1c2d4-15b8-4049-a1e5-1b19c413be19"],
  ["a uuid in quotes", JSON.stringify(NEW_ID), NEW_ID],
  ["the spec's JSON", JSON.stringify({ id: 123 }), 123],
]) {
  test(`creating an exercise reads ${what} as its id, and forgets the cached library`, async () => {
    const { store, cache } = fakeCache();
    store.set(cache.key, JSON.stringify({ v: 2, templates: [], complete: true }));
    const sent = [];
    const fetchImpl = async (url, init) => {
      sent.push([init.method, new URL(url).pathname, JSON.parse(init.body)]);
      return says(body)();
    };
    const { text, isError } = await callTool("create_exercise_template", exercise, fetchImpl, cache.kv);
    assert.deepEqual([isError, JSON.parse(text)], [false, { id }]);
    assert.deepEqual(sent, [["POST", "/v1/exercise_templates", { exercise }]]);
    assert.equal(store.has(cache.key), false);
  });
}

test("a created exercise with no id in the answer isn't confirmed, and the next search asks Hevy", async () => {
  for (const body of ["", "OK", "{}", JSON.stringify({ error: "nope" }), ERROR_PAGE]) {
    const { store, cache } = fakeCache();
    store.set(cache.key, JSON.stringify({ v: 2, templates: [], complete: true }));
    const { text, isError } = await callTool("create_exercise_template", exercise, says(body), cache.kv);
    assert.equal(isError, true, body);
    assert.match(text, NOT_CONFIRMED, body);
    // It may have been saved, so the old list can't be the one that says it wasn't.
    assert.equal(store.has(cache.key), false, body);
  }
});

test("an exercise Hevy refuses leaves the cached library alone: nothing was saved", async () => {
  const { store, cache } = fakeCache();
  store.set(cache.key, JSON.stringify({ v: 2, templates: [], complete: true }));
  const { text, isError } = await callTool("create_exercise_template", exercise, says(JSON.stringify({ error: "bad muscle_group" }), 400), cache.kv);
  assert.deepEqual([isError, /bad muscle_group/.test(text)], [true, true]);
  assert.equal(store.has(cache.key), true);
});

test("the log says which save came back unreadable and how it began, and no more of it", async (t) => {
  const lines = t.mock.method(console, "log", () => {}).mock;
  await callTool("create_workout", workout, says('{"workout":[{"title":"Knee rehab, week 3"'));
  await callTool("create_workout", workout, says("key and then some"));
  const [cut, leaky] = lines.calls.map((c) => JSON.parse(c.arguments[0]));
  assert.deepEqual([cut.event, cut.tool, cut.status, cut.write], ["hevy.upstream_failure", "create_workout", 200, true]);
  assert.equal(cut.answer, 'not JSON: 41 characters, starting "{\\"workout\\":["');
  assert.match(leaky.answer, /starting "\[key\] and th"$/); // the made-up Hevy key here is "key"
});

test("a cache that can't be cleared never costs the new exercise its id", async () => {
  const { cache } = fakeCache();
  let tries = 0;
  const kv = { ...cache.kv, delete: async () => { tries++; throw new Error("KV DELETE failed: 429 Too Many Requests"); } };
  const { text, isError } = await callTool("create_exercise_template", exercise, says(NEW_ID), kv);
  const { id, note } = JSON.parse(text);
  assert.deepEqual([isError, id, tries], [false, NEW_ID, 2]);
  assert.match(note, /saved this exercise.*do not create it again/);
});

test("two exercises made at once: the second clear waits out KV's one write a second", async () => {
  const { store, cache } = fakeCache();
  store.set(cache.key, JSON.stringify({ v: 2, templates: [], complete: true }));
  let last = -Infinity;
  const kv = {
    ...cache.kv,
    delete: async (key) => {
      if (Date.now() - last < 1_000) throw new Error("KV DELETE failed: 429 Too Many Requests");
      last = Date.now();
      store.delete(key);
    },
  };
  const both = await withFetch(says(NEW_ID), () =>
    Promise.all([1, 2].map(() => new HevyClient("key", { ...cache, kv }).createExerciseTemplate(exercise))));
  assert.deepEqual(both, [{ id: NEW_ID }, { id: NEW_ID }]);
  assert.equal(store.has(cache.key), false);
});

test("a read that isn't JSON still fails, so a garbled page is never cached as a short list", async () => {
  const { store, cache } = fakeCache();
  const fetchImpl = async () => new Response("<html>maintenance</html>", { status: 200 });
  await withFetch(fetchImpl, async () => {
    await assert.rejects(new HevyClient("key", cache).searchExerciseTemplates({ query: "lunge" }));
  });
  assert.equal(store.size, 0);
});
