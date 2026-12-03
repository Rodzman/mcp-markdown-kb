import { watch as fsWatch } from 'node:fs';
import { lstat, readdir, readFile, stat } from 'node:fs/promises';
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

/** What a `refresh()` changed. */
export interface RefreshResult {
  /** Paths of notes that were added or re-read. */
  readonly updated: readonly string[];
  /** Paths of notes that were removed. */
  readonly removed: readonly string[];
  /**
   * True when the note list itself changed: a note was added or removed, or
   * its title or tags changed. Edits to the body alone leave it false.
   */
  readonly listChanged: boolean;
}

export interface WatchOptions {
  /** Wait this long after the last file event before refreshing. Default 200 ms. */
  readonly debounceMs?: number;
  /** Called after each refresh that changed something. */
  readonly onChange?: (result: RefreshResult) => void;
  /** Called when the watcher or a refresh fails. The watcher keeps running when it can. */
  readonly onError?: (error: unknown) => void;
}

export interface Watcher {
  /** Stop watching. Pending changes are dropped. */
  close(): void;
}

/**
 * In-memory view of a folder of Markdown notes. Call `load()` once, then
 * `watch()` to follow changes, or `reload()` / `refresh()` by hand.
 */
export class KnowledgeBase {
  readonly root: string;
  #notes = new Map<string, Note>();
  #index = new Bm25Index<string>();
  /** Lower-cased title / file stem / path -> note path, for resolving links. */
  #aliases = new Map<string, string>();
  #loadedAt: Date | null = null;
  /**
   * `load()` and `refresh()` run one at a time, in call order. Without this, a
   * full reload that started earlier could replace a newer refresh with the
   * snapshot it read before.
   */
  #lock: Promise<unknown> = Promise.resolve();

  constructor(root: string) {
    this.root = resolve(root);
  }

  get size(): number {
    return this.#notes.size;
  }

  get loadedAt(): Date | null {
    return this.#loadedAt;
  }

  load(): Promise<void> {
    return this.#exclusive(() => this.#loadNow());
  }

  /** Run `task` after every earlier `load()` / `refresh()` has finished. */
  #exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#lock.then(task, task);
    this.#lock = run.catch(() => undefined);
    return run;
  }

  async #loadNow(): Promise<void> {
    const notes = new Map<string, Note>();
    const index = new Bm25Index<string>();
    for (const abs of await walk(this.root)) {
      const note = await readNote(abs, this.root);
      notes.set(note.path, note);
      index.add(note.path, indexFields(note));
    }
    this.#notes = notes;
    this.#index = index;
    this.#aliases = buildAliases(notes);
    this.#loadedAt = new Date();
  }

  reload(): Promise<void> {
    return this.load();
  }

  /**
   * Re-read only the given paths (relative to the root, files or folders) and
   * update the index in place. A path that no longer exists removes its note,
   * or every note under it when it was a folder. Hidden paths, `node_modules`
   * and non-Markdown files are ignored.
   */
  refresh(paths: Iterable<string>): Promise<RefreshResult> {
    const list = [...paths];
    return this.#exclusive(() => this.#refreshNow(list));
  }

  async #refreshNow(paths: readonly string[]): Promise<RefreshResult> {
    const updated: string[] = [];
    const removed: string[] = [];
    let listChanged = false;

    const removeNote = (path: string) => {
      if (!this.#notes.delete(path)) return;
      this.#index.remove(path);
      removed.push(path);
      listChanged = true;
    };

    for (const raw of new Set(paths)) {
      const rel = posix.normalize(toPosix(raw)).replace(/^\.?\/+/, '').replace(/\/+$/, '');
      if (!rel || rel === '.' || rel === '..' || rel.startsWith('../') || isIgnored(rel)) continue;
      const abs = join(this.root, ...rel.split('/'));
      // lstat, like walk(): symbolic links are not followed, neither at the end
      // of the path nor in a parent folder (which could point outside the root).
      const info = (await hasSymlinkedParent(this.root, rel)) ? null : await lstat(abs).catch(() => null);

      if (info?.isDirectory()) {
        removeNote(rel); // It may have been a note file before.
        const files = new Set((await walk(abs)).map((f) => toPosix(relative(this.root, f))));
        for (const path of [...this.#notes.keys()]) {
          if (path.startsWith(`${rel}/`) && !files.has(path)) removeNote(path);
        }
        for (const file of files) listChanged = (await this.#upsert(file, updated)) || listChanged;
      } else if (info?.isFile() && isMarkdown(rel)) {
        // It may have been a folder of notes before.
        for (const path of [...this.#notes.keys()]) if (path.startsWith(`${rel}/`)) removeNote(path);
        listChanged = (await this.#upsert(rel, updated)) || listChanged;
      } else {
        // Gone (or no longer a Markdown file): drop the note and anything that lived under it.
        removeNote(rel);
        for (const path of [...this.#notes.keys()]) if (path.startsWith(`${rel}/`)) removeNote(path);
      }
    }

    if (updated.length || removed.length) this.#aliases = buildAliases(this.#notes);
    return { updated, removed, listChanged };
  }

  /**
   * Follow changes in the folder with a recursive `fs.watch` and refresh the
   * affected notes, debounced. Throws if the platform cannot watch the folder.
   */
  watch(options: WatchOptions = {}): Watcher {
    const debounceMs = options.debounceMs ?? 200;
    const pending = new Set<string>();
    let fullReload = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    /** Refreshes run one at a time, in order. */
    let queue: Promise<void> = Promise.resolve();

    const flush = () => {
      timer = undefined;
      const paths = [...pending];
      const everything = fullReload;
      pending.clear();
      fullReload = false;
      queue = queue.then(async () => {
        if (closed) return;
        try {
          const result = everything ? await this.#reloadAndDiff() : await this.refresh(paths);
          if (!closed && (result.updated.length || result.removed.length)) options.onChange?.(result);
        } catch (error) {
          options.onError?.(error);
        }
      });
    };

    const watcher = fsWatch(this.root, { recursive: true }, (_event, filename) => {
      // Some platforms do not report the file name; fall back to a full rescan.
      if (filename == null) fullReload = true;
      else pending.add(filename.toString());
      clearTimeout(timer);
      timer = setTimeout(flush, debounceMs);
    });
    watcher.on('error', (error) => options.onError?.(error));

    return {
      close: () => {
        closed = true;
        clearTimeout(timer);
        watcher.close();
      },
    };
  }

  /** Read one note into the index. Returns true if the note list changed (new note, title or tags). */
  async #upsert(path: string, updated: string[]): Promise<boolean> {
    const before = this.#notes.get(path);
    const note = await readNote(join(this.root, ...path.split('/')), this.root).catch(() => null);
    if (!note) return false; // Deleted between the event and the read; a later event removes it.
    this.#notes.set(path, note);
    this.#index.add(path, indexFields(note));
    updated.push(path);
    return !before || before.title !== note.title || before.tags.join('\0') !== note.tags.join('\0');
  }

  #reloadAndDiff(): Promise<RefreshResult> {
    return this.#exclusive(async () => {
      const before = this.#notes;
      await this.#loadNow();
      const removed = [...before.keys()].filter((p) => !this.#notes.has(p));
      const updated = [...this.#notes.keys()];
      return { updated, removed, listChanged: true };
    });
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

async function readNote(abs: string, root: string): Promise<Note> {
  const [raw, info] = await Promise.all([readFile(abs, 'utf8'), stat(abs)]);
  return parseNote(raw, toPosix(relative(root, abs)), info.mtime);
}

function indexFields(note: Note) {
  return [
    { text: note.title, weight: 3 },
    { text: note.tags.join(' '), weight: 2 },
    { text: note.headings.join(' '), weight: 2 },
    { text: note.body, weight: 1 },
  ];
}

/**
 * Lower-cased path, path without `.md`, file stem and title -> note path.
 * Notes are visited in path order, so when two notes share an alias the last
 * one wins, whether the map is built by `load()` or after a `refresh()`.
 */
function buildAliases(notes: ReadonlyMap<string, Note>): Map<string, string> {
  const aliases = new Map<string, string>();
  for (const path of [...notes.keys()].sort()) {
    const note = notes.get(path) as Note;
    aliases.set(path.toLowerCase(), path);
    aliases.set(path.toLowerCase().replace(/\.md$/, ''), path);
    aliases.set(fileStem(path).toLowerCase(), path);
    aliases.set(note.title.toLowerCase(), path);
  }
  return aliases;
}

/** True if any folder between `root` and `rel` (exclusive) is a symbolic link or not a folder. */
async function hasSymlinkedParent(root: string, rel: string): Promise<boolean> {
  const parts = rel.split('/').slice(0, -1);
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    const info = await lstat(current).catch(() => null);
    if (!info || !info.isDirectory()) return true;
  }
  return false;
}

function isMarkdown(name: string): boolean {
  return /\.(md|markdown)$/i.test(name);
}

/** Hidden files and folders and `node_modules` are never indexed. */
function isIgnored(rel: string): boolean {
  return rel.split('/').some((part) => part.startsWith('.') || part === 'node_modules');
}

async function walk(dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(full)));
    else if (entry.isFile() && isMarkdown(entry.name)) out.push(full);
  }
  return out.sort();
}

function toPosix(p: string): string {
  return p.split(sep).join('/');
}
