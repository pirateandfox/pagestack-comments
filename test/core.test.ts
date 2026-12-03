import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanComment, textOf, safeUrl } from '../src/core/sanitize.ts';
import { checkSubmission, DEFAULT_RULES, isClosed } from '../src/core/checks.ts';
import { signToken, verifyToken, emailHash } from '../src/core/crypto.ts';
import { upsert, remove, thread, parseFile, type PublicComment } from '../src/core/model.ts';

test('cleanComment: plain text becomes paragraphs', () => {
  assert.equal(cleanComment('Hello\nthere\n\nSecond'), '<p>Hello<br>there</p><p>Second</p>');
  assert.equal(cleanComment('a < b & c'), '<p>a &lt; b &amp; c</p>');
});

test('cleanComment: keeps the allowed tags, drops the rest', () => {
  assert.equal(cleanComment('<p>Hi <b>there</b> <span style="x">you</span></p>'), '<p>Hi <strong>there</strong> you</p>');
  assert.equal(cleanComment('<script>alert(1)</script>ok'), '<p>ok</p>');
  assert.equal(cleanComment('<img src=x onerror=alert(1)>pic'), '<p>pic</p>');
  assert.equal(cleanComment('<p onclick="x">a</p>'), '<p>a</p>');
  assert.equal(cleanComment('<blockquote><p>quoted</p></blockquote>reply'), '<blockquote><p>quoted</p></blockquote><p>reply</p>');
  assert.equal(cleanComment('<em>unclosed'), '<p><em>unclosed</em></p>');
  assert.equal(cleanComment('<!-- hidden -->shown'), '<p>shown</p>');
});

test('cleanComment: links are safe and marked', () => {
  assert.equal(cleanComment('<a href="https://x.test/a?b=1&c=2">x</a>'), '<p><a href="https://x.test/a?b=1&amp;c=2" rel="nofollow ugc">x</a></p>');
  assert.equal(cleanComment('<a href="javascript:alert(1)">x</a>'), '<p>x</p>');
  assert.equal(cleanComment('<a href="jav&#x61;script:alert(1)">x</a>'), '<p>x</p>');
  assert.equal(safeUrl(' https://ok.test '), 'https://ok.test/');
  assert.equal(safeUrl('data:text/html,hi'), null);
});

test('textOf', () => {
  assert.equal(textOf('<p>One &amp; two</p><p>Three</p>'), 'One & two\n\nThree');
});

test('checkSubmission', () => {
  const base = { post: 'first-loaf', name: 'Ada', email: 'Ada@Example.com', comment: 'Lovely crust.' };
  const ok = checkSubmission(base);
  assert.ok(ok.ok);
  if (ok.ok) {
    assert.equal(ok.submission.email, 'ada@example.com');
    assert.equal(ok.submission.html, '<p>Lovely crust.</p>');
    assert.equal(ok.spam, false);
  }
  assert.deepEqual(checkSubmission({ ...base, company: 'x' }), { ok: false, error: 'honeypot' });
  assert.deepEqual(checkSubmission({ ...base, name: '' }), { ok: false, error: 'missing', field: 'name' });
  assert.deepEqual(checkSubmission({ ...base, email: 'nope' }), { ok: false, error: 'email' });
  assert.deepEqual(checkSubmission({ ...base, post: '../etc/passwd' }), { ok: false, error: 'post' });
  assert.deepEqual(checkSubmission({ ...base, url: 'javascript:alert(1)' }), { ok: false, error: 'url' });
  const withUrl = checkSubmission({ ...base, url: 'example.com' });
  assert.ok(withUrl.ok && withUrl.submission.url === 'https://example.com/');
  const links = checkSubmission({ ...base, comment: 'see https://a.test https://b.test https://c.test' });
  assert.ok(links.ok && links.spam);
  const blocked = checkSubmission({ ...base, comment: 'cheap PILLS here' }, { ...DEFAULT_RULES, blocklist: ['pills'] });
  assert.ok(blocked.ok && blocked.spam);
  assert.deepEqual(checkSubmission({ ...base, comment: 'x'.repeat(5001) }), { ok: false, error: 'length' });
});

test('isClosed', () => {
  const now = Date.parse('2026-12-03');
  assert.equal(isClosed('2026-01-01', { ...DEFAULT_RULES, closeAfterDays: 0 }, now), false);
  assert.equal(isClosed('2026-01-01', { ...DEFAULT_RULES, closeAfterDays: 30 }, now), true);
  assert.equal(isClosed('2026-11-20', { ...DEFAULT_RULES, closeAfterDays: 30 }, now), false);
});

test('tokens: sign, verify, expire, tamper', async () => {
  const t = await signToken({ k: 'c', id: 'c_1' }, 'secret-secret-secret', 60, 1_000_000);
  assert.equal((await verifyToken(t, 'secret-secret-secret', 1_000_000))?.id, 'c_1');
  assert.equal(await verifyToken(t, 'other-secret-secret', 1_000_000), null);
  assert.equal(await verifyToken(t, 'secret-secret-secret', 1_000_000 + 61_000), null);
  assert.equal(await verifyToken(t.slice(0, -2) + 'aa', 'secret-secret-secret', 1_000_000), null);
});

test('emailHash matches Gravatar SHA-256', async () => {
  assert.equal(await emailHash(' Test@Example.com '), '973dfe463ec85785f5f95af5ba3906eedb2d931c24e69824a89ea65dba4e813b');
});

const c = (id: string, date: string, parent: string | null = null): PublicComment => ({ id, parent, name: id, url: null, avatar: null, date, html: `<p>${id}</p>` });

test('model: upsert sorts, remove lifts replies, thread nests', () => {
  let f = parseFile(null, 'p');
  f = upsert(f, [c('b', '2026-01-02'), c('a', '2026-01-01')]);
  f = upsert(f, [c('r1', '2026-01-03', 'a'), c('r2', '2026-01-04', 'r1')]);
  assert.deepEqual(f.comments.map((x) => x.id), ['a', 'b', 'r1', 'r2']);
  const t = thread(f.comments);
  assert.deepEqual(t.map((x) => x.id), ['a', 'b']);
  assert.equal(t[0].replies[0].replies[0].id, 'r2');
  assert.equal(thread(f.comments, 2)[0].replies.length, 2); // r2 shown at depth 2, under a
  const g = remove(f, ['r1']);
  assert.equal(g.comments.find((x) => x.id === 'r2')?.parent, 'a');
});
