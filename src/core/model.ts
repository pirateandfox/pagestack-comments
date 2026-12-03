// The comments file: src/content/comments/<post>.json in the site's repo, one per post with
// comments. The site builds it into the post page; the service rewrites it on every approval.

export interface PublicComment {
  id: string;
  parent: string | null;
  name: string;
  url: string | null;
  /** SHA-256 of the lower-cased email, for Gravatar. */
  avatar: string | null;
  /** ISO date-time, UTC. */
  date: string;
  /** Cleaned HTML (see sanitize.ts). */
  html: string;
  /** The site owner's own comment. */
  owner?: boolean;
  /** The WordPress comment id, for old #comment-<id> links. */
  wp?: number;
}

export interface CommentsFile {
  post: string;
  comments: PublicComment[];
}

export const COMMENTS_DIR = 'src/content/comments';

export const commentsPath = (post: string, dir = COMMENTS_DIR) => `${dir.replace(/\/+$/, '')}/${post}.json`;

/** A post slug as used in file names: lower-case letters, digits, hyphens and underscores. */
export const validPost = (post: string) => /^[a-z0-9][a-z0-9_-]{0,199}$/i.test(post);

export function parseFile(text: string | null, post: string): CommentsFile {
  if (!text) return { post, comments: [] };
  const data = JSON.parse(text);
  return { post, comments: Array.isArray(data?.comments) ? data.comments : [] };
}

const byDate = (a: PublicComment, b: PublicComment) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id);

/** Adds or replaces comments, oldest first. */
export function upsert(file: CommentsFile, add: PublicComment[]): CommentsFile {
  const ids = new Set(add.map((c) => c.id));
  return { post: file.post, comments: [...file.comments.filter((c) => !ids.has(c.id)), ...add].sort(byDate) };
}

/** Removes comments by id. Replies to a removed comment move up to its parent, so they stay visible. */
export function remove(file: CommentsFile, idsToRemove: string[]): CommentsFile {
  const gone = new Map(file.comments.filter((c) => idsToRemove.includes(c.id)).map((c) => [c.id, c.parent]));
  const lift = (p: string | null): string | null => (p && gone.has(p) ? lift(gone.get(p)!) : p);
  return { post: file.post, comments: file.comments.filter((c) => !gone.has(c.id)).map((c) => ({ ...c, parent: lift(c.parent) })) };
}

export const serialize = (file: CommentsFile) => JSON.stringify(file, null, 2) + '\n';

export interface ThreadNode extends PublicComment {
  replies: ThreadNode[];
  depth: number;
}

/**
 * Comments as a tree for rendering, oldest first at each level. Replies nested deeper than maxDepth
 * are shown at maxDepth, as WordPress does with "nested comments N levels deep".
 */
export function thread(comments: PublicComment[], maxDepth = 5): ThreadNode[] {
  const nodes = new Map<string, ThreadNode>(comments.map((c) => [c.id, { ...c, replies: [], depth: 1 }]));
  const roots: ThreadNode[] = [];
  for (const c of [...comments].sort(byDate)) {
    const node = nodes.get(c.id)!;
    let parent = c.parent ? nodes.get(c.parent) : undefined;
    while (parent && parent.depth >= maxDepth) parent = parent.parent ? nodes.get(parent.parent) : undefined;
    if (parent) {
      node.depth = parent.depth + 1;
      parent.replies.push(node);
    } else roots.push(node);
  }
  return roots;
}
