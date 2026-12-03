-- The comment service's D1 database. Apply with:
--   npx wrangler d1 execute pagestack-comments --remote --file schema.sql

CREATE TABLE IF NOT EXISTS sites (
  id TEXT PRIMARY KEY,
  data TEXT NOT NULL -- JSON: see Site in src/service/store.ts
);

CREATE TABLE IF NOT EXISTS comments (
  id TEXT PRIMARY KEY,
  site TEXT NOT NULL,
  post TEXT NOT NULL,
  parent TEXT,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  email_hash TEXT NOT NULL,
  url TEXT,
  html TEXT NOT NULL,
  owner INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL, -- pending | confirming | approved | spam | deleted
  ip_hash TEXT,
  user_agent TEXT,
  created TEXT NOT NULL,
  decided TEXT,
  committed TEXT
);
CREATE INDEX IF NOT EXISTS comments_site_status ON comments (site, status, created);
CREATE INDEX IF NOT EXISTS comments_site_ip ON comments (site, ip_hash, created);
CREATE INDEX IF NOT EXISTS comments_site_email ON comments (site, email_hash);

-- Emails (hashed) with an approved comment on a site: their next comments go up straight away.
CREATE TABLE IF NOT EXISTS known (
  site TEXT NOT NULL,
  email_hash TEXT NOT NULL,
  added TEXT NOT NULL,
  PRIMARY KEY (site, email_hash)
);
