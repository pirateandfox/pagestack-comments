import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { importWxr } from '../src/import/wxr.ts';
import { emailHash } from '../src/core/crypto.ts';

const xml = await readFile(new URL('./fixtures/export.xml', import.meta.url), 'utf8');

test('imports approved comments with threading, owner, avatars and dates', async () => {
  const r = await importWxr(xml);
  assert.equal(r.stats.posts, 1);
  assert.equal(r.stats.comments, 3);
  assert.deepEqual(r.stats.skipped, { spam: 1, pingback: 1 });
  assert.deepEqual(r.closed, ['closed-post']);
  const [f] = r.files;
  assert.equal(f.post, 'first-loaf');
  const [ada, baker, orphan] = f.comments;
  assert.deepEqual(ada, {
    id: 'wp-101', parent: null, name: 'Ada', url: 'https://ada.test/', avatar: await emailHash('ada@example.com'),
    date: '2025-04-02T14:11:00Z', html: '<p>Lovely <strong>crust</strong>.</p><p>Second para</p>', wp: 101,
  });
  assert.equal(baker.parent, 'wp-101');
  assert.equal(baker.owner, true);
  assert.equal(baker.html, '<p>Thanks &amp; welcome!</p>');
  assert.equal(orphan.parent, null, 'a reply to a spam comment moves to the top');
  assert.equal(orphan.date, '2025-04-06T08:00:00Z', 'falls back to the local date');
  assert.deepEqual(r.known.sort(), [await emailHash('ada@example.com'), await emailHash('r@x.test')].sort(), 'owner not included');
});

test('slugFor renames posts', async () => {
  const r = await importWxr(xml, { slugFor: ({ slug }) => (slug === 'first-loaf' ? 'our-first-loaf' : slug) });
  assert.equal(r.files[0].post, 'our-first-loaf');
});
