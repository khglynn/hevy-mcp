/**
 * One person's sign-in to Hevy: a Durable Object for each Hevy account, and the
 * only place that sign-in is kept or refreshed. Each of Hevy's refresh tokens
 * works once, and an assistant asks for several things at the same time, so there
 * has to be one of these. (The Durable Objects this server dropped in 2026-09 were
 * another thing: one per session, found by an id the client sent. This one is
 * found by the user id inside a verified grant, and nothing a client sends names
 * it.)
 *
 *   the sign-in   sealed with HEVY_SEAL
 *   links         one for each app connected this way: what it may do, and the hash of a secret that lives in that
 *                 app's encrypted grant. No link, no token
 *
 * When the last link goes, so does the sign-in. Read only is decided here: a token
 * for a write is never given to a link that may not write.
 */
import { type SignInEnv, type Tokens, mark, seal, signInReady, trade, unseal } from "./signin.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const YEAR = 365 * 24 * HOUR;
/** The assistant collects its connection within ten minutes or never. */
const UNUSED = HOUR;
/** Reconnecting an app leaves its older link behind; past this many the longest unused go. */
const MOST = 40;

/** Hevy has let go of the sign-in. */
class Ended extends Error {}
/** Not now, and nothing came of it. */
class Later extends Error {}

export interface LinkRef {
  id: string;
  hash: string;
}
export interface NewLink extends LinkRef {
  write: boolean;
  measures: boolean;
  client: string;
}
export type TokenAnswer = { access: string } | { no: "gone" | "away" | "read-only" | "measures" };

type Row = Record<string, string | number | null>;

export class HevyDesk {
  private ctx: DurableObjectState;
  private env: SignInEnv;
  /** Nobody is connected here and nothing is kept. Only connect() starts it off, so a call still under way when somebody leaves can't bring anything back. */
  private bare: boolean;
  private made = false;
  /** Goes up whenever the sign-in is replaced or dropped, so a refresh that began before can tell. */
  private life = 0;
  private fresh: Promise<string> | null = null;

  constructor(ctx: DurableObjectState, env: SignInEnv) {
    this.ctx = ctx;
    this.env = env;
    this.bare = ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE name = 'links'").toArray().length === 0;
  }

  private rows(sql: string, ...args: (string | number | null)[]): Row[] {
    if (this.bare) return [];
    if (!this.made) {
      this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS signin (one INTEGER PRIMARY KEY CHECK (one = 1), sealed TEXT NOT NULL)");
      this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS links (id TEXT PRIMARY KEY, hash TEXT NOT NULL, may_write INTEGER NOT NULL, measures INTEGER NOT NULL, client TEXT NOT NULL, at INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0)");
      this.made = true;
    }
    return this.ctx.storage.sql.exec(sql, ...args).toArray() as Row[];
  }
  private get where() {
    return `desk ${this.ctx.id.toString()}`;
  }

  /** Only this Worker can call it, and only after it has verified a grant (or a sign-in) for this very person. */
  async fetch(request: Request): Promise<Response> {
    // The callers are `deskOf` in util.ts, which types each of these.
    const { call, ...x } = (await request.json()) as any;
    switch (call) {
      case "connect":
        return Response.json(await this.connect(x));
      case "standing":
        return Response.json(this.standing(x));
      case "token":
        return Response.json(await this.token(x));
      case "leave":
        return Response.json(await this.leave(x));
      case "wipe":
        await this.wipe();
        return Response.json({ on: false });
      default:
        return Response.json({ error: "no such call" }, { status: 404 });
    }
  }

  async connect({ tokens, link }: { tokens: Tokens; link: NewLink }) {
    const sealed = await seal(this.env, this.where, tokens);
    this.bare = false;
    this.life++;
    this.fresh = null;
    this.rows("INSERT INTO signin (one, sealed) VALUES (1, ?) ON CONFLICT (one) DO UPDATE SET sealed = excluded.sealed", sealed);
    this.rows("INSERT INTO links (id, hash, may_write, measures, client, at) VALUES (?, ?, ?, ?, ?, ?)", link.id, link.hash, link.write ? 1 : 0, link.measures ? 1 : 0, link.client, Date.now());
    this.rows("DELETE FROM links WHERE id IN (SELECT id FROM links ORDER BY MAX(at, used) DESC, rowid DESC LIMIT -1 OFFSET ?)", MOST);
    await this.wake();
    return { on: true };
  }

  private link({ id, hash }: LinkRef): Row | undefined {
    const now = Date.now();
    return this.rows("SELECT * FROM links WHERE id = ? AND hash = ? AND NOT (at < ? OR (used = 0 AND at < ?))", id, hash, now - YEAR, now - UNUSED)[0];
  }

  /** Is this connection still one? Asked at the start of every /mcp request. */
  standing(ref: LinkRef) {
    const row = this.link(ref);
    if (!row) return { on: false };
    if (Date.now() - Number(row.used) > HOUR) this.rows("UPDATE links SET used = ? WHERE id = ?", Date.now(), ref.id);
    return { on: true };
  }

  async token({ write, measures, refused, ...ref }: LinkRef & { write: boolean; measures: boolean; refused?: string }): Promise<TokenAnswer> {
    const row = this.link(ref);
    if (!row) return { no: "gone" };
    if (write && !row.may_write) return { no: "read-only" };
    if (measures && !row.measures) return { no: "measures" };
    if (!signInReady(this.env)) return { no: "away" };
    try {
      const access = await this.access(refused);
      return this.link(ref) ? { access } : { no: "gone" }; // they left while Hevy was being asked
    } catch (e) {
      if (e instanceof Ended) return { no: "gone" };
      if (e instanceof Later) return { no: "away" };
      throw e;
    }
  }

  /** A token that works. One refresh at a time, and the new pair is written down before it is used. */
  private async access(refused?: string): Promise<string> {
    const sealed = this.rows("SELECT sealed FROM signin")[0]?.sealed;
    const tokens = sealed ? await unseal<Tokens>(this.env, this.where, String(sealed)) : null;
    if (!tokens) throw await this.end();
    if (tokens.access !== refused && tokens.until > Date.now() + MIN) return tokens.access;
    this.fresh ??= this.refresh(tokens, this.life).finally(() => {
      this.fresh = null;
    });
    return this.fresh;
  }

  private async refresh(tokens: Tokens, life: number): Promise<string> {
    const r = await trade(this.env, { grant_type: "refresh_token", refresh_token: tokens.refresh });
    if (this.life !== life) throw new Later("connected afresh, or disconnected, meanwhile");
    if (r.ok) {
      const sealed = await seal(this.env, this.where, r.tokens);
      if (this.life !== life) throw new Later("connected afresh, or disconnected, meanwhile");
      this.rows("UPDATE signin SET sealed = ?", sealed);
      return r.tokens.access;
    }
    console.log(JSON.stringify({ event: "signin.refresh_failed", dead: r.dead, why: r.why }));
    if (r.dead) throw await this.end();
    // The answer may have been lost with the new pair in it. Asking again with the old one tells: it works, or it's dead.
    throw new Later("couldn't refresh the sign-in");
  }

  private async end(): Promise<Ended> {
    await this.wipe();
    return new Ended("Hevy has let go of the sign-in");
  }

  /** One app's link. With none left, nothing here has a reason to be kept. */
  async leave({ id }: { id: string }) {
    this.rows("DELETE FROM links WHERE id = ?", id);
    await this.wake();
    return { on: !this.bare };
  }

  async wipe() {
    this.life++;
    this.fresh = null;
    this.made = false;
    this.bare = true;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  /** Links that lapsed go, and the alarm is set for the next one that will. */
  private async wake() {
    if (this.bare) return;
    const now = Date.now();
    this.rows("DELETE FROM links WHERE at < ? OR (used = 0 AND at < ?)", now - YEAR, now - UNUSED);
    const next = this.rows("SELECT MIN(CASE used WHEN 0 THEN at + ? ELSE at + ? END) AS due FROM links", UNUSED, YEAR)[0]?.due;
    if (next == null) await this.wipe();
    else await this.ctx.storage.setAlarm(Math.max(now, Number(next)) + MIN);
  }
  async alarm() {
    await this.wake();
  }
}

/**
 * A code that Hevy sent to another browser than the one that asked, for ten
 * minutes. Hevy's phone app always comes back to the phone's own browser, which
 * may not be where the page was opened. Finishing there would let somebody send a
 * stranger their link and end up holding the stranger's Hevy, so that browser gets
 * six digits to carry back by hand. One of these for each page opened, found by
 * the hash of that page's secret.
 */
const CARRIED = 10 * MIN;
const GUESSES = 5;
interface Carried {
  code: string;
  number: string;
  tries: number;
  until: number;
  write: boolean;
  measures: boolean;
}

export class HevyCarried {
  private ctx: DurableObjectState;
  private env: SignInEnv;

  constructor(ctx: DurableObjectState, env: SignInEnv) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request: Request): Promise<Response> {
    const { call, ...x } = (await request.json()) as { call: string; code: string; number: string; write: boolean; measures: boolean };
    const where = `carried ${this.ctx.id.toString()}`;
    // Worked out first: nothing may wait between reading the row and writing it back.
    const number = await mark(this.env, "number", where, String(x.number));
    const sealed = call === "put" ? await seal(this.env, where, x.code) : "";
    const held = await this.ctx.storage.get<Carried>("held");
    const row = held && held.until > Date.now() ? held : null;
    if (call === "put") {
      // The tries go on counting when a new code comes: they are this page's, not the code's.
      const next: Carried = { code: sealed, number, tries: row?.tries ?? 0, until: Date.now() + CARRIED, write: x.write, measures: x.measures };
      await this.ctx.storage.put("held", next);
      await this.ctx.storage.setAlarm(next.until);
      return Response.json({ ok: true });
    }
    if (call === "waiting") return Response.json({ waiting: !!row && row.tries < GUESSES });
    if (call !== "take") return Response.json({ error: "no such call" }, { status: 404 });
    if (!row || row.tries >= GUESSES) return Response.json({ ok: false, wrong: false });
    // Counted before it's looked at, so guesses made all at once are all counted.
    row.tries++;
    await this.ctx.storage.put("held", row);
    if (number !== row.number) return Response.json({ ok: false, wrong: true });
    await this.alarm();
    const code = await unseal<string>(this.env, where, row.code);
    return Response.json(code ? { ok: true, code, write: row.write, measures: row.measures } : { ok: false, wrong: false });
  }

  async alarm() {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }
}
