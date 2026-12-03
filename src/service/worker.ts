// The Cloudflare Worker entry: wires the app to D1, the GitHub App and Resend.

import { createApp } from './app.ts';
import { GitHubApp } from './github.ts';
import { ResendMailer } from './mail.ts';
import { D1Store, type D1Like } from './store.ts';

interface Env {
  DB: D1Like;
  SIGNING_SECRET: string;
  ADMIN_TOKEN: string;
  GITHUB_APP_ID: string;
  GITHUB_APP_PRIVATE_KEY: string;
  RESEND_API_KEY: string;
  MAIL_FROM: string;
  ORIGIN: string;
}

interface Ctx { waitUntil(p: Promise<unknown>): void }

// The GitHub App caches installation tokens; keep one per isolate.
let github: GitHubApp | null = null;

function app(env: Env, ctx?: Ctx) {
  github ??= new GitHubApp(env.GITHUB_APP_ID, env.GITHUB_APP_PRIVATE_KEY);
  return createApp({
    store: new D1Store(env.DB),
    repo: github,
    mailer: new ResendMailer(env.RESEND_API_KEY, env.MAIL_FROM),
    secret: env.SIGNING_SECRET,
    adminToken: env.ADMIN_TOKEN,
    origin: env.ORIGIN.replace(/\/+$/, ''),
    defer: ctx ? (p) => ctx.waitUntil(p.catch((e) => console.error('deferred', e))) : undefined,
    log: (msg, err) => console.error(msg, err),
  });
}

export default {
  fetch(req: Request, env: Env, ctx: Ctx) {
    return app(env, ctx).fetch(req);
  },
  async scheduled(_event: unknown, env: Env, ctx: Ctx) {
    ctx.waitUntil(app(env, ctx).purge());
  },
};
