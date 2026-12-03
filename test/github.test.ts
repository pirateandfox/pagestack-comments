import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createVerify } from 'node:crypto';
import { appJwt, GitHubApp } from '../src/service/github.ts';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

test('app JWT is RS256-signed for the App id', async () => {
  const jwt = await appJwt('12345', pem, Date.parse('2026-12-03T12:00:00Z'));
  const [h, p, s] = jwt.split('.');
  const v = createVerify('RSA-SHA256');
  v.update(`${h}.${p}`);
  assert.ok(v.verify(publicKey, Buffer.from(s, 'base64url')));
  const payload = JSON.parse(Buffer.from(p, 'base64url').toString());
  assert.equal(payload.iss, '12345');
  assert.ok(payload.exp - payload.iat <= 600);
});

test('a PKCS#1 key gets a clear error', async () => {
  const pkcs1 = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
  await assert.rejects(appJwt('1', pkcs1), /PKCS#8/);
});

test('read and write go through an installation token', async () => {
  const calls: string[] = [];
  const fake: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push(`${init?.method ?? 'GET'} ${url.replace('https://api.github.com', '')}`);
    if (url.endsWith('/installation')) return Response.json({ id: 9 });
    if (url.includes('/access_tokens')) return Response.json({ token: 'tok', expires_at: new Date(Date.now() + 3600_000).toISOString() });
    if (init?.method === 'PUT') {
      const body = JSON.parse(String(init.body));
      assert.equal(Buffer.from(body.content, 'base64').toString(), '{"a":"é"}\n');
      assert.equal(body.sha, 'abc');
      return Response.json({}, { status: 200 });
    }
    return Response.json({ content: Buffer.from('{"x":1}').toString('base64'), sha: 'abc' });
  };
  const gh = new GitHubApp('1', pem, fake);
  const file = await gh.read('org/site', 'main', 'src/content/comments/p.json');
  assert.deepEqual(file, { text: '{"x":1}', sha: 'abc' });
  await gh.write('org/site', 'main', 'src/content/comments/p.json', '{"a":"é"}\n', 'abc', 'msg');
  assert.deepEqual(calls, [
    'GET /repos/org/site/installation',
    'POST /app/installations/9/access_tokens',
    'GET /repos/org/site/contents/src/content/comments/p.json?ref=main',
    'PUT /repos/org/site/contents/src/content/comments/p.json',
  ]);
});
