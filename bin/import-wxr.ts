#!/usr/bin/env node
// pagestack-comments-import <export.xml> [--out src/content/comments] [--types post,page] [--map slugs.json] [--known file]
//
// Writes one comments file per post into --out, and prints what was imported and skipped. Also
// writes known-commenters.json (email hashes, for the comment service) in the current folder, or
// at --known: load it into the service and don't commit it. --map is a JSON object from WordPress
// slug to the new site's slug, for posts whose address changed.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { importWxr } from '../src/import/wxr.ts';
import { commentsPath, serialize } from '../src/core/model.ts';

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? null : args.splice(i, 2)[1];
};
const out = flag('out') ?? 'src/content/comments';
const types = flag('types')?.split(',');
const mapFile = flag('map');
const knownFile = flag('known') ?? 'known-commenters.json';
const file = args[0];
if (!file) {
  console.error('Usage: pagestack-comments-import <export.xml> [--out src/content/comments] [--types post,page] [--map slugs.json] [--known file]');
  process.exit(1);
}

const map: Record<string, string> = mapFile ? JSON.parse(await readFile(mapFile, 'utf8')) : {};
const result = await importWxr(await readFile(file, 'utf8'), { types, slugFor: ({ slug }) => map[slug] ?? slug });

await mkdir(out, { recursive: true });
for (const f of result.files) await writeFile(commentsPath(f.post, out), serialize(f));
await writeFile(knownFile, JSON.stringify({ hashes: result.known }) + '\n');

console.log(`${result.stats.comments} comments on ${result.stats.posts} posts → ${out}/`);
console.log(`${result.known.length} known commenters → ${knownFile} (load into the service, then delete it: it isn't site content)`);
const skipped = Object.entries(result.stats.skipped);
if (skipped.length) console.log(`Skipped: ${skipped.map(([k, n]) => `${n} ${k}`).join(', ')}`);
if (result.closed.length) console.log(`Comments were closed on ${result.closed.length} posts; set comments: false on: ${result.closed.join(', ')}`);
