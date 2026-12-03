import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/service/app.ts';
import { MemoryStore, type Site } from '../src/service/store.ts';
import { MemoryRepo } from '../src/service/github.ts';
import { MemoryMailer } from '../src/service/mail.ts';
import { DEFAULT_RULES } from '../src/core/checks.ts';
import { emailHash } from '../src/core/crypto.ts';

const SITE: Site = {
  id: 'bakery', name: 'The Bakery', origins: ['https://bakery.test'], repo: 'org/bakery', branch: 'main', dir: 'src/content/comments',
  notify: ['owner@bakery.test'], ownerName: 'The Baker', turnstileSecret: null, holdAll: false, confirmEmail: false, rules: DEFAULT_RULES,
};

function setup(site: Partial<Site> = {}) {
  const store = new MemoryStore();
  const repo = new MemoryRepo();
  const mailer = new MemoryMailer();
  let clock = Date.parse('2026-12-03T12:00:00Z');
  const deferred: Promise<unknown>[] = [];
  const app = createApp({
    store, repo, mailer, secret: 'test-secret-test-secret', adminToken: 'admin', origin: 'https://comments.test',
    now: () => clock, defer: (p) => void deferred.push(p), turnstile: async (_s, t) => t === 'good',
  });
  store.sites.set(SITE.id, { ...SITE, ...site });
  const post = (fields: Record<string, string>, headers: Record<string, string> = {}) =>
    app.fetch(new Request('https://comments.test/v1/bakery/comments', {
      method: 'POST', body: new URLSearchParams({ post: 'first-loaf', name: 'Ada', email: 'ada@x.test', comment: 'Lovely crust.', return: 'https://bakery.test/journal/first-loaf/', ...fields }),
      headers: { origin: 'https://bakery.test', 'cf-connecting-ip': '1.2.3.4', ...headers },
    }));
  const file = () => JSON.parse(repo.files.get('org/bakery@main:src/content/comments/first-loaf.json')?.text ?? 'null');
  const flush = () => Promise.all(deferred.splice(0));
  return { app, store, repo, mailer, post, file, flush, tick: (ms: number) => (clock += ms) };
}

const tokenFrom = (url: string) => url.split('/m/')[1];

test('a first comment is held and the owner is emailed; approving commits it', async () => {
  const s = setup();
  const res = await s.post({});
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), 'https://bakery.test/journal/first-loaf/#comment-held');
  await s.flush();
  assert.equal(s.mailer.sent.length, 1);
  assert.deepEqual(s.mailer.sent[0].to, ['owner@bakery.test']);
  assert.equal(s.mailer.sent[0].replyTo, 'ada@x.test');
  assert.equal(s.file(), null);

  const token = tokenFrom(s.mailer.sent[0].action!.url);
  const page = await s.app.fetch(new Request(`https://comments.test/m/${token}`));
  assert.match(await page.text(), /Lovely crust/);
  const done = await s.app.fetch(new Request(`https://comments.test/m/${token}`, { method: 'POST', body: new URLSearchParams({ action: 'approve' }) }));
  assert.equal(done.status, 303);
  const f = s.file();
  assert.equal(f.comments.length, 1);
  assert.equal(f.comments[0].name, 'Ada');
  assert.equal(f.comments[0].avatar, await emailHash('ada@x.test'));
  assert.equal(f.comments[0].email, undefined, 'no email in the repo');
  assert.equal(s.repo.commits[0].message, 'Comment by Ada on first-loaf');
});

test('a returning commenter is published straight away', async () => {
  const s = setup();
  await s.store.addKnown('bakery', [await emailHash('ada@x.test')]);
  const res = await s.post({}, { accept: 'application/json' });
  const body = await res.json();
  assert.equal(body.status, 'approved');
  assert.equal(res.headers.get('access-control-allow-origin'), 'https://bakery.test');
  assert.equal(s.file().comments[0].id, body.id);
  await s.flush();
  assert.equal(s.mailer.sent.length, 0);
});

test('hold everything holds known commenters too', async () => {
  const s = setup({ holdAll: true });
  await s.store.addKnown('bakery', [await emailHash('ada@x.test')]);
  const body = await (await s.post({}, { accept: 'application/json' })).json();
  assert.equal(body.status, 'held');
});

test('email confirmation, then approval', async () => {
  const s = setup({ confirmEmail: true });
  const body = await (await s.post({}, { accept: 'application/json' })).json();
  assert.equal(body.status, 'confirm');
  await s.flush();
  assert.deepEqual(s.mailer.sent[0].to, ['ada@x.test']);
  const confirmUrl = s.mailer.sent[0].action!.url;
  const res = await s.app.fetch(new Request(confirmUrl));
  assert.match(await res.text(), /confirmed/);
  assert.equal(s.file().comments.length, 1);
});

test('wrong origin, bad turnstile, honeypot, rate limit', async () => {
  const s = setup({ turnstileSecret: 'ts' });
  assert.equal((await s.post({}, { origin: 'https://evil.test', accept: 'application/json' })).status, 403);
  assert.equal((await s.post({ 'cf-turnstile-response': 'bad' }, { accept: 'application/json' })).status, 403);
  const hp = await s.post({ company: 'spam inc', 'cf-turnstile-response': 'good' }, { accept: 'application/json' });
  assert.equal((await hp.json()).status, 'held');
  assert.equal(s.store.comments.size, 0, 'honeypot stores nothing');
  for (let i = 0; i < 3; i++) assert.equal((await s.post({ 'cf-turnstile-response': 'good' }, { accept: 'application/json' })).status, 200);
  assert.equal((await s.post({ 'cf-turnstile-response': 'good' }, { accept: 'application/json' })).status, 429);
  s.tick(11 * 60_000);
  assert.equal((await s.post({ 'cf-turnstile-response': 'good' }, { accept: 'application/json' })).status, 200);
});

test('errors redirect back to the form without JavaScript', async () => {
  const s = setup();
  const res = await s.post({ email: 'nope' });
  assert.equal(res.headers.get('location'), 'https://bakery.test/journal/first-loaf/?comment-error=email#respond');
});

test('owner reply approves the comment and is marked as the owner', async () => {
  const s = setup();
  await s.post({});
  await s.flush();
  const token = tokenFrom(s.mailer.sent[0].action!.url);
  await s.app.fetch(new Request(`https://comments.test/m/${token}`, { method: 'POST', body: new URLSearchParams({ action: 'reply', reply: 'Thank you!' }) }));
  const f = s.file();
  assert.equal(f.comments.length, 2);
  const reply = f.comments.find((c: any) => c.owner);
  assert.equal(reply.name, 'The Baker');
  assert.equal(reply.parent, f.comments.find((c: any) => !c.owner).id);
});

test('deleting an approved comment removes it from the repo', async () => {
  const s = setup();
  await s.store.addKnown('bakery', [await emailHash('ada@x.test')]);
  const { id } = await (await s.post({}, { accept: 'application/json' })).json();
  const link = await (await s.app.fetch(new Request('https://comments.test/admin/sites/bakery/link', { headers: { authorization: 'Bearer admin' } }))).json();
  const queue = await s.app.fetch(new Request(link.url, { method: 'POST', body: new URLSearchParams({ action: 'delete', id }) }));
  assert.equal(queue.status, 303);
  assert.equal(s.file().comments.length, 0);
});

test('admin: create a site, needs the token; forget removes a person', async () => {
  const s = setup();
  const put = (auth: string) => s.app.fetch(new Request('https://comments.test/admin/sites/cafe', {
    method: 'PUT', headers: { authorization: auth, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Cafe', origins: ['https://cafe.test/'], repo: 'org/cafe', branch: 'main', notify: ['me@cafe.test'] }),
  }));
  assert.equal((await put('Bearer wrong')).status, 401);
  assert.equal((await put('Bearer admin')).status, 200);
  assert.deepEqual((await s.store.getSite('cafe'))?.origins, ['https://cafe.test']);

  await s.store.addKnown('bakery', [await emailHash('ada@x.test')]);
  await s.post({}, { accept: 'application/json' });
  const res = await s.app.fetch(new Request('https://comments.test/admin/sites/bakery/forget', { method: 'POST', headers: { authorization: 'Bearer admin' }, body: JSON.stringify({ email: 'ADA@x.test' }) }));
  assert.equal((await res.json()).removed, 1);
  assert.equal(s.file().comments.length, 0);
  assert.equal(await s.store.isKnown('bakery', await emailHash('ada@x.test')), false);
});

test('expired and forged moderation links are refused', async () => {
  const s = setup();
  await s.post({});
  await s.flush();
  const token = tokenFrom(s.mailer.sent[0].action!.url);
  assert.equal((await s.app.fetch(new Request(`https://comments.test/m/${token}x`))).status, 400);
  s.tick(31 * 86_400_000);
  assert.equal((await s.app.fetch(new Request(`https://comments.test/m/${token}`))).status, 400);
});

test('purge deletes old spam only', async () => {
  const s = setup();
  await s.post({ comment: 'https://a.test https://b.test https://c.test' }, { accept: 'application/json' });
  const [spam] = [...s.store.comments.values()];
  assert.equal(spam.status, 'spam');
  await s.store.putComment({ ...spam, decided: new Date(Date.parse('2026-12-03T12:00:00Z')).toISOString() });
  s.tick(31 * 86_400_000);
  assert.equal(await s.app.purge(), 1);
});
