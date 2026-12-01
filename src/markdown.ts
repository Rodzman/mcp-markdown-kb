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
  /**
   * All link targets found in the note: `wikilinks` followed by `markdownLinks`.
   * Links in fenced code blocks and inline code are ignored; links in headings count.
   */
  readonly links: readonly string[];
  /** Raw `[[Wiki link]]` targets. Resolved globally (title, file stem or root-relative path). */
  readonly wikilinks: readonly string[];
  /**
   * `[text](target.md)` targets, percent-decoded and without `<>`, `#anchor` or
   * title. Resolved relative to the note's own folder.
   */
  readonly markdownLinks: readonly string[];
  readonly wordCount: number;
  readonly modifiedAt: string;
}

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;
const WIKILINK_RE = /\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g;
/**
 * `[text](target.md)` with an optional `#anchor` and `"title"`. The target is
 * either bare (no spaces; `%20` allowed) or wrapped in `<...>` (spaces allowed).
 * Group 1 is the `<...>` form, group 2 the bare form.
 */
const MD_LINK_RE =
  /\[[^\]]*\]\(\s*(?:<([^<>\n]+?\.md)(?:#[^<>\n]*)?>|([^)\s<>]+?\.md)(?:#[^)\s]*)?)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;
/** Opening/closing code fence: up to 3 spaces, then 3+ backticks or tildes. */
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
/** ATX heading: up to 3 spaces, 1-6 `#`, then a space (or end); optional closing `#`s after a space. */
const ATX_RE = /^ {0,3}#{1,6}(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
/** Setext underline: up to 3 spaces, then only `=` or only `-`. */
const SETEXT_RE = /^ {0,3}(?:=+|-+)[ \t]*$/;
/** Lines that open a list item or a block quote: they never start a setext paragraph. */
const CONTAINER_RE = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)|^ {0,3}>/;
/** Inline code span: a run of backticks closed by a run of the same length. */
const INLINE_CODE_RE = /(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g;
/**
 * Obsidian-style `#tag`: starts the line or follows whitespace or `(`, made of
 * letters, digits, `_`, `-` and `/` (nesting). Purely numeric tokens such as
 * `#2024` are not tags.
 */
const INLINE_TAG_RE = /(?<=^|[\s(])#([\p{L}\p{N}_\-/]+)/gu;

type LineKind = 'code' | 'heading' | 'text';

interface BodyScan {
  /** One entry per input line, classified as fenced code, heading or other text. */
  readonly lines: ReadonlyArray<{ readonly text: string; readonly kind: LineKind }>;
  /** Heading texts in document order (ATX and setext), excluding fenced code. */
  readonly headings: readonly string[];
}

/**
 * Classify the lines of a note body following the CommonMark block rules this
 * project cares about: fenced code blocks (``` and ~~~, longer fences, unclosed
 * fences run to the end), ATX headings (`## Title`) and setext headings
 * (a paragraph underlined with `===` or `---`).
 */
export function scanBody(body: string): BodyScan {
  const lines: { text: string; kind: LineKind }[] = [];
  const headings: string[] = [];
  let fence: { char: string; length: number } | null = null;
  /** Indices of the lines of the paragraph currently open (setext candidates). */
  let paragraph: number[] = [];
  /** Inside a list item or block quote until the next blank line. */
  let inContainer = false;

  for (const text of body.split(/\r?\n/)) {
    const marker = FENCE_RE.exec(text)?.[1];
    if (fence) {
      lines.push({ text, kind: 'code' });
      // A closing fence uses the same character, is at least as long, and has nothing after it.
      if (marker && marker[0] === fence.char && marker.length >= fence.length && text.trim() === marker) fence = null;
      continue;
    }
    if (marker) {
      fence = { char: marker[0] as string, length: marker.length };
      lines.push({ text, kind: 'code' });
      paragraph = [];
      continue;
    }

    const atx = ATX_RE.exec(text);
    if (atx) {
      lines.push({ text, kind: 'heading' });
      const heading = (atx[1] ?? '').trim();
      if (heading) headings.push(heading);
      paragraph = [];
      continue;
    }

    if (SETEXT_RE.test(text) && paragraph.length > 0) {
      const heading = paragraph.map((i) => (lines[i] as { text: string }).text.trim()).join(' ');
      for (const i of paragraph) (lines[i] as { kind: LineKind }).kind = 'heading';
      lines.push({ text, kind: 'heading' });
      headings.push(heading);
      paragraph = [];
      continue;
    }

    lines.push({ text, kind: 'text' });
    if (!text.trim()) {
      paragraph = [];
      inContainer = false;
    } else if (CONTAINER_RE.test(text)) {
      paragraph = [];
      inContainer = true;
    } else if (!inContainer && (paragraph.length > 0 || !/^ {4,}|^\t/.test(text))) {
      // A paragraph cannot start with 4+ spaces of indentation (that is an indented code block).
      paragraph.push(lines.length - 1);
    }
  }
  return { lines, headings };
}

/**
 * Join the lines of the given kinds and blank out inline code spans, so that
 * nothing written as code (fenced blocks or `inline`) is parsed as a tag or link.
 */
function proseText(scan: BodyScan, kinds: readonly LineKind[]): string {
  return scan.lines
    .filter((l) => kinds.includes(l.kind))
    .map((l) => l.text)
    .join('\n')
    .replace(INLINE_CODE_RE, ' ');
}

/**
 * Extract `#tags` from a note body, skipping fenced code blocks (``` and ~~~),
 * inline code spans and heading lines (ATX `## Notes #x` and setext).
 * Returned tags are lower-cased, without the `#`, in order of first appearance.
 */
export function extractInlineTags(body: string, scan: BodyScan = scanBody(body)): string[] {
  const text = proseText(scan, ['text']);
  const tags: string[] = [];
  for (const m of text.matchAll(INLINE_TAG_RE)) {
    const tag = (m[1] as string).replace(/\/+$/, '').toLowerCase();
    if (tag && !/^[\p{N}/]+$/u.test(tag)) tags.push(tag);
  }
  return [...new Set(tags)];
}

/** Percent-decode a link target (`my%20note.md` -> `my note.md`); keep it as-is if malformed. */
function decodeTarget(target: string): string {
  try {
    return decodeURIComponent(target);
  } catch {
    return target;
  }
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

  const scan = scanBody(body);
  const headings = [...scan.headings];

  const fmTitle = frontmatter['title'];
  const title =
    (typeof fmTitle === 'string' && fmTitle) ||
    headings[0] ||
    fileStem(path);

  const rawTags = frontmatter['tags'];
  const fmTags = Array.isArray(rawTags) ? rawTags : typeof rawTags === 'string' ? rawTags.split(/[,\s]+/) : [];
  const tags = [...fmTags, ...extractInlineTags(body, scan)];

  // Links count in text and headings, but not in fenced code blocks or inline code.
  const linkText = proseText(scan, ['text', 'heading']);
  const wikilinks: string[] = [];
  for (const m of linkText.matchAll(WIKILINK_RE)) wikilinks.push((m[1] as string).trim());
  const markdownLinks: string[] = [];
  for (const m of linkText.matchAll(MD_LINK_RE)) markdownLinks.push(decodeTarget((m[1] ?? m[2]) as string));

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
