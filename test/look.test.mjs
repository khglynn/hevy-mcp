// The drawn pipework: every picture a page asks for is there, small, and kept by the browser; and what isn't a picture isn't.
import { registerHooks } from "node:module";
import { test } from "node:test";
import assert from "node:assert/strict";

const SRC = new URL("../src/", import.meta.url).href;
registerHooks({
  resolve: (specifier, context, next) =>
    next(specifier.startsWith("./") && context.parentURL?.startsWith(SRC) ? `${specifier}.ts` : specifier, context),
});
const { default: pages } = await import("../src/pages.ts");
const get = (path) => pages.request(`https://hevy.example${path}`, {}, {});

test("every picture on the pages is served, as WebP the browser may keep", async () => {
  const asked = new Set();
  for (const path of ["/start", "/preview/connect", "/privacy"]) for (const [url] of (await (await get(path)).text()).matchAll(/\/art\/[\w-]+\.webp\?v=\w{8}/g)) asked.add(url);
  assert.ok(asked.size > 5);
  for (const url of asked) {
    const res = await get(url);
    assert.equal(res.status, 200, url);
    assert.equal(res.headers.get("content-type"), "image/webp");
    assert.match(res.headers.get("cache-control"), /max-age/);
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.equal(bytes.toString("latin1", 8, 12), "WEBP", url);
    assert.ok(bytes.length < 80 * 1024, `${url} is ${bytes.length} bytes`);
  }
});

test("a refused key marks its own box and is tied to what's wrong", async () => {
  const env = { OAUTH_KV: { get: async () => null, put: async () => {} } };
  const body = new URLSearchParams({ oauthReqInfo: JSON.stringify({ redirectUri: "https://claude.ai/api/mcp/auth_callback", scope: [] }), hevy_key: "not-a-key" });
  const refused = await (await pages.request("https://hevy.example/approve", { method: "POST", body }, env)).text();
  assert.match(refused, /<div class="banner err" id="err">/);
  assert.match(refused, /<input[^>]*id="hevy_key"[^>]*aria-invalid="true" aria-describedby="err"[^>]*>/);
  assert.doesNotMatch(await (await get("/preview/connect")).text(), /aria-invalid="|aria-describedby/);
});

test("a picture that doesn't exist is a 404 nobody keeps", async () => {
  const res = await get("/art/nothing.webp");
  assert.equal(res.status, 404);
  assert.equal(res.headers.get("cache-control"), "no-store");
});

test("the pages are never kept, and the word in the title is still a word", async () => {
  for (const path of ["/start", "/preview/connect"]) {
    const res = await get(path);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.match(await res.text(), /<h1[^>]*><span>Connect<\/span>[\s\S]*?alt="Hevy"[\s\S]*?<span>to Claude\.<\/span><\/h1>/);
  }
});
