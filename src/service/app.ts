// The comment service. One instance serves every site; each site is a row in `sites`.
//
//   POST /v1/<site>/comments          the comment form (form post or fetch)
//   GET  /v1/<site>/confirm/<token>   a commenter confirming their email (sites that ask for it)
//   GET  /m/<token>                   moderation: one comment, or a site's queue (signed links from emails)
//   POST /m/<token>                   approve / spam / delete / reply
//   PUT  /admin/sites/<site>          create or update a site            (Authorization: Bearer ADMIN_TOKEN)
//   POST /admin/sites/<site>/known    add email hashes of known commenters (the WordPress import)
//   POST /admin/sites/<site>/forget   remove everything from one email  (privacy requests)
//   GET  /admin/sites/<site>/link     a fresh link to the site's queue

import { checkSubmission, MESSAGES, DEFAULT_RULES } from '../core/checks.ts';
import { emailHash, newId, sha256, signToken, verifyToken } from '../core/crypto.ts';
import { commentsPath, parseFile, remove, serialize, upsert, type PublicComment } from '../core/model.ts';
import { cleanComment, textOf } from '../core/sanitize.ts';
import { ConflictError, type RepoFiles } from './github.ts';
import type { Mailer } from './mail.ts';
import { commentPage, donePage, queuePage } from './pages.ts';
import type { Site, Status, Store, StoredComment } from './store.ts';

export interface Deps {
  store: Store;
  repo: RepoFiles;
  mailer: Mailer;
  /** Signs moderation and confirmation links, and salts IP hashes. */
  secret: string;
  adminToken: string;
  /** This service's own origin, for links in emails. */
  origin: string;
  /** Verifies a Turnstile token; default: Cloudflare's siteverify. */
  turnstile?: (secret: string, token: string, ip: string | null) => Promise<boolean>;
  now?: () => number;
  /** Runs work after the response (ctx.waitUntil in the Worker). */
  defer?: (p: Promise<unknown>) => void;
  log?: (msg: string, err?: unknown) => void;
}

const LINK_DAYS = 30;
const RATE = { count: 3, minutes: 10 };

const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...headers } });
const html = (body: string, status = 200) =>
  new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer' } });

const withParam = (u: string, k: string, v: string) => {
  const x = new URL(u);
  x.searchParams.set(k, v);
  return x.href;
};

async function siteverify(secret: string, token: string, ip: string | null) {
  const body = new URLSearchParams({ secret, response: token, ...(ip ? { remoteip: ip } : {}) });
  const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body });
  return res.ok && ((await res.json()) as { success: boolean }).success === true;
}

const toPublic = async (c: StoredComment, wp?: number): Promise<PublicComment> => ({
  id: c.id,
  parent: c.parent,
  name: c.name,
  url: c.url,
  avatar: c.email ? await emailHash(c.email) : null,
  date: c.created,
  html: c.html,
  ...(c.owner ? { owner: true } : {}),
  ...(wp ? { wp } : {}),
});

export function createApp(deps: Deps) {
  const now = () => new Date((deps.now ?? Date.now)());
  const iso = () => now().toISOString();
  const turnstile = deps.turnstile ?? siteverify;
  const defer = deps.defer ?? ((p) => void p.catch((e) => deps.log?.('deferred', e)));
  const link = async (payload: Record<string, unknown>, days = LINK_DAYS) => `${deps.origin}/m/${await signToken(payload, deps.secret, days * 86400, now().getTime())}`;

  /** Writes changes to comment files: one read and one write per post, retried once on a conflict. */
  async function publish(site: Site, post: string, add: StoredComment[], removeIds: string[] = []) {
    const path = commentsPath(post, site.dir);
    const pub = await Promise.all(add.map((c) => toPublic(c)));
    for (let attempt = 0; ; attempt++) {
      const cur = await deps.repo.read(site.repo, site.branch, path);
      let file = parseFile(cur?.text ?? null, post);
      // Keep the WordPress id of a comment being rewritten.
      const wp = new Map(file.comments.filter((c) => c.wp).map((c) => [c.id, c.wp!]));
      file = remove(upsert(file, pub.map((c) => (wp.has(c.id) ? { ...c, wp: wp.get(c.id) } : c))), removeIds);
      const who = add.length === 1 ? ` by ${add[0].name}` : '';
      const message = add.length ? `Comment${add.length > 1 ? 's' : ''}${who} on ${post}` : `Remove comment${removeIds.length > 1 ? 's' : ''} on ${post}`;
      try {
        await deps.repo.write(site.repo, site.branch, path, serialize(file), cur?.sha ?? null, message);
        return;
      } catch (e) {
        if (!(e instanceof ConflictError) || attempt >= 1) throw e;
      }
    }
  }

  async function approve(site: Site, c: StoredComment) {
    if (c.status === 'approved' && c.committed) return c;
    // A reply to a comment that is still held approves that comment too, as WordPress does.
    if (c.parent) {
      const p = await deps.store.getComment(c.parent);
      if (p && p.site === site.id && p.status !== 'approved') await approve(site, p);
    }
    const next: StoredComment = { ...c, status: 'approved', decided: c.decided ?? iso() };
    await publish(site, c.post, [next]);
    next.committed = iso();
    await deps.store.putComment(next);
    if (!next.owner) await deps.store.addKnown(site.id, [await emailHash(next.email)]);
    return next;
  }

  async function setStatus(site: Site, c: StoredComment, status: Status) {
    const wasPublic = c.status === 'approved' && c.committed;
    if (wasPublic) await publish(site, c.post, [], [c.id]);
    await deps.store.putComment({ ...c, status, decided: iso(), committed: wasPublic ? null : c.committed });
  }

  async function notifyOwner(site: Site, c: StoredComment) {
    if (!site.notify.length) return;
    const text = textOf(c.html);
    await deps.mailer.send({
      to: site.notify,
      subject: `New comment on “${c.post}” from ${c.name}`,
      text: `${c.name} (${c.email}${c.url ? `, ${c.url}` : ''}) commented on ${c.post}:\n\n${text}\n\nIt's waiting for your approval.`,
      action: { label: 'Approve or reply', url: await link({ k: 'c', id: c.id }) },
      replyTo: c.email,
    });
  }

  async function postComment(req: Request, siteId: string): Promise<Response> {
    const site = await deps.store.getSite(siteId);
    const wantsJson = (req.headers.get('accept') ?? '').includes('application/json');
    const origin = req.headers.get('origin');
    const cors: Record<string, string> = origin && site?.origins.includes(origin) ? { 'access-control-allow-origin': origin, vary: 'origin' } : {};
    const ct = req.headers.get('content-type') ?? '';
    let form: Record<string, unknown> = {};
    try {
      form = ct.includes('application/json') ? await req.json() : Object.fromEntries(await req.formData());
    } catch {
      return json({ error: 'bad-request' }, 400, cors);
    }
    const back = (typeof form.return === 'string' && site && site.origins.some((o) => (form.return as string).startsWith(o + '/'))) ? (form.return as string).split('#')[0] : null;
    const fail = (error: string, status = 400) =>
      wantsJson || !back
        ? json({ error, message: MESSAGES[error] ?? 'Your comment could not be posted.' }, status, cors)
        : Response.redirect(withParam(back, 'comment-error', error) + '#respond', 303);
    if (!site) return fail('post', 404);
    if (origin && !site.origins.includes(origin)) return fail('origin', 403);

    const checked = checkSubmission(form, site.rules ?? DEFAULT_RULES);
    if (!checked.ok) {
      // A filled honeypot looks like success to the bot.
      if (checked.error === 'honeypot') return wantsJson || !back ? json({ status: 'held' }, 200, cors) : Response.redirect(`${back}#comment-held`, 303);
      return fail(checked.error);
    }
    const ip = req.headers.get('cf-connecting-ip');
    if (site.turnstileSecret) {
      const token = typeof form['cf-turnstile-response'] === 'string' ? (form['cf-turnstile-response'] as string) : '';
      if (!token || !(await turnstile(site.turnstileSecret, token, ip))) return fail('turnstile', 403);
    }
    const ipHash = ip ? await sha256(`${ip}|${iso().slice(0, 10)}|${deps.secret}`) : null;
    if (ipHash && (await deps.store.countRecent(site.id, ipHash, new Date(now().getTime() - RATE.minutes * 60_000).toISOString())) >= RATE.count) return fail('rate', 429);

    const s = checked.submission;
    let parent: string | null = null;
    if (s.parent) {
      const p = await deps.store.getComment(s.parent);
      parent = p && p.site === site.id && p.post === s.post && p.status !== 'spam' && p.status !== 'deleted' ? p.id : null;
      // A reply to an imported comment: those are only in the repo file. Accept ids of the shape we write.
      if (!parent && /^[a-z0-9_-]{3,40}$/i.test(s.parent)) parent = s.parent;
    }
    const known = await deps.store.isKnown(site.id, await emailHash(s.email));
    const status: Status = checked.spam ? 'spam' : site.confirmEmail && !known ? 'confirming' : site.holdAll || !known ? 'pending' : 'approved';
    const c: StoredComment = {
      id: newId(), site: site.id, post: s.post, parent, name: s.name, email: s.email, url: s.url, html: s.html, owner: false,
      status: status === 'approved' ? 'pending' : status, ipHash, userAgent: (req.headers.get('user-agent') ?? '').slice(0, 300) || null,
      created: iso(), decided: status === 'spam' ? iso() : null, committed: null,
    };
    await deps.store.putComment(c);

    let shown: 'held' | 'approved' | 'confirm' = 'held';
    if (status === 'approved') {
      try {
        await approve(site, c);
        shown = 'approved';
      } catch (e) {
        deps.log?.(`publish failed for ${c.id}`, e);
        defer(notifyOwner(site, c));
      }
    } else if (status === 'pending') {
      defer(notifyOwner(site, c));
    } else if (status === 'confirming') {
      shown = 'confirm';
      defer(
        (async () =>
          deps.mailer.send({
            to: [c.email],
            subject: `Please confirm your comment on ${site.name}`,
            text: `Thanks for your comment on ${site.name}. Please confirm it's you by following the link below. If you didn't comment, ignore this email and nothing will be posted.`,
            action: { label: 'Confirm my comment', url: `${deps.origin}/v1/${site.id}/confirm/${await signToken({ k: 'confirm', id: c.id }, deps.secret, 7 * 86400, now().getTime())}` },
          }))(),
      );
    }
    if (wantsJson || !back) return json({ status: shown, id: c.id }, 200, cors);
    return Response.redirect(`${back}#${shown === 'approved' ? `comment-${c.id}` : `comment-${shown}`}`, 303);
  }

  async function confirm(siteId: string, token: string) {
    const t = await verifyToken<{ k: string; id: string }>(token, deps.secret, now().getTime());
    const site = await deps.store.getSite(siteId);
    const c = t?.k === 'confirm' ? await deps.store.getComment(t.id) : null;
    if (!site || !c || c.site !== site.id) return html(donePage('This link has expired or isn’t valid.'), 400);
    if (c.status === 'confirming') {
      if (site.holdAll) {
        await deps.store.putComment({ ...c, status: 'pending' });
        defer(notifyOwner(site, { ...c, status: 'pending' }));
        return html(donePage('Thanks, your email is confirmed. Your comment will appear once it’s approved.'));
      }
      await approve(site, c);
      return html(donePage('Thanks, your email is confirmed and your comment is posted. It will appear on the site in a minute or two.'));
    }
    return html(donePage('Your email is already confirmed.'));
  }

  async function moderation(req: Request, token: string) {
    const t = await verifyToken<{ k: string; id?: string; site?: string }>(token, deps.secret, now().getTime());
    if (!t) return html(donePage('This link has expired. Ask for a new one, or use the link in a newer email.'), 400);
    let site: Site | null = null;
    let one: StoredComment | null = null;
    if (t.k === 'c' && t.id) {
      one = await deps.store.getComment(t.id);
      site = one ? await deps.store.getSite(one.site) : null;
    } else if (t.k === 'q' && t.site) site = await deps.store.getSite(t.site);
    if (!site) return html(donePage('Nothing to show here.'), 404);
    const queueLink = await link({ k: 'q', site: site.id });

    if (req.method === 'POST') {
      const form = Object.fromEntries(await req.formData()) as Record<string, string>;
      const target = t.k === 'c' ? one : await deps.store.getComment(form.id ?? '');
      if (!target || target.site !== site.id) return html(donePage('That comment no longer exists.'), 404);
      try {
        if (form.action === 'approve') await approve(site, target);
        else if (form.action === 'spam') await setStatus(site, target, 'spam');
        else if (form.action === 'delete') await setStatus(site, target, 'deleted');
        else if (form.action === 'reply') {
          const body = (form.reply ?? '').trim();
          if (!body) return html(donePage('Write a reply first.'), 400);
          if (target.status !== 'approved') await approve(site, target);
          await approve(site, {
            id: newId(), site: site.id, post: target.post, parent: target.id, name: site.ownerName, email: site.notify[0] ?? '', url: null,
            html: cleanComment(body.slice(0, 20_000)), owner: true, status: 'pending', ipHash: null, userAgent: null, created: iso(), decided: null, committed: null,
          });
        } else return html(donePage('Unknown action.'), 400);
      } catch (e) {
        deps.log?.(`moderation ${form.action} ${target.id}`, e);
        return html(donePage('Saving to the site failed. Please try again in a minute.'), 502);
      }
      return Response.redirect(t.k === 'c' ? `${deps.origin}/m/${token}?done=${form.action}` : `${deps.origin}/m/${token}`, 303);
    }

    if (t.k === 'c' && one) return html(commentPage(site, one, new URL(req.url).searchParams.get('done'), queueLink));
    const pending = await deps.store.listComments(site.id, ['pending'], 200);
    const recent = await deps.store.listComments(site.id, ['approved', 'spam'], 30);
    return html(queuePage(site, pending, recent));
  }

  async function admin(req: Request, siteId: string, action: string | undefined) {
    if (req.headers.get('authorization') !== `Bearer ${deps.adminToken}` || !deps.adminToken) return json({ error: 'unauthorized' }, 401);
    if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(siteId)) return json({ error: 'bad site id' }, 400);
    if (req.method === 'PUT' && !action) {
      const b = (await req.json()) as Partial<Site>;
      if (!b.repo || !/^[\w.-]+\/[\w.-]+$/.test(b.repo) || !b.branch || !Array.isArray(b.origins) || !b.origins.length) return json({ error: 'repo, branch and origins are required' }, 400);
      const site: Site = {
        id: siteId, name: b.name ?? siteId, origins: b.origins.map((o) => new URL(o).origin), repo: b.repo, branch: b.branch, dir: b.dir ?? 'src/content/comments',
        notify: b.notify ?? [], ownerName: b.ownerName ?? b.name ?? siteId, turnstileSecret: b.turnstileSecret ?? null,
        holdAll: !!b.holdAll, confirmEmail: !!b.confirmEmail, rules: { ...DEFAULT_RULES, ...(b.rules ?? {}) },
      };
      await deps.store.putSite(site);
      return json({ ok: true, site: { ...site, turnstileSecret: site.turnstileSecret ? '(set)' : null } });
    }
    const site = await deps.store.getSite(siteId);
    if (!site) return json({ error: 'no such site' }, 404);
    if (req.method === 'POST' && action === 'known') {
      const { hashes } = (await req.json()) as { hashes: string[] };
      const ok = (hashes ?? []).filter((h) => /^[0-9a-f]{64}$/.test(h));
      await deps.store.addKnown(site.id, ok);
      return json({ ok: true, added: ok.length });
    }
    if (req.method === 'POST' && action === 'forget') {
      const { email } = (await req.json()) as { email: string };
      const h = await emailHash(email ?? '');
      const theirs = await deps.store.commentsByEmailHash(site.id, h);
      const byPost = new Map<string, string[]>();
      for (const c of theirs) byPost.set(c.post, [...(byPost.get(c.post) ?? []), c.id]);
      for (const [post, ids] of byPost) await publish(site, post, [], ids);
      for (const c of theirs) await deps.store.putComment({ ...c, status: 'deleted', name: '', email: '', url: null, html: '', decided: iso(), committed: null });
      await deps.store.removeKnown(site.id, h);
      return json({ ok: true, removed: theirs.length, note: 'Comments imported from WordPress are only in the repo: remove them there by name.' });
    }
    if (req.method === 'GET' && action === 'link') return json({ url: await link({ k: 'q', site: site.id }) });
    return json({ error: 'not found' }, 404);
  }

  return {
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      const parts = url.pathname.split('/').filter(Boolean);
      try {
        if (parts[0] === 'v1' && parts[2] === 'comments' && parts.length === 3) {
          if (req.method === 'OPTIONS') {
            const site = await deps.store.getSite(parts[1]);
            const origin = req.headers.get('origin');
            if (!site || !origin || !site.origins.includes(origin)) return new Response(null, { status: 403 });
            return new Response(null, { status: 204, headers: { 'access-control-allow-origin': origin, 'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'content-type, accept', 'access-control-max-age': '86400', vary: 'origin' } });
          }
          if (req.method === 'POST') return await postComment(req, parts[1]);
        }
        if (parts[0] === 'v1' && parts[2] === 'confirm' && parts.length === 4 && req.method === 'GET') return await confirm(parts[1], parts[3]);
        if (parts[0] === 'm' && parts.length === 2 && (req.method === 'GET' || req.method === 'POST')) return await moderation(req, parts[1]);
        if (parts[0] === 'admin' && parts[1] === 'sites' && parts[2] && parts.length <= 4) return await admin(req, parts[2], parts[3]);
        if (url.pathname === '/') return new Response('PageStack comments\n', { headers: { 'content-type': 'text/plain' } });
        return new Response('Not found\n', { status: 404 });
      } catch (e) {
        deps.log?.(`${req.method} ${url.pathname}`, e);
        return json({ error: 'server' }, 500);
      }
    },
    /** Daily: delete spam and deleted comments after 30 days. */
    async purge() {
      return deps.store.purge(new Date(now().getTime() - 30 * 86_400_000).toISOString());
    },
  };
}
