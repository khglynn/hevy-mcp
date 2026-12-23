/**
 * Small helpers shared by the pages and the tools. Nothing here knows about
 * Hevy or OAuth; it is string, crypto, cookie and logging plumbing.
 */

import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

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

export function clientIp(request: Request): string {
  return request.headers.get("cf-connecting-ip") ?? "unknown";
}

/** Cloudflare KV's minimum `expirationTtl`. */
const MIN_KV_TTL = 60;
/** The longest a grant can live (`refreshTokenTTL` in index.ts). */
const MAX_GRANT_LIFE = 365 * 24 * 60 * 60;

/** The parts of the provider's grant record this server reads. */
interface StoredGrant {
  expiresAt?: number;
  createdAt?: number;
  metadata?: { connectedAt?: string | number };
}

/**
 * Revoke one connection, and leave a marker saying so. Every revocation this
 * server makes goes through here. The one it doesn't make is an app's own
 * (RFC 7009, at /token): the provider answers that itself, without a marker.
 *
 * The provider's refresh reads the grant and later saves it back whatever
 * happened in between (0.10.3, `handleRefreshTokenGrant`), so deleting the
 * grant is not the end of it. `tomb:<userId>:<grantId>` is never written by
 * that path: both places that honour a credential check it, /mcp and the
 * token-exchange callback. It is kept for the grant's remaining life, and goes
 * down first, so a revocation that fails half-way still refuses.
 */
export async function revokeConnection(env: { OAUTH_KV: KVNamespace; OAUTH_PROVIDER?: OAuthHelpers }, userId: string, grantId: string, tokenKey?: string): Promise<void> {
  const grantKey = `grant:${userId}:${grantId}`;
  let ttl = MAX_GRANT_LIFE;
  try {
    const record = await env.OAUTH_KV.get<StoredGrant>(grantKey, "json");
    if (typeof record?.expiresAt === "number") ttl = Math.max(MIN_KV_TTL, record.expiresAt - Math.floor(Date.now() / 1000));
  } catch {
    // A read failure just means the marker gets the long TTL. Never fatal.
  }
  await env.OAUTH_KV.put(`tomb:${userId}:${grantId}`, new Date().toISOString(), { expirationTtl: ttl });
  await deleteRecords(env, userId, grantId, tokenKey);
}

/**
 * Delete a connection's records: the grant, and its access tokens, each of
 * which carries its own sealed copy of the key. The provider's revokeGrant does
 * both; the token endpoint has no OAUTH_PROVIDER injected, so there the same is
 * done by hand (a grant holds a handful of tokens, far under one page of a KV
 * list). `tokenKey` goes by name, since a list can miss one made moments ago.
 */
async function deleteRecords(env: Parameters<typeof revokeConnection>[0], userId: string, grantId: string, tokenKey?: string): Promise<void> {
  if (env.OAUTH_PROVIDER) await env.OAUTH_PROVIDER.revokeGrant(grantId, userId);
  else {
    const { keys } = await env.OAUTH_KV.list({ prefix: `token:${userId}:${grantId}:` });
    await Promise.all(keys.map((k) => env.OAUTH_KV.delete(k.name)));
    await env.OAUTH_KV.delete(`grant:${userId}:${grantId}`);
  }
  if (tokenKey) await env.OAUTH_KV.delete(tokenKey);
}

/**
 * May this connection still be used? Null when it may, else why not. Asked on
 * every /mcp request and before every refresh. A record that is still there
 * though the connection is refused (a late save) is cleared, so the sealed key
 * goes too; the refusal stands whether or not that works.
 */
export async function whyRefused(env: Parameters<typeof revokeConnection>[0], userId: string, grantId: string, tokenKey?: string): Promise<"account_cutoff" | "tombstoned" | "grant_revoked" | null> {
  const [record, tomb, cutoff] = await Promise.all([
    env.OAUTH_KV.get<StoredGrant>(`grant:${userId}:${grantId}`, "json"),
    env.OAUTH_KV.get(`tomb:${userId}:${grantId}`),
    env.OAUTH_KV.get(`cutoff:${userId}`),
  ]);
  if (!record) return tomb ? "tombstoned" : "grant_revoked";
  // `connectedAt` is to the millisecond; the library's own createdAt (whole
  // seconds) stands in for a record without it. Unreadable dates fail closed.
  const made = typeof record.metadata?.connectedAt === "string" ? Date.parse(record.metadata.connectedAt) : (record.createdAt ?? NaN) * 1000;
  const reason = tomb ? "tombstoned" : cutoff && !(made >= Date.parse(cutoff)) ? "account_cutoff" : null;
  if (reason) {
    try {
      await deleteRecords(env, userId, grantId, tokenKey);
      log("connection.leftover_cleared", { userId, grantId });
    } catch (e) {
      log("connection.leftover_kept", { userId, grantId, error: String(e) });
    }
  }
  return reason;
}

/**
 * Revoke every grant a person holds, or only those carrying one key
 * fingerprint (a dead key must not take down a client that already
 * reconnected with a new one). Enumerates with a KV list, which can miss a
 * grant created moments ago; `forgetPerson` covers that with the cut-off. `own`,
 * the connection that asked, goes first and by id, and the sweep then skips it:
 * KV refuses a second write to one key (its marker) within a second.
 */
export async function revokeAllGrants(env: AppEnv, userId: string, own?: { id: string; tokenKey: string }, onlyFingerprint?: string): Promise<string[]> {
  const revoked: string[] = [];
  if (own) {
    await revokeConnection(env, userId, own.id, own.tokenKey);
    revoked.push(own.id);
  }
  let cursor: string | undefined;
  do {
    const page = await env.OAUTH_PROVIDER.listUserGrants(userId, { cursor });
    for (const grant of page.items) {
      if (grant.id === own?.id) continue;
      const fp = (grant.metadata as { keyFingerprint?: string } | undefined)?.keyFingerprint;
      if (onlyFingerprint && fp && fp !== onlyFingerprint) continue;
      await revokeConnection(env, userId, grant.id);
      revoked.push(grant.id);
    }
    cursor = page.cursor;
  } while (cursor);
  return revoked;
}

/**
 * Forget a person: every grant, the membership record, every key hash that
 * points at them, the template cache. What stays, for up to a year, is the
 * markers: a one-way hash and a time. Shared by the `disconnect everywhere`
 * tool and the admin "Remove person" button.
 *
 * The cut-off goes down first: a connection made before it is refused whether
 * or not the KV list surfaced it. Connecting again afterwards works.
 */
export async function forgetPerson(env: AppEnv, userId: string, own?: { id: string; tokenKey: string }): Promise<{ revoked: string[]; keysForgotten: number }> {
  await env.OAUTH_KV.put(`cutoff:${userId}`, new Date().toISOString(), { expirationTtl: MAX_GRANT_LIFE });
  const revoked = await revokeAllGrants(env, userId, own);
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
