// Comments from a WordPress export file (WXR: Tools → Export → All content). The export includes
// commenters' emails, which the public REST API doesn't, so avatars and "known commenter" carry over.
//
// Approved comments only: spam, trash, held comments, pingbacks and trackbacks are left behind.

import { emailHash } from '../core/crypto.ts';
import { cleanComment, safeUrl } from '../core/sanitize.ts';
import { upsert, type CommentsFile, type PublicComment } from '../core/model.ts';

export interface ImportOptions {
  /** Post types whose comments are imported. Default: post and page. */
  types?: string[];
  /** The slug a post has on the new site. Default: its WordPress slug (post_name). */
  slugFor?: (item: { slug: string; link: string; type: string; id: number }) => string | null;
}

export interface ImportResult {
  files: CommentsFile[];
  /** Email hashes of everyone with an approved comment: load into the service as known commenters. */
  known: string[];
  /** Posts whose comments were closed in WordPress: set `comments: false` on them. */
  closed: string[];
  stats: { posts: number; comments: number; skipped: Record<string, number> };
}

const decodeXml = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) =>
    e[0] === '#'
      ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10))
      : ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as Record<string, string>)[e.toLowerCase()],
  );

/** A tag's text: CDATA sections joined, anything else decoded. */
function value(xml: string, tag: string): string {
  const m = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`).exec(xml);
  if (!m) return '';
  const raw = m[1];
  if (raw.includes('<![CDATA[')) return [...raw.matchAll(/<!\[CDATA\[([\s\S]*?)\]\]>/g)].map((x) => x[1]).join('');
  return decodeXml(raw).trim();
}

const blocks = (xml: string, tag: string) => [...xml.matchAll(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'g'))].map((m) => m[1]);

const toIso = (gmt: string, local: string) => {
  const v = gmt && !gmt.startsWith('0000') ? gmt : local;
  const t = Date.parse(v.replace(' ', 'T') + 'Z');
  return Number.isFinite(t) ? new Date(t).toISOString().replace('.000Z', 'Z') : new Date(0).toISOString();
};

export async function importWxr(xml: string, opts: ImportOptions = {}): Promise<ImportResult> {
  const types = opts.types ?? ['post', 'page'];
  const authors = new Map<string, string>(); // login -> user id
  for (const a of blocks(xml, 'wp:author')) authors.set(value(a, 'wp:author_login'), value(a, 'wp:author_id'));

  const files = new Map<string, CommentsFile>();
  const known = new Set<string>();
  const closed: string[] = [];
  const skipped: Record<string, number> = {};
  const skip = (why: string) => (skipped[why] = (skipped[why] ?? 0) + 1);
  let total = 0;

  for (const item of blocks(xml, 'item')) {
    const type = value(item, 'wp:post_type');
    if (!types.includes(type)) continue;
    const wpSlug = value(item, 'wp:post_name');
    const id = Number(value(item, 'wp:post_id'));
    const slug = opts.slugFor ? opts.slugFor({ slug: wpSlug, link: value(item, 'link'), type, id }) : wpSlug;
    if (!slug) continue;
    if (value(item, 'wp:comment_status') === 'closed') closed.push(slug);
    const authorId = authors.get(value(item, 'dc:creator')) ?? null;

    const raw = blocks(item, 'wp:comment');
    const approved = new Set<string>();
    const rows = raw.map((c) => {
      const kind = value(c, 'wp:comment_type') || 'comment';
      const status = value(c, 'wp:comment_approved');
      return { c, kind, status, id: value(c, 'wp:comment_id') };
    });
    for (const r of rows) {
      if (r.kind === 'pingback' || r.kind === 'trackback') continue;
      if (r.status === '1') approved.add(r.id);
    }
    const out: PublicComment[] = [];
    for (const r of rows) {
      if (r.kind === 'pingback' || r.kind === 'trackback') { skip(r.kind); continue; }
      if (r.status !== '1') { skip(r.status === '0' ? 'held' : r.status || 'unknown'); continue; }
      const c = r.c;
      const email = value(c, 'wp:comment_author_email').trim().toLowerCase();
      const parentId = value(c, 'wp:comment_parent');
      const userId = value(c, 'wp:comment_user_id');
      const comment: PublicComment = {
        id: `wp-${r.id}`,
        parent: parentId && parentId !== '0' && approved.has(parentId) ? `wp-${parentId}` : null,
        name: value(c, 'wp:comment_author').replace(/[\u0000-\u001f<>]/g, '').trim() || 'Anonymous',
        url: safeUrl(value(c, 'wp:comment_author_url')),
        avatar: email ? await emailHash(email) : null,
        date: toIso(value(c, 'wp:comment_date_gmt'), value(c, 'wp:comment_date')),
        html: cleanComment(value(c, 'wp:comment_content')),
        ...(authorId && userId && userId !== '0' && userId === authorId ? { owner: true } : {}),
        wp: Number(r.id),
      };
      if (comment.url?.startsWith('mailto:')) comment.url = null;
      out.push(comment);
      if (email && !comment.owner) known.add(comment.avatar!);
    }
    if (!out.length) continue;
    files.set(slug, upsert(files.get(slug) ?? { post: slug, comments: [] }, out));
    total += out.length;
  }

  return { files: [...files.values()], known: [...known], closed, stats: { posts: files.size, comments: total, skipped } };
}
