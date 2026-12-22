/**
 * Signing in with Hevy itself (OAuth, https://developers.hevy.com/authentication),
 * so nobody has to find and paste an API key. This file is the parts with no page
 * and no storage in them: the settings, sealing, the state that goes to Hevy and
 * back, and trading a code or a refresh token for a fresh pair. What holds a
 * person's sign-in is `desk.ts`; the pages are `signin-pages.ts`.
 *
 * It is off until all three secrets are set, and then the pages ask for a key as
 * they always did. Taking one away switches it off again and signs nobody out:
 *   HEVY_CLIENT_ID, HEVY_CLIENT_SECRET   an app made at developers.hevy.com/apps
 *   HEVY_SEAL                            32 random bytes in base64: what sign-ins are encrypted with
 *
 * `test/desk.test.mjs` imports this straight into Node, which strips types but
 * cannot rewrite enums or constructor parameter properties, and needs the .ts in
 * an import.
 */

export interface SignInEnv {
  HEVY_CLIENT_ID?: string;
  HEVY_CLIENT_SECRET?: string;
  HEVY_SEAL?: string;
  /** A stand-in Hevy on this machine, for tests. Anything else is refused. */
  HEVY_AT?: string;
}

const MIN = 60_000;
/** How long someone has from opening the page to coming back from Hevy. */
export const ASK_MS = 30 * MIN;

const text = new TextEncoder();
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const b64 = (raw: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(raw)));
const hex = (raw: ArrayBuffer | Uint8Array) => [...new Uint8Array(raw)].map((b) => b.toString(16).padStart(2, "0")).join("");
export const randomHex = (bytes: number) => hex(crypto.getRandomValues(new Uint8Array(bytes)));
export const sha256 = async (s: string) => hex(await crypto.subtle.digest("SHA-256", text.encode(s)));

export function signInReady(env: SignInEnv): boolean {
  try {
    return !!env.HEVY_CLIENT_ID && !!env.HEVY_CLIENT_SECRET && unb64(String(env.HEVY_SEAL ?? "").trim()).length === 32;
  } catch {
    return false;
  }
}

export function hevyAt(env: SignInEnv): { site: string; api: string } {
  if (!env.HEVY_AT) return { site: "https://hevy.com", api: "https://api.hevyapp.com/v1" };
  const { protocol, hostname, origin } = new URL(env.HEVY_AT);
  if (protocol !== "http:" || !/^(?:localhost|127\.0\.0\.1)$/.test(hostname)) throw new Error("HEVY_AT is only for a stand-in on this machine");
  return { site: origin, api: `${origin}/v1` };
}

// ---------- sealing ----------
const sealer = (env: SignInEnv) => crypto.subtle.importKey("raw", unb64(String(env.HEVY_SEAL).trim()), "AES-GCM", false, ["encrypt", "decrypt"]);

/** Encrypted for one place: `where` must be the same to open it, so a copy put somewhere else is no use. */
export async function seal(env: SignInEnv, where: string, value: unknown): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  return `${b64(iv)}.${b64(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: text.encode(where) }, await sealer(env), text.encode(JSON.stringify(value))))}`;
}

/** Null when it was sealed with another key, for another place, or isn't ours. */
export async function unseal<T>(env: SignInEnv, where: string, sealed: string): Promise<T | null> {
  try {
    const [iv, body] = sealed.split(".");
    const raw = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv), additionalData: text.encode(where) }, await sealer(env), unb64(body));
    return JSON.parse(new TextDecoder().decode(raw)) as T;
  } catch {
    return null;
  }
}

export async function mark(env: SignInEnv, ...parts: string[]): Promise<string> {
  const key = await crypto.subtle.importKey("raw", text.encode(`hevy-mcp marks ${env.HEVY_SEAL}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, text.encode(JSON.stringify(parts)))).slice(0, 32);
}

// ---------- the state that goes to Hevy and back ----------
/** What the person chose on our page before going to Hevy. */
export interface Choice {
  write: boolean;
  measures: boolean;
}
export interface Ask extends Choice {
  /** SHA-256 of a secret only the browser that opened the page holds, in a cookie. */
  browser: string;
}

/**
 * When, what they chose, which browser, and a mark that this server made it. So
 * the choice can't be changed on the way, and nothing is written down for
 * somebody who only opens the page.
 */
export async function makeState(env: SignInEnv, ask: Ask, now: number): Promise<string> {
  const made = `${now.toString(36)}.${ask.write ? 1 : 0}${ask.measures ? 1 : 0}.${ask.browser}`;
  return `${made}.${await mark(env, "state", made)}`;
}

export async function readState(env: SignInEnv, state: string | undefined, now: number): Promise<Ask | null> {
  const m = /^(([0-9a-z]{8,10})\.([01])([01])\.([0-9a-f]{64}))\.([0-9a-f]{32})$/.exec(state ?? "");
  if (!m || (await mark(env, "state", m[1])) !== m[6]) return null;
  const age = now - parseInt(m[2], 36);
  return age >= 0 && age < ASK_MS ? { write: m[3] === "1", measures: m[4] === "1", browser: m[5] } : null;
}

// ---------- Hevy's token address ----------
export interface Tokens {
  access: string;
  refresh: string;
  until: number;
}
export type Traded = { ok: true; user: string; name: string; tokens: Tokens } | { ok: false; dead: boolean; why: string };

/**
 * A code or a refresh token for a fresh pair. Each works once. `dead` only on
 * Hevy's own word that the sign-in is over: a firewall's 403, a 5xx or a line
 * that drops says nothing about a token nobody looked at. Nothing that was sent
 * or answered is ever put in `why`, which is logged.
 */
export async function trade(env: SignInEnv, what: { grant_type: "authorization_code"; code: string } | { grant_type: "refresh_token"; refresh_token: string }): Promise<Traded> {
  let status = 0;
  let said: Record<string, unknown> | null = null;
  try {
    const res = await fetch(`${hevyAt(env).site}/api/token`, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ ...what, client_id: String(env.HEVY_CLIENT_ID), client_secret: String(env.HEVY_CLIENT_SECRET) }).toString(),
    });
    status = res.status;
    said = (await res.json()) as Record<string, unknown>;
  } catch {
    // no answer, or not JSON: `status` says which
  }
  if (status === 200 && typeof said?.access_token === "string" && typeof said.refresh_token === "string") {
    return {
      ok: true,
      user: typeof said.user_id === "string" ? said.user_id : "",
      name: typeof said.username === "string" ? said.username.slice(0, 60) : "",
      tokens: { access: said.access_token, refresh: said.refresh_token, until: Date.now() + (Number(said.expires_in) || 3600) * 1000 },
    };
  }
  const error = typeof said?.error === "string" ? said.error : "";
  const dead = error === "invalid_grant";
  return { ok: false, dead, why: /^[a-z_]{1,40}$/.test(error) ? `${status} ${error}` : String(status) };
}
