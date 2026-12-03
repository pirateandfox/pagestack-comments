// The moderation pages: plain HTML, no scripts. Opened from the links in "new comment" emails.

import { escapeHtml as e } from '../core/sanitize.ts';
import type { Site, StoredComment } from './store.ts';

const shell = (title: string, body: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${e(title)}</title>
<style>
:root{color-scheme:light dark;--fg:#111;--muted:#666;--line:#ddd;--bg:#fff;--card:#fafafa}
@media(prefers-color-scheme:dark){:root{--fg:#eee;--muted:#999;--line:#333;--bg:#111;--card:#1a1a1a}}
body{font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:var(--fg);background:var(--bg);max-width:720px;margin:0 auto;padding:24px}
h1{font-size:1.3rem;margin:0 0 4px}.muted{color:var(--muted);font-size:.9rem}
.c{border:1px solid var(--line);background:var(--card);border-radius:8px;padding:14px 16px;margin:14px 0}
.c blockquote{border-left:3px solid var(--line);margin:0;padding-left:12px}
.row{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}
button{font:inherit;padding:7px 14px;border-radius:6px;border:1px solid var(--line);background:var(--bg);color:var(--fg);cursor:pointer}
button.go{background:#111;color:#fff;border-color:#111}@media(prefers-color-scheme:dark){button.go{background:#eee;color:#111}}
textarea{width:100%;box-sizing:border-box;font:inherit;min-height:90px;padding:8px;border-radius:6px;border:1px solid var(--line);background:var(--bg);color:var(--fg)}
.tag{font-size:.8rem;padding:1px 6px;border-radius:4px;border:1px solid var(--line)}
.ok{padding:10px 14px;border-radius:6px;background:#e7f6ec;color:#14532d}@media(prefers-color-scheme:dark){.ok{background:#12301d;color:#bbf7d0}}
</style></head><body>${body}</body></html>`;

const when = (iso: string) => new Date(iso).toUTCString().replace(/:\d\d GMT$/, ' UTC');

function card(c: StoredComment, controls: string) {
  return `<div class="c">
<div><strong>${e(c.name)}</strong> <span class="muted">${e(c.email)}${c.url ? ` · <a href="${e(c.url)}" rel="nofollow noopener">${e(c.url)}</a>` : ''}</span></div>
<div class="muted">on <strong>${e(c.post)}</strong> · ${e(when(c.created))}${c.parent ? ' · a reply' : ''} <span class="tag">${e(c.status)}</span></div>
<div>${c.html}</div>${controls}</div>`;
}

const buttons = (c: StoredComment, idField = '') => {
  const b = (action: string, label: string, cls = '') => `<button name="action" value="${action}"${cls ? ` class="${cls}"` : ''}>${label}</button>`;
  const set = c.status === 'approved' ? b('delete', 'Delete') + b('spam', 'Spam') : c.status === 'spam' ? b('approve', 'Not spam: approve') + b('delete', 'Delete') : b('approve', 'Approve', 'go') + b('spam', 'Spam') + b('delete', 'Delete');
  return `<form method="post" class="row">${idField}${set}</form>`;
};

export function commentPage(site: Site, c: StoredComment, done: string | null, queueLink: string) {
  const msg: Record<string, string> = {
    approve: 'Approved. It will be on the site in a minute or two.',
    spam: 'Marked as spam.',
    delete: 'Deleted.',
    reply: 'Reply posted. It will be on the site in a minute or two.',
  };
  const reply = c.status === 'spam' || c.status === 'deleted' ? '' : `<form method="post" style="margin-top:12px"><label class="muted" for="r">Reply as ${e(site.ownerName)} (approves the comment too)</label>
<textarea id="r" name="reply" maxlength="20000"></textarea><div class="row"><button name="action" value="reply" class="go">Post reply</button></div></form>`;
  return shell(`Comment on ${site.name}`, `<h1>Comment on ${e(site.name)}</h1>
${done && msg[done] ? `<p class="ok">${msg[done]}</p>` : ''}
${c.status === 'deleted' ? '<p class="muted">This comment was deleted.</p>' : card(c, buttons(c) + reply)}
<p><a href="${e(queueLink)}">All comments waiting on ${e(site.name)}</a></p>`);
}

export function queuePage(site: Site, pending: StoredComment[], recent: StoredComment[]) {
  const item = (c: StoredComment) => card(c, buttons(c, `<input type="hidden" name="id" value="${e(c.id)}">`));
  return shell(`Comments on ${site.name}`, `<h1>Comments on ${e(site.name)}</h1>
<p class="muted">${pending.length ? `${pending.length} waiting for approval.` : 'Nothing waiting for approval.'} Approved comments appear on the site a minute or two later.</p>
${pending.map(item).join('')}
${recent.length ? `<h2 style="font-size:1.05rem;margin-top:32px">Recently decided</h2>${recent.map(item).join('')}` : ''}`);
}

export const donePage = (message: string) => shell('Comments', `<p>${e(message)}</p>`);
