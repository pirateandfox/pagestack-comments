// Where the service keeps sites and comments that aren't decided yet. D1 in production; an
// in-memory store in tests. Approved comments also stay here (with their email), so a privacy
// request or a later delete can find them; the public copy lives in the site's repo.

import type { SiteRules } from '../core/checks.ts';
import { emailHash } from '../core/crypto.ts';

export interface Site {
  id: string;
  name: string;
  /** Origins allowed to post, e.g. ["https://example.com", "https://www.example.com"]. */
  origins: string[];
  repo: string; // owner/name
  branch: string;
  dir: string; // folder of comment files, default src/content/comments
  /** Who gets "new comment" emails. */
  notify: string[];
  /** The name shown on the owner's replies. */
  ownerName: string;
  turnstileSecret: string | null;
  holdAll: boolean;
  confirmEmail: boolean;
  rules: SiteRules;
}

export type Status = 'pending' | 'confirming' | 'approved' | 'spam' | 'deleted';

export interface StoredComment {
  id: string;
  site: string;
  post: string;
  parent: string | null;
  name: string;
  email: string;
  url: string | null;
  html: string;
  owner: boolean;
  status: Status;
  ipHash: string | null;
  userAgent: string | null;
  created: string;
  decided: string | null;
  committed: string | null;
}

export interface Store {
  getSite(id: string): Promise<Site | null>;
  putSite(site: Site): Promise<void>;
  getComment(id: string): Promise<StoredComment | null>;
  putComment(c: StoredComment): Promise<void>;
  /** Comments of a site with one of these statuses, newest first. */
  listComments(site: string, statuses: Status[], limit?: number): Promise<StoredComment[]>;
  /** How many comments this IP hash posted to the site since `since` (ISO). */
  countRecent(site: string, ipHash: string, since: string): Promise<number>;
  isKnown(site: string, emailHash: string): Promise<boolean>;
  addKnown(site: string, emailHashes: string[]): Promise<void>;
  /** Comments whose email hashes to this, any status (privacy requests). */
  commentsByEmailHash(site: string, emailHash: string): Promise<StoredComment[]>;
  removeKnown(site: string, emailHash: string): Promise<void>;
  /** Deletes spam and deleted comments decided before `before` (ISO). Returns how many. */
  purge(before: string): Promise<number>;
}

export class MemoryStore implements Store {
  sites = new Map<string, Site>();
  comments = new Map<string, StoredComment>();
  known = new Set<string>();
  async getSite(id: string) { return this.sites.get(id) ?? null; }
  async putSite(site: Site) { this.sites.set(site.id, site); }
  async getComment(id: string) { return this.comments.get(id) ?? null; }
  async putComment(c: StoredComment) { this.comments.set(c.id, { ...c }); }
  async listComments(site: string, statuses: Status[], limit = 100) {
    return [...this.comments.values()].filter((c) => c.site === site && statuses.includes(c.status)).sort((a, b) => b.created.localeCompare(a.created)).slice(0, limit);
  }
  async countRecent(site: string, ipHash: string, since: string) {
    return [...this.comments.values()].filter((c) => c.site === site && c.ipHash === ipHash && c.created >= since).length;
  }
  async isKnown(site: string, h: string) { return this.known.has(`${site}:${h}`); }
  async addKnown(site: string, hs: string[]) { for (const h of hs) this.known.add(`${site}:${h}`); }
  async removeKnown(site: string, h: string) { this.known.delete(`${site}:${h}`); }
  async commentsByEmailHash(site: string, h: string) {
    const out: StoredComment[] = [];
    for (const c of this.comments.values()) if (c.site === site && (await emailHash(c.email)) === h) out.push(c);
    return out;
  }
  async purge(before: string) {
    let n = 0;
    for (const [id, c] of this.comments) if ((c.status === 'spam' || c.status === 'deleted') && c.decided && c.decided < before) { this.comments.delete(id); n++; }
    return n;
  }
}

// --- D1 ---------------------------------------------------------------------------------------

interface D1Result<T> { results: T[] }
interface D1Stmt { bind(...v: unknown[]): D1Stmt; first<T>(): Promise<T | null>; all<T>(): Promise<D1Result<T>>; run(): Promise<{ meta?: { changes?: number } }> }
export interface D1Like { prepare(sql: string): D1Stmt; batch(stmts: D1Stmt[]): Promise<unknown> }

const toComment = (r: any): StoredComment => ({
  id: r.id, site: r.site, post: r.post, parent: r.parent, name: r.name, email: r.email, url: r.url, html: r.html,
  owner: !!r.owner, status: r.status, ipHash: r.ip_hash, userAgent: r.user_agent, created: r.created, decided: r.decided, committed: r.committed,
});

export class D1Store implements Store {
  private db: D1Like;
  constructor(db: D1Like) {
    this.db = db;
  }
  async getSite(id: string) {
    const r = await this.db.prepare('SELECT data FROM sites WHERE id = ?').bind(id).first<{ data: string }>();
    return r ? (JSON.parse(r.data) as Site) : null;
  }
  async putSite(site: Site) {
    await this.db.prepare('INSERT INTO sites (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data').bind(site.id, JSON.stringify(site)).run();
  }
  async getComment(id: string) {
    const r = await this.db.prepare('SELECT * FROM comments WHERE id = ?').bind(id).first();
    return r ? toComment(r) : null;
  }
  async putComment(c: StoredComment) {
    await this.db
      .prepare(
        `INSERT INTO comments (id, site, post, parent, name, email, email_hash, url, html, owner, status, ip_hash, user_agent, created, decided, committed)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET parent = excluded.parent, name = excluded.name, email = excluded.email, email_hash = excluded.email_hash,
           url = excluded.url, html = excluded.html, owner = excluded.owner, status = excluded.status, decided = excluded.decided, committed = excluded.committed`,
      )
      .bind(c.id, c.site, c.post, c.parent, c.name, c.email, await emailHash(c.email), c.url, c.html, c.owner ? 1 : 0, c.status, c.ipHash, c.userAgent, c.created, c.decided, c.committed)
      .run();
  }
  async listComments(site: string, statuses: Status[], limit = 100) {
    const q = `SELECT * FROM comments WHERE site = ? AND status IN (${statuses.map(() => '?').join(',')}) ORDER BY created DESC LIMIT ?`;
    const { results } = await this.db.prepare(q).bind(site, ...statuses, limit).all();
    return results.map(toComment);
  }
  async countRecent(site: string, ipHash: string, since: string) {
    const r = await this.db.prepare('SELECT COUNT(*) AS n FROM comments WHERE site = ? AND ip_hash = ? AND created >= ?').bind(site, ipHash, since).first<{ n: number }>();
    return r?.n ?? 0;
  }
  async isKnown(site: string, h: string) {
    return !!(await this.db.prepare('SELECT 1 AS k FROM known WHERE site = ? AND email_hash = ?').bind(site, h).first());
  }
  async addKnown(site: string, hs: string[]) {
    const now = new Date().toISOString();
    for (let i = 0; i < hs.length; i += 50) {
      await this.db.batch(hs.slice(i, i + 50).map((h) => this.db.prepare('INSERT OR IGNORE INTO known (site, email_hash, added) VALUES (?, ?, ?)').bind(site, h, now)));
    }
  }
  async removeKnown(site: string, h: string) {
    await this.db.prepare('DELETE FROM known WHERE site = ? AND email_hash = ?').bind(site, h).run();
  }
  async commentsByEmailHash(site: string, h: string) {
    const { results } = await this.db.prepare('SELECT * FROM comments WHERE site = ? AND email_hash = ?').bind(site, h).all();
    return results.map(toComment);
  }
  async purge(before: string) {
    const r = await this.db.prepare("DELETE FROM comments WHERE status IN ('spam', 'deleted') AND decided < ?").bind(before).run();
    return r.meta?.changes ?? 0;
  }
}
