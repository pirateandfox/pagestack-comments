// Writing comment files into a site's repo as a GitHub App. The App is installed on the site's
// repo (contents: read and write). Two requests to GitHub per approval, plus a token every hour.

import { b64url } from '../core/crypto.ts';

export interface RepoFiles {
  /** The file's text and its blob sha, or null if it doesn't exist. */
  read(repo: string, branch: string, path: string): Promise<{ text: string; sha: string } | null>;
  /** Creates or updates the file in one commit. `sha` is the blob being replaced (null: new file). */
  write(repo: string, branch: string, path: string, text: string, sha: string | null, message: string): Promise<void>;
}

export class ConflictError extends Error {}

const API = 'https://api.github.com';
const enc = new TextEncoder();

const toB64 = (text: string) => {
  const bytes = enc.encode(text);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
const fromB64 = (b64: string) => new TextDecoder().decode(Uint8Array.from(atob(b64.replace(/\s/g, '')), (c) => c.charCodeAt(0)));

/** A PKCS#8 PEM ("BEGIN PRIVATE KEY"). GitHub gives PKCS#1; convert with `openssl pkcs8 -topk8 -nocrypt`. */
async function importKey(pem: string) {
  if (pem.includes('BEGIN RSA PRIVATE KEY')) throw new Error('GITHUB_APP_PRIVATE_KEY must be PKCS#8: openssl pkcs8 -topk8 -nocrypt -in key.pem');
  const der = Uint8Array.from(atob(pem.replace(/-----[^-]+-----/g, '').replace(/\s/g, '')), (c) => c.charCodeAt(0));
  return crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
}

export async function appJwt(appId: string, pem: string, now = Date.now()): Promise<string> {
  const iat = Math.floor(now / 1000) - 60;
  const part = (o: object) => b64url(enc.encode(JSON.stringify(o)));
  const body = `${part({ alg: 'RS256', typ: 'JWT' })}.${part({ iat, exp: iat + 540, iss: appId })}`;
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', await importKey(pem), enc.encode(body)));
  return `${body}.${b64url(sig)}`;
}

export class GitHubApp implements RepoFiles {
  private tokens = new Map<string, { token: string; until: number }>();
  private appId: string;
  private pem: string;
  private fetchFn: typeof fetch;
  constructor(appId: string, pem: string, fetchFn: typeof fetch = (input, init) => fetch(input, init)) {
    // Not `fetch` itself: Workers refuse it when it's called as a method of another object.
    this.appId = appId;
    this.pem = pem;
    this.fetchFn = fetchFn;
  }

  private async gh(path: string, init: RequestInit & { token: string }) {
    const { token, ...rest } = init;
    return this.fetchFn(API + path, {
      ...rest,
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'user-agent': 'pagestack-comments', 'x-github-api-version': '2022-11-28', ...(rest.body ? { 'content-type': 'application/json' } : {}) },
    });
  }

  /** An installation token for the repo's owner, cached until five minutes before it expires. */
  private async token(repo: string): Promise<string> {
    const hit = this.tokens.get(repo);
    if (hit && hit.until > Date.now()) return hit.token;
    const jwt = await appJwt(this.appId, this.pem);
    const inst = await this.gh(`/repos/${repo}/installation`, { token: jwt });
    if (!inst.ok) throw new Error(`GitHub App is not installed on ${repo} (${inst.status})`);
    const { id } = (await inst.json()) as { id: number };
    const res = await this.gh(`/app/installations/${id}/access_tokens`, { method: 'POST', token: jwt, body: JSON.stringify({ repositories: [repo.split('/')[1]] }) });
    if (!res.ok) throw new Error(`GitHub token for ${repo}: ${res.status}`);
    const { token, expires_at } = (await res.json()) as { token: string; expires_at: string };
    this.tokens.set(repo, { token, until: Date.parse(expires_at) - 300_000 });
    return token;
  }

  async read(repo: string, branch: string, path: string) {
    const res = await this.gh(`/repos/${repo}/contents/${path}?ref=${encodeURIComponent(branch)}`, { token: await this.token(repo) });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`GitHub read ${path}: ${res.status}`);
    const data = (await res.json()) as { content: string; sha: string };
    return { text: fromB64(data.content), sha: data.sha };
  }

  async write(repo: string, branch: string, path: string, text: string, sha: string | null, message: string) {
    const res = await this.gh(`/repos/${repo}/contents/${path}`, {
      method: 'PUT',
      token: await this.token(repo),
      body: JSON.stringify({ message, content: toB64(text), branch, ...(sha ? { sha } : {}) }),
    });
    if (res.status === 409 || res.status === 422) throw new ConflictError(`GitHub write ${path}: ${res.status}`);
    if (!res.ok) throw new Error(`GitHub write ${path}: ${res.status}`);
  }
}

/** In-memory repo for tests and local development. */
export class MemoryRepo implements RepoFiles {
  files = new Map<string, { text: string; sha: string }>();
  commits: { repo: string; branch: string; path: string; message: string }[] = [];
  async read(repo: string, branch: string, path: string) { return this.files.get(`${repo}@${branch}:${path}`) ?? null; }
  async write(repo: string, branch: string, path: string, text: string, sha: string | null, message: string) {
    const key = `${repo}@${branch}:${path}`;
    if ((this.files.get(key)?.sha ?? null) !== sha) throw new ConflictError('stale sha');
    this.files.set(key, { text, sha: String(this.commits.length + 1) });
    this.commits.push({ repo, branch, path, message });
  }
}
