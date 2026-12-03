// Comment HTML. Everything a visitor sends, and every comment imported from WordPress, goes through
// cleanComment() before it is stored: a short list of tags survives, every attribute but a link's
// href is dropped, links get rel="nofollow ugc", and anything else is escaped as text. Plain text
// (what the form sends) becomes paragraphs, as WordPress's wpautop does.

const ALLOWED = new Set(['p', 'br', 'a', 'em', 'strong', 'b', 'i', 'code', 'blockquote', 'ul', 'ol', 'li', 'pre']);
const VOID = new Set(['br']);
const RENAME: Record<string, string> = { b: 'strong', i: 'em' };
const BLOCK = new Set(['p', 'blockquote', 'ul', 'ol', 'li', 'pre']);
// Elements whose content is dropped along with them.
const DROP_CONTENT = new Set(['script', 'style', 'iframe', 'object', 'embed', 'template', 'noscript', 'textarea', 'select', 'svg', 'math']);

export const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const decodeEntities = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (_, e: string) => {
    const k = e.toLowerCase();
    if (k[0] === '#') {
      const n = k[1] === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
      return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : '';
    }
    return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' } as Record<string, string>)[k];
  });

/** A safe absolute link, or null. */
export function safeUrl(raw: string): string | null {
  const v = decodeEntities(raw).trim().replace(/[\u0000-\u001f\s]+/g, '');
  if (!v) return null;
  try {
    const u = new URL(v);
    if (!['http:', 'https:', 'mailto:'].includes(u.protocol)) return null;
    return u.href;
  } catch {
    return null;
  }
}

function attr(attrs: string, name: string): string | null {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(attrs);
  return m ? (m[1] ?? m[2] ?? m[3] ?? '') : null;
}

/** Turns text (escaped already) into paragraphs: blank lines split them, single newlines are <br>. */
function autop(text: string): string {
  return text
    .split(/\n[ \t]*\n+/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p>${p.replace(/\n/g, '<br>')}</p>`)
    .join('');
}

/** Cleans comment HTML (or plain text) to the allowed tags. */
export function cleanComment(input: string): string {
  const src = input.replace(/\r\n?/g, '\n').replace(/\u0000/g, '');
  // Output is collected in top-level runs: a block element (p, blockquote, lists, pre) is one run,
  // and text or inline elements between blocks form another, which is turned into paragraphs.
  const runs: { block: boolean; html: string[] }[] = [];
  const open: string[] = [];
  const emit = (html: string, startsBlock = false) => {
    const last = runs[runs.length - 1];
    if (!last || (open.length === 0 && (startsBlock || last.block))) runs.push({ block: startsBlock, html: [html] });
    else last.html.push(html);
  };
  let dropping: string | null = null;
  let i = 0;
  const re = /<!--[\s\S]*?(?:-->|$)|<\/?([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[^\s"'>\/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)*)\s*\/?>/g;
  const text = (t: string) => { if (t) emit(escapeHtml(decodeEntities(t))); };
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    if (!dropping) text(src.slice(i, m.index));
    i = m.index + m[0].length;
    if (m[0].startsWith('<!--')) continue;
    const closing = m[0][1] === '/';
    const raw = m[1].toLowerCase();
    if (dropping) {
      if (closing && raw === dropping) dropping = null;
      continue;
    }
    if (DROP_CONTENT.has(raw)) {
      if (!closing && !m[0].endsWith('/>')) dropping = raw;
      continue;
    }
    if (!ALLOWED.has(raw)) continue;
    const tag = RENAME[raw] ?? raw;
    if (closing) {
      const at = open.lastIndexOf(tag);
      if (at === -1) continue;
      while (open.length > at) { const t = open[open.length - 1]; if (t !== 'span') emit(`</${t}>`); open.pop(); }
      continue;
    }
    if (VOID.has(tag)) { emit(`<${tag}>`); continue; }
    if (tag === 'a') {
      const href = safeUrl(attr(m[2], 'href') ?? '');
      if (!href) { open.push('span'); continue; }
      emit(`<a href="${escapeHtml(href)}" rel="nofollow ugc">`);
    } else {
      emit(`<${tag}>`, BLOCK.has(tag) && open.length === 0);
    }
    open.push(tag);
  }
  if (!dropping) text(src.slice(i));
  while (open.length) { const t = open[open.length - 1]; if (t !== 'span') emit(`</${t}>`); open.pop(); }
  return runs
    .map((r) => (r.block ? r.html.join('') : autop(r.html.join(''))))
    .join('')
    .replace(/<p>\s*<\/p>/g, '');
}

/** Plain text of comment HTML, for emails and length checks. */
export function textOf(html: string): string {
  return decodeEntities(html.replace(/<br>/g, '\n').replace(/<\/(p|li|blockquote|pre)>/g, '\n\n').replace(/<[^>]+>/g, ''))
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

