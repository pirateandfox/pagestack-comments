// What a comment must pass before it is stored. Pure: the service adds Turnstile and the rate limit.

import { cleanComment, textOf, safeUrl } from './sanitize.ts';
import { validPost } from './model.ts';

export interface Submission {
  post: string;
  parent: string | null;
  name: string;
  email: string;
  url: string | null;
  html: string;
}

export interface SiteRules {
  /** Most links a comment may contain (WordPress default: 2). */
  maxLinks: number;
  /** Words or phrases that mark a comment as spam (WordPress's "disallowed comment keys"). */
  blocklist: string[];
  /** Posts older than this many days take no new comments. 0: never close. */
  closeAfterDays: number;
}

export const DEFAULT_RULES: SiteRules = { maxLinks: 2, blocklist: [], closeAfterDays: 0 };

export type CheckResult =
  | { ok: true; submission: Submission; spam: boolean }
  | { ok: false; error: 'missing' | 'email' | 'url' | 'length' | 'post' | 'honeypot'; field?: string };

const EMAIL = /^[^\s@<>()",;]+@[^\s@<>()",;]+\.[^\s@<>()",;]+$/;

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** Checks and cleans a form submission. `spam: true` means: store it as spam, tell the visitor it is held. */
export function checkSubmission(form: Record<string, unknown>, rules: SiteRules = DEFAULT_RULES): CheckResult {
  // The honeypot field is hidden from people; bots fill it in.
  if (str(form.company, 200)) return { ok: false, error: 'honeypot' };
  const post = str(form.post, 200);
  if (!validPost(post)) return { ok: false, error: 'post' };
  const name = str(form.name, 100).replace(/[\u0000-\u001f<>]/g, '');
  const email = str(form.email, 200).toLowerCase();
  const body = typeof form.comment === 'string' ? form.comment.replace(/\r\n?/g, '\n').trim() : '';
  if (!name) return { ok: false, error: 'missing', field: 'name' };
  if (!email) return { ok: false, error: 'missing', field: 'email' };
  if (!body) return { ok: false, error: 'missing', field: 'comment' };
  if (!EMAIL.test(email)) return { ok: false, error: 'email' };
  let url: string | null = null;
  const rawUrl = str(form.url, 300);
  if (rawUrl) {
    url = safeUrl(/^[a-z][a-z0-9+.-]*:/i.test(rawUrl) ? rawUrl : `https://${rawUrl}`);
    if (!url || url.startsWith('mailto:')) return { ok: false, error: 'url' };
  }
  if (body.length > 20_000) return { ok: false, error: 'length' };
  const html = cleanComment(body);
  const text = textOf(html);
  if (text.length < 2 || text.length > 5000) return { ok: false, error: 'length' };
  const parent = str(form.parent, 40) || null;
  const links = new Set([...html.matchAll(/href="([^"]+)"/g)].map((x) => x[1]).concat(text.match(/https?:\/\/[^\s<]+/g) ?? [])).size;
  const hay = `${name}\n${email}\n${url ?? ''}\n${text}`.toLowerCase();
  const blocked = rules.blocklist.some((w) => w.trim() && hay.includes(w.trim().toLowerCase()));
  return { ok: true, submission: { post, parent, name, email, url, html }, spam: blocked || links > rules.maxLinks };
}

/** Whether a post published on `published` (YYYY-MM-DD or ISO) is closed to new comments. */
export function isClosed(published: string | null, rules: SiteRules, now = Date.now()): boolean {
  if (!rules.closeAfterDays || !published) return false;
  const t = Date.parse(published);
  return Number.isFinite(t) && now - t > rules.closeAfterDays * 86_400_000;
}

export const MESSAGES: Record<string, string> = {
  missing: 'Please fill in your name, email and comment.',
  email: 'That email address doesn’t look right.',
  url: 'That website address doesn’t look right.',
  length: 'Comments can be up to 5,000 characters.',
  post: 'This post can’t take comments.',
  closed: 'Comments on this post are closed.',
  turnstile: 'We couldn’t confirm you’re not a bot. Please try again.',
  rate: 'You’ve posted a few comments in a row. Please wait a few minutes.',
  origin: 'Comments can only be posted from the site itself.',
  honeypot: 'Your comment could not be posted.',
};
