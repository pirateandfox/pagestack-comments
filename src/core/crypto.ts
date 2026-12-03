// Small crypto helpers on Web Crypto, so the same code runs in the Worker, in Node and in tests.

const enc = new TextEncoder();

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

export const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export const fromB64url = (s: string) =>
  Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));

export async function sha256(text: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', enc.encode(text)));
}

/** The hash Gravatar looks avatars up by, and how we recognise a returning commenter. */
export const emailHash = (email: string) => sha256(email.trim().toLowerCase());

/** A comment id: "c_" and 10 random base-36 characters. */
export function newId(prefix = 'c_'): string {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return prefix + [...bytes].map((b) => (b % 36).toString(36)).join('');
}

async function hmacKey(secret: string) {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

/** A signed, expiring token carrying a small JSON payload. Used in moderation and confirmation links. */
export async function signToken(payload: Record<string, unknown>, secret: string, ttlSeconds: number, now = Date.now()): Promise<string> {
  const body = b64url(enc.encode(JSON.stringify({ ...payload, exp: Math.floor(now / 1000) + ttlSeconds })));
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(body)));
  return `${body}.${b64url(sig)}`;
}

/** The payload of a valid, unexpired token, or null. */
export async function verifyToken<T = Record<string, unknown>>(token: string, secret: string, now = Date.now()): Promise<(T & { exp: number }) | null> {
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  let ok = false;
  try {
    ok = await crypto.subtle.verify('HMAC', await hmacKey(secret), fromB64url(sig), enc.encode(body));
  } catch {
    return null;
  }
  if (!ok) return null;
  try {
    const data = JSON.parse(new TextDecoder().decode(fromB64url(body)));
    if (typeof data.exp !== 'number' || data.exp * 1000 < now) return null;
    return data;
  } catch {
    return null;
  }
}
