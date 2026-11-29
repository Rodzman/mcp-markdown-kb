/** A parsed Markdown note. `path` is POSIX-style and relative to the KB root. */
export interface Note {
  readonly path: string;
  readonly title: string;
  /** Lower-cased tags from frontmatter `tags` plus inline `#tags` in the body. */
  readonly tags: readonly string[];
  readonly frontmatter: Readonly<Record<string, string | string[]>>;
  readonly headings: readonly string[];
  /** Note body without frontmatter. */
  readonly body: string;
  /** Raw link targets found in the note: `[[Wiki links]]` and relative `.md` links. */
  readonly links: readonly string[];
  /** Raw `[[Wiki link]]` targets. Resolved globally (title, file stem or root-relative path). */
  readonly wikilinks: readonly string[];
  /** Raw `[text](target.md)` targets. Resolved relative to the note's own folder. */
  readonly markdownLinks: readonly string[];
  readonly wordCount: number;
  readonly modifiedAt: string;
}

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/gm;
const WIKILINK_RE = /\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g;
const MD_LINK_RE = /\[[^\]]*\]\(([^)\s]+\.md)(?:#[^)]*)?\)/g;
/** Opening/closing code fence: up to 3 spaces, then 3+ backticks or tildes. */
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
/** ATX heading line: up to 3 spaces, 1-6 `#`, then a space or end of line. */
const ATX_HEADING_LINE_RE = /^ {0,3}#{1,6}(?:\s|$)/;
/** Inline code span: a run of backticks closed by a run of the same length. */
const INLINE_CODE_RE = /(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g;
/**
 * Obsidian-style `#tag`: starts the line or follows whitespace, made of
 * letters, digits, `_`, `-` and `/` (nesting). Purely numeric tokens such as
 * `#2024` are not tags.
 */
const INLINE_TAG_RE = /(?<=^|\s)#([\p{L}\p{N}_\-/]+)/gu;

/**
 * Extract `#tags` from a note body, skipping fenced code blocks (``` and ~~~),
 * inline code spans and ATX heading lines (`# Title`, `## Notes #x`).
 * Returned tags are lower-cased, without the `#`, in order of first appearance.
 */
export function extractInlineTags(body: string): string[] {
  const kept: string[] = [];
  let fence: { char: string; length: number } | null = null;
  for (const line of body.split(/\r?\n/)) {
    const marker = FENCE_RE.exec(line)?.[1];
    if (fence) {
      // A closing fence uses the same character, is at least as long, and has nothing after it.
      if (marker && marker[0] === fence.char && marker.length >= fence.length && line.trim() === marker) fence = null;
      continue;
    }
    if (marker) {
      fence = { char: marker[0] as string, length: marker.length };
      continue;
    }
    if (ATX_HEADING_LINE_RE.test(line)) continue;
    kept.push(line);
  }

  const text = kept.join('\n').replace(INLINE_CODE_RE, ' ');
  const tags: string[] = [];
  for (const m of text.matchAll(INLINE_TAG_RE)) {
    const tag = (m[1] as string).replace(/\/+$/, '').toLowerCase();
    if (tag && !/^[\p{N}/]+$/u.test(tag)) tags.push(tag);
  }
  return [...new Set(tags)];
}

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
  const fmTags = Array.isArray(rawTags) ? rawTags : typeof rawTags === 'string' ? rawTags.split(/[,\s]+/) : [];
  const tags = [...fmTags, ...extractInlineTags(body)];

  const wikilinks: string[] = [];
  for (const m of body.matchAll(WIKILINK_RE)) wikilinks.push((m[1] as string).trim());
  const markdownLinks: string[] = [];
  for (const m of body.matchAll(MD_LINK_RE)) markdownLinks.push(m[1] as string);

  return {
    path,
    title,
    tags: [...new Set(tags.map((t) => t.trim().toLowerCase()).filter(Boolean))],
    frontmatter,
    headings,
    body,
    links: [...wikilinks, ...markdownLinks],
    wikilinks,
    markdownLinks,
    wordCount: body.split(/\s+/).filter(Boolean).length,
    modifiedAt: modifiedAt.toISOString(),
  };
}

export function fileStem(path: string): string {
  const base = path.split('/').pop() ?? path;
  return base.replace(/\.md$/i, '');
}
