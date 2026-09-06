/**
 * A small in-memory BM25 index. Documents are added as weighted fields
 * (e.g. title counts more than body) and queried with free text.
 */
export interface SearchHit<Id> {
  readonly id: Id;
  readonly score: number;
}

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'has', 'he', 'in', 'is', 'it', 'its',
  'of', 'on', 'or', 'that', 'the', 'to', 'was', 'were', 'will', 'with', 'this', 'these', 'those',
]);

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '') // strip diacritics
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

export interface Bm25Options {
  /** Term-frequency saturation. Typical 1.2 to 2.0. */
  readonly k1?: number;
  /** Length normalisation. 0 = none, 1 = full. */
  readonly b?: number;
}

export class Bm25Index<Id> {
  readonly #k1: number;
  readonly #b: number;
  /** term -> (doc -> weighted term frequency) */
  readonly #postings = new Map<string, Map<Id, number>>();
  readonly #docLength = new Map<Id, number>();
  #totalLength = 0;

  constructor(options: Bm25Options = {}) {
    this.#k1 = options.k1 ?? 1.5;
    this.#b = options.b ?? 0.75;
  }

  get size(): number {
    return this.#docLength.size;
  }

  /** Add or replace a document. Each field's tokens are counted `weight` times. */
  add(id: Id, fields: ReadonlyArray<{ text: string; weight?: number }>): void {
    if (this.#docLength.has(id)) this.remove(id);
    let length = 0;
    for (const field of fields) {
      const weight = field.weight ?? 1;
      for (const term of tokenize(field.text)) {
        length += weight;
        let posting = this.#postings.get(term);
        if (!posting) {
          posting = new Map();
          this.#postings.set(term, posting);
        }
        posting.set(id, (posting.get(id) ?? 0) + weight);
      }
    }
    this.#docLength.set(id, length);
    this.#totalLength += length;
  }

  remove(id: Id): void {
    const length = this.#docLength.get(id);
    if (length === undefined) return;
    this.#docLength.delete(id);
    this.#totalLength -= length;
    for (const [term, posting] of this.#postings) {
      if (posting.delete(id) && posting.size === 0) this.#postings.delete(term);
    }
  }

  search(query: string, limit = 10): SearchHit<Id>[] {
    const terms = [...new Set(tokenize(query))];
    if (terms.length === 0 || this.size === 0) return [];
    const n = this.size;
    const avgLength = this.#totalLength / n;
    const scores = new Map<Id, number>();

    for (const term of terms) {
      const posting = this.#postings.get(term);
      if (!posting) continue;
      const df = posting.size;
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
      for (const [id, tf] of posting) {
        const dl = this.#docLength.get(id) ?? 0;
        const norm = this.#k1 * (1 - this.#b + this.#b * (dl / avgLength));
        const score = idf * ((tf * (this.#k1 + 1)) / (tf + norm));
        scores.set(id, (scores.get(id) ?? 0) + score);
      }
    }

    return [...scores.entries()]
      .map(([id, score]) => ({ id, score }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }
}

/** Return a short excerpt around the first occurrence of any query term. */
export function snippet(text: string, query: string, radius = 80): string {
  const terms = tokenize(query);
  const lower = text.toLowerCase();
  let at = -1;
  for (const term of terms) {
    const i = lower.indexOf(term);
    if (i !== -1 && (at === -1 || i < at)) at = i;
  }
  const collapsed = (s: string) => s.replace(/\s+/g, ' ').trim();
  if (at === -1) return collapsed(text.slice(0, radius * 2)) + (text.length > radius * 2 ? '…' : '');
  const start = Math.max(0, at - radius);
  const end = Math.min(text.length, at + radius);
  return (start > 0 ? '…' : '') + collapsed(text.slice(start, end)) + (end < text.length ? '…' : '');
}
