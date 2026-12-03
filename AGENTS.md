# Working on PageStack Comments

Read README.md first: what it is and how the parts fit.

- `src/core/`: pure logic shared by the service, the component and the importer (cleaning comment
  HTML, checks, tokens, the comments file). Runs in Workers, Node and the browser: Web APIs only.
- `src/service/`: the Worker. `app.ts` is the whole HTTP surface; `store.ts` (D1 + in-memory),
  `github.ts` (GitHub App), `mail.ts` (Resend) are swappable, and tests use the in-memory ones.
- `src/import/wxr.ts` + `bin/import-wxr.ts`: the WordPress importer.
- `astro/`: the component and its script.

Rules:

- No build step: the package ships TypeScript. Only erasable syntax (no parameter properties, enums
  or namespaces), so Node runs it directly. `npm test` and `npm run check` must pass.
- Every piece of HTML from a visitor or an import goes through `cleanComment`. No email address is
  ever written to a site's repo.
- Nothing site-specific: no site names, URLs or content in this repo.
- The comments file shape (`src/core/model.ts`) and the component's props are public API.
