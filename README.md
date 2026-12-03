# PageStack Comments

Comments for [PageStack](https://github.com/pirateandfox/pagestack) sites, and for any Astro site
whose posts live in its repo. Built for blogs moving from WordPress: existing comments come with
them, and new ones work the way WordPress's did.

- **No logins.** People give a name, an email (never shown) and optionally a website.
- **Held for approval**, unless the same email already has an approved comment on the site.
  Optionally, a new email must be confirmed by a link first.
- **Approved comments are files in the site's repo**, one JSON file per post, built into the page.
  They load with the page, search engines read them, they work without JavaScript, and they leave
  with the site.
- **One small service holds new comments** until they're approved: a Cloudflare Worker with a D1
  database, serving any number of sites. It emails the site owner, who approves, marks as spam or
  replies from the email's link. Approving commits the comment to the site's repo through a GitHub
  App, and the site's normal deploy publishes it.
- **Importer** from WordPress's export file: threading, names, websites, avatars and dates carry
  over, and regular commenters aren't held after the move.

```
post page (static) ── form ──▶ comment service ── held ──▶ email to the owner
                                     │                         │ approve
                                     └── known commenter ──────┴──▶ commit src/content/comments/<post>.json
                                                                       └─▶ the site rebuilds
```

## On the site

```bash
npm install @pirateandfox/pagestack-comments
```

```astro
---
import Comments from '@pirateandfox/pagestack-comments/Comments.astro';
---
<Comments post={entry.id} site="my-site" service="https://comments.example.com" turnstileSiteKey="0x…" />
```

| Prop | |
|---|---|
| `post` | Required. The post's slug: its comments file is `src/content/comments/<post>.json`. |
| `site` | Required. The site's id in the comment service. |
| `service` | Required. The comment service's origin. |
| `turnstileSiteKey` | Cloudflare Turnstile on the form (recommended). |
| `closed` | No new comments; the thread still shows. E.g. `closed={data.comments === false}`. |
| `comments` | The comments file, if you load it yourself. |
| `returnUrl` | Where the form returns without JavaScript. Default: the page's URL. |
| `maxDepth` | Replies nest this deep at most. Default 5, as WordPress. |
| `locale`, `heading`, `avatarDefault` | Date format, the heading text, Gravatar's default image (`mp`). |

Styles are minimal and use the page's own fonts and colours; every class starts with `psc__`, so
a theme can restyle them. Old WordPress links keep working: a comment imported with id 1234 is
`#comment-1234`, and `?replytocom=1234` opens the reply form.

If your static site deploys from a branch other than the one the editor saves to, point the
service at the branch that deploys: comments are published without a separate "publish" step.

## The comment service

One deployment serves every site.

1. **Database:** `npx wrangler d1 create pagestack-comments`, put the id in `wrangler.toml`, then
   `npx wrangler d1 execute pagestack-comments --remote --file schema.sql`.
2. **GitHub App:** create one with **Repository permissions → Contents: Read and write** and
   nothing else, no webhook. Install it on the site repos. Convert its private key:
   `openssl pkcs8 -topk8 -nocrypt -in app.private-key.pem -out app.pkcs8.pem`.
3. **Secrets:** `npx wrangler secret put` each of `SIGNING_SECRET` (32+ random characters),
   `ADMIN_TOKEN`, `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` (the PKCS#8 PEM), `RESEND_API_KEY`.
   Set `ORIGIN` and `MAIL_FROM` in `wrangler.toml`.
4. `npm run deploy`.

### Add a site

```bash
curl -X PUT https://comments.example.com/admin/sites/my-site \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{
    "name": "My Site",
    "origins": ["https://example.com", "https://www.example.com"],
    "repo": "owner/my-site",
    "branch": "main",
    "notify": ["owner@example.com"],
    "ownerName": "Sam",
    "turnstileSecret": "0x…",
    "holdAll": false,
    "confirmEmail": false,
    "rules": { "maxLinks": 2, "blocklist": [] }
  }'
```

`GET /admin/sites/<id>/link` returns a link to the site's moderation queue.
`POST /admin/sites/<id>/forget` with `{"email": "…"}` removes everything from one person
(privacy requests).

### Spam

Turnstile, a hidden honeypot field, three comments per visitor per ten minutes, more than
`maxLinks` links or a blocklisted word marks a comment as spam (kept 30 days, then deleted).
IP addresses are only kept as a daily-salted hash.

## Moving comments from WordPress

1. In WordPress: **Tools → Export → All content**. The file includes commenters' emails, which the
   public REST API doesn't.
2. In the new site's repo:

   ```bash
   npx pagestack-comments-import export.xml --out src/content/comments [--map slugs.json]
   ```

   Approved comments only; spam, trash, held comments, pingbacks and trackbacks are left behind.
   `--map` maps WordPress slugs to new ones. The command lists posts whose comments were closed.
3. Load `known-commenters.json` (email hashes) into the service, then delete the file:

   ```bash
   curl -X POST https://comments.example.com/admin/sites/my-site/known \
     -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' --data @known-commenters.json
   ```

## Develop

```bash
npm install
npm test        # node's test runner, no build step
npm run check   # types
```

Node 22.18+ runs the TypeScript directly. Nothing here is specific to one site: vary it by prop or
site setting.

## License

MIT
