/**
 * Small helpers shared by the pages and the tools. Nothing here knows about
 * Hevy or OAuth; it is string, crypto, cookie and logging plumbing.
 */

import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { LinkRef, NewLink, TokenAnswer } from "./desk";
import { type Tokens, hevyAt } from "./signin";

/** The Worker env plus the helpers workers-oauth-provider injects at runtime. */
export type AppEnv = Env & { OAUTH_PROVIDER: OAuthHelpers };

/** Constant-time compare so a secret can't be recovered via response timing. */
export function constantTimeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  // Length is not the secret; the content comparison is constant-time for equal lengths.
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Hevy API keys are UUIDs — the OpenAPI spec types the `api-key` header as format uuid. */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * OAuth userId derived from the Hevy user id. The provider builds token
 * strings and KV keys by joining on ':', so the raw upstream id never goes in;
 * the hash is stable, separator-free, and leaks nothing about the person.
 */
export async function deriveUserId(hevyUserId: string): Promise<string> {
  return "hevy_" + (await sha256Hex("hevy-user:" + hevyUserId)).slice(0, 32);
}

const UUID_ANYWHERE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
/** Field names whose values are masked whatever their shape — identity and secrets. */
const REDACT_FIELDS = new Set(["name", "token", "invite", "secret", "authorization", "cookie", "hevyapikey", "access_token", "refresh_token", "code"]);

/** Mask anything UUID-shaped (Hevy keys are UUIDs) and any identity/secret field, so neither lands in Workers Logs. */
export function redact<T>(value: T): T {
  if (typeof value === "string") return value.replace(UUID_ANYWHERE, "[redacted]") as T;
  if (Array.isArray(value)) return value.map(redact) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = REDACT_FIELDS.has(k.toLowerCase()) && v != null ? "[redacted]" : redact(v);
    }
    return out as T;
  }
  return value;
}

/** Structured, redacted log line. Query in Workers Observability by `event`. */
export function log(event: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ event, ...redact(fields) }));
}

export function getCookie(request: Request, name: string): string | null {
  const header = request.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k !== name) continue;
    try {
      return decodeURIComponent(rest.join("="));
    } catch {
      return null; // a malformed cookie is treated as absent, never as a crash
    }
  }
  return null;
}

export function cookie(name: string, value: string, maxAgeSeconds: number, path = "/"): string {
  return `${name}=${encodeURIComponent(value)}; Path=${path}; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=Lax`;
}

/** Random, URL-safe, 128+ bits — session ids and CSP nonces. */
export function randomToken(): string {
  return crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "").slice(0, 8);
}

/** Optional "buy me a coffee" style link, shown lightly on the start, connected, and privacy pages when TIP_URL is set. */
export function tipUrl(env: { TIP_URL?: string }): string | null {
  const u = (env.TIP_URL ?? "").trim();
  return /^https:\/\//.test(u) ? u : null;
}

/** The operator's name for user-facing copy. OPERATOR_NAME is set as a secret (survives deploys, stays out of the repo). */
export function operatorName(env: { OPERATOR_NAME?: string }): string {
  const n = (env.OPERATOR_NAME ?? "").trim();
  return n || "the person who runs this server";
}

/**
 * Membership key derived from the API key itself, so a returning person can be
 * recognised BEFORE Hevy is asked about the key. Hash only; the key is never stored.
 */
export async function memberKeyFor(apiKey: string): Promise<string> {
  return "memberkey:" + (await sha256Hex("hevy-key:" + apiKey.toLowerCase())).slice(0, 40);
}

/** Short non-secret fingerprint of a key, kept in grant metadata so a dead key revokes only the grants that carry it. */
export async function keyFingerprint(apiKey: string): Promise<string> {
  return (await sha256Hex("hevy-fp:" + apiKey.toLowerCase())).slice(0, 16);
}

/** Where Hevy's API is: Hevy, or a stand-in on this machine (HEVY_AT, tests only). */
export const hevyApi = (env: AppEnv): string => hevyAt(env).api;

/**
 * The fingerprint a sign-in's grants carry in place of a key's, so that a dead
 * key never takes them down and the other way round (`revokeAllGrants`).
 */
export const SIGNED_IN = "hevy-sign-in";

/** One person's desk (src/desk.ts), by the user id inside a verified grant. */
export function deskOf(env: AppEnv, userId: string) {
  const ask = async <T>(call: string, x: object = {}): Promise<T> => {
    const res = await env.HEVY_DESK.get(env.HEVY_DESK.idFromName(userId)).fetch("https://desk/", { method: "POST", body: JSON.stringify({ call, ...x }) });
    if (!res.ok) throw new Error(`the desk answered ${res.status}`);
    return (await res.json()) as T;
  };
  return {
    connect: (tokens: Tokens, link: NewLink) => ask<{ on: boolean }>("connect", { tokens, link }),
    standing: (link: LinkRef) => ask<{ on: boolean }>("standing", { ...link }),
    token: (link: LinkRef, x: { write: boolean; measures: boolean; refused?: string }) => ask<TokenAnswer>("token", { ...link, ...x }),
    leave: (id: string) => ask<{ on: boolean }>("leave", { id }),
    wipe: () => ask<{ on: boolean }>("wipe"),
  };
}

export function clientIp(request: Request): string {
  return request.headers.get("cf-connecting-ip") ?? "unknown";
}

/**
 * Revoke every grant a person holds, or only those carrying one key
 * fingerprint (a dead key must not take down a client that already
 * reconnected with a new one). Enumerates with a KV list, which is eventually
 * consistent in production: best effort for grants created moments ago. The
 * per-app `disconnect` tool does not use this; it deletes its own token
 * record and grant by id.
 */
export async function revokeAllGrants(env: AppEnv, userId: string, onlyFingerprint?: string): Promise<number> {
  let revoked = 0;
  let cursor: string | undefined;
  do {
    const page = await env.OAUTH_PROVIDER.listUserGrants(userId, { cursor });
    for (const grant of page.items) {
      const fp = (grant.metadata as { keyFingerprint?: string } | undefined)?.keyFingerprint;
      if (onlyFingerprint && fp && fp !== onlyFingerprint) continue;
      await env.OAUTH_PROVIDER.revokeGrant(grant.id, userId);
      revoked++;
    }
    cursor = page.cursor;
  } while (cursor);
  return revoked;
}

/** One app's link to a sign-in goes. With the last one the desk is empty, and what was cached from Hevy goes too. */
export async function leaveDesk(env: AppEnv, userId: string, linkId: string): Promise<void> {
  const { on } = await deskOf(env, userId).leave(linkId);
  if (!on) await env.OAUTH_KV.delete(`tplcache:${userId}`);
}

/**
 * One grant, and the link to a sign-in that went with it. The link first: that
 * takes hold everywhere at once, where the grant's record can linger in KV's
 * cache for up to a minute.
 */
export async function revokeOne(env: AppEnv, userId: string, grantId: string): Promise<void> {
  const grant = await env.OAUTH_KV.get<{ metadata?: { link?: string } }>(`grant:${userId}:${grantId}`, "json");
  if (grant?.metadata?.link) await leaveDesk(env, userId, grant.metadata.link);
  await env.OAUTH_PROVIDER.revokeGrant(grantId, userId);
}

/**
 * Forget a person entirely: their sign-in with Hevy (at once: no app can use it
 * from here on), every grant (best effort, KV list), the membership record,
 * every key hash that points at them, the template cache. Shared by the
 * `disconnect everywhere` tool and the admin "Remove person" button.
 */
export async function forgetPerson(env: AppEnv, userId: string): Promise<{ revoked: number; keysForgotten: number }> {
  await deskOf(env, userId).wipe();
  const revoked = await revokeAllGrants(env, userId);
  const deletions: Promise<void>[] = [env.OAUTH_KV.delete(`member:${userId}`), env.OAUTH_KV.delete(`tplcache:${userId}`)];
  let keysForgotten = 0;
  let cursor: string | undefined;
  do {
    const page = await env.OAUTH_KV.list({ prefix: "memberkey:", cursor });
    for (const k of page.keys) {
      if ((await env.OAUTH_KV.get(k.name)) === userId) {
        deletions.push(env.OAUTH_KV.delete(k.name));
        keysForgotten++;
      }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  await Promise.all(deletions);
  return { revoked, keysForgotten };
}
