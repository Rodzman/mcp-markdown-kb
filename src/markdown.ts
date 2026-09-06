/** A parsed Markdown note. `path` is POSIX-style and relative to the KB root. */
export interface Note {
  readonly path: string;
  readonly title: string;
  readonly tags: readonly string[];
  readonly frontmatter: Readonly<Record<string, string | string[]>>;
  readonly headings: readonly string[];
  /** Note body without frontmatter. */
  readonly body: string;
  /** Raw link targets found in the note: `[[Wiki links]]` and relative `.md` links. */
  readonly links: readonly string[];
  readonly wordCount: number;
  readonly modifiedAt: string;
}

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/gm;
const WIKILINK_RE = /\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g;
const MD_LINK_RE = /\[[^\]]*\]\(([^)\s]+\.md)(?:#[^)]*)?\)/g;

/**
 * Minimal YAML-subset frontmatter parser: `key: value`, inline lists
 * `[a, b]`, and block lists (`- a`). Enough for the metadata people actually
 * put on notes without pulling in a YAML dependency.
 */
export function parseFrontmatter(block: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  let currentListKey: string | null = null;
  for (const rawLine of block.split(/\r?\n/)) {
    const line = rawLine.replace(/\s+$/, '');
    if (!line.trim() || line.trimStart().startsWith('#')) continue;

    const item = /^\s*-\s+(.*)$/.exec(line);
    if (item && currentListKey) {
      (out[currentListKey] as string[]).push(unquote(item[1] ?? ''));
      continue;
    }

    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1] as string;
    const value = (kv[2] ?? '').trim();
    if (value === '') {
      out[key] = [];
      currentListKey = key;
    } else if (value.startsWith('[') && value.endsWith(']')) {
      out[key] = value
        .slice(1, -1)
        .split(',')
        .map((s) => unquote(s.trim()))
        .filter(Boolean);
      currentListKey = null;
    } else {
      out[key] = unquote(value);
      currentListKey = null;
    }
  }
  return out;
}

function unquote(s: string): string {
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

export function parseNote(raw: string, path: string, modifiedAt: Date): Note {
  const fm = FRONTMATTER_RE.exec(raw);
  const frontmatter = fm ? parseFrontmatter(fm[1] ?? '') : {};
  const body = fm ? raw.slice(fm[0].length) : raw;

  const headings: string[] = [];
  for (const m of body.matchAll(HEADING_RE)) headings.push((m[2] as string).trim());

  const fmTitle = frontmatter['title'];
  const title =
    (typeof fmTitle === 'string' && fmTitle) ||
    headings[0] ||
    fileStem(path);

  const rawTags = frontmatter['tags'];
  const tags = Array.isArray(rawTags) ? rawTags : typeof rawTags === 'string' ? rawTags.split(/[,\s]+/) : [];

  const links: string[] = [];
  for (const m of body.matchAll(WIKILINK_RE)) links.push((m[1] as string).trim());
  for (const m of body.matchAll(MD_LINK_RE)) links.push(m[1] as string);

  return {
    path,
    title,
    tags: [...new Set(tags.map((t) => t.trim().toLowerCase()).filter(Boolean))],
    frontmatter,
    headings,
    body,
    links,
    wordCount: body.split(/\s+/).filter(Boolean).length,
    modifiedAt: modifiedAt.toISOString(),
  };
}

export function fileStem(path: string): string {
  const base = path.split('/').pop() ?? path;
  return base.replace(/\.md$/i, '');
}
