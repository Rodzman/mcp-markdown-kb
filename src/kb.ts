import { readdir, readFile, stat } from 'node:fs/promises';
import { join, posix, relative, resolve, sep } from 'node:path';
import { fileStem, parseNote, type Note } from './markdown.ts';
import { Bm25Index, snippet } from './search.ts';

export interface SearchResult {
  readonly path: string;
  readonly title: string;
  readonly tags: readonly string[];
  readonly score: number;
  readonly snippet: string;
}

export interface SearchOptions {
  readonly limit?: number;
  /** Only return notes carrying this tag (case-insensitive). */
  readonly tag?: string;
}

/**
 * In-memory view of a folder of Markdown notes. Call `load()` once, then
 * `reload()` whenever the folder changes.
 */
export class KnowledgeBase {
  readonly root: string;
  #notes = new Map<string, Note>();
  #index = new Bm25Index<string>();
  /** Lower-cased title / file stem / path -> note path, for resolving links. */
  #aliases = new Map<string, string>();
  #loadedAt: Date | null = null;

  constructor(root: string) {
    this.root = resolve(root);
  }

  get size(): number {
    return this.#notes.size;
  }

  get loadedAt(): Date | null {
    return this.#loadedAt;
  }

  async load(): Promise<void> {
    const notes = new Map<string, Note>();
    const index = new Bm25Index<string>();
    const aliases = new Map<string, string>();

    for (const abs of await walk(this.root)) {
      const path = toPosix(relative(this.root, abs));
      const [raw, info] = await Promise.all([readFile(abs, 'utf8'), stat(abs)]);
      const note = parseNote(raw, path, info.mtime);
      notes.set(path, note);
      index.add(path, [
        { text: note.title, weight: 3 },
        { text: note.tags.join(' '), weight: 2 },
        { text: note.headings.join(' '), weight: 2 },
        { text: note.body, weight: 1 },
      ]);
      aliases.set(path.toLowerCase(), path);
      aliases.set(path.toLowerCase().replace(/\.md$/, ''), path);
      aliases.set(fileStem(path).toLowerCase(), path);
      aliases.set(note.title.toLowerCase(), path);
    }

    this.#notes = notes;
    this.#index = index;
    this.#aliases = aliases;
    this.#loadedAt = new Date();
  }

  reload(): Promise<void> {
    return this.load();
  }

  list(tag?: string): Note[] {
    const wanted = tag?.toLowerCase();
    return [...this.#notes.values()]
      .filter((n) => !wanted || n.tags.includes(wanted))
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  /** Look a note up by relative path. Rejects anything that escapes the root. */
  get(path: string): Note | undefined {
    const normalised = toPosix(path).replace(/^\.?\//, '');
    const abs = resolve(this.root, normalised);
    if (abs !== this.root && !abs.startsWith(this.root + sep)) return undefined;
    return this.#notes.get(normalised);
  }

  /** Resolve a `[[Wiki link]]` or relative link target to a note. */
  resolveLink(target: string): Note | undefined {
    const key = toPosix(target).replace(/^\.?\//, '').toLowerCase();
    const path = this.#aliases.get(key) ?? this.#aliases.get(key.replace(/\.md$/, ''));
    return path ? this.#notes.get(path) : undefined;
  }

  /**
   * Resolve a `[text](target.md)` link written inside the note at `fromPath`.
   *
   * - `../x.md`, `x.md`, `./x.md` are resolved against the folder of `fromPath`
   *   (standard Markdown semantics); `/x.md` is resolved against the KB root.
   * - If nothing exists there, fall back to `resolveLink` (root path, title or
   *   file stem), so links that worked before keep working.
   * - If the target climbs above the root, fall back to matching its file name.
   */
  resolveMarkdownLink(target: string, fromPath: string): Note | undefined {
    const posixTarget = toPosix(target);
    if (/^[a-z][a-z0-9+.-]*:/i.test(posixTarget)) return undefined; // http:, mailto:, ...
    const joined = posixTarget.startsWith('/')
      ? posix.normalize(posixTarget.slice(1))
      : posix.normalize(posix.join(posix.dirname(fromPath), posixTarget));
    if (joined === '..' || joined.startsWith('../')) {
      const stem = fileStem(joined).toLowerCase();
      const path = this.#aliases.get(stem);
      return path ? this.#notes.get(path) : undefined;
    }
    const path = this.#aliases.get(joined.toLowerCase());
    return (path ? this.#notes.get(path) : undefined) ?? this.resolveLink(posixTarget);
  }

  /** Notes whose links resolve to `path`. */
  backlinks(path: string): Note[] {
    const target = this.get(path);
    if (!target) return [];
    return this.list().filter(
      (n) =>
        n.path !== target.path &&
        (n.wikilinks.some((l) => this.resolveLink(l)?.path === target.path) ||
          n.markdownLinks.some((l) => this.resolveMarkdownLink(l, n.path)?.path === target.path)),
    );
  }

  tags(): { tag: string; count: number }[] {
    const counts = new Map<string, number>();
    for (const note of this.#notes.values()) {
      for (const tag of note.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
    return [...counts.entries()]
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
  }

  search(query: string, options: SearchOptions = {}): SearchResult[] {
    const wanted = options.tag?.toLowerCase();
    const limit = options.limit ?? 10;
    // Over-fetch when filtering by tag so the limit applies after the filter.
    const hits = this.#index.search(query, wanted ? this.#notes.size : limit);
    const results: SearchResult[] = [];
    for (const hit of hits) {
      const note = this.#notes.get(hit.id);
      if (!note || (wanted && !note.tags.includes(wanted))) continue;
      results.push({
        path: note.path,
        title: note.title,
        tags: note.tags,
        score: Number(hit.score.toFixed(4)),
        snippet: snippet(note.body, query),
      });
      if (results.length >= limit) break;
    }
    return results;
  }
}

async function walk(dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(full)));
    else if (entry.isFile() && /\.(md|markdown)$/i.test(entry.name)) out.push(full);
  }
  return out.sort();
}

function toPosix(p: string): string {
  return p.split(sep).join('/');
}
