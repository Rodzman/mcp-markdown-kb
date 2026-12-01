/**
 * A small in-memory BM25 index. Documents are added as weighted fields
 * (e.g. title counts more than body) and queried with free text.
 */
export interface SearchHit<Id> {
  readonly id: Id;
  readonly score: number;
}

const STOPWORDS = new Set([
  // English
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'has', 'he', 'in', 'is', 'it', 'its',
  'of', 'on', 'or', 'that', 'the', 'to', 'was', 'were', 'will', 'with', 'this', 'these', 'those',
  // Portuguese (written without accents, as tokens are compared after stripping them)
  'ao', 'aos', 'com', 'como', 'da', 'das', 'de', 'do', 'dos', 'em', 'essa', 'esse', 'esta', 'este', 'isso',
  'isto', 'mas', 'na', 'nas', 'no', 'nos', 'os', 'ou', 'para', 'pela', 'pelas', 'pelo', 'pelos', 'por',
  'que', 'se', 'um', 'uma', 'umas', 'uns',
]);

/**
 * Word segmentation for every script, including those written without spaces
 * (Chinese, Japanese, Thai). A fixed locale keeps results independent of the
 * machine's default locale.
 */
const SEGMENTER = new Intl.Segmenter('en', { granularity: 'word' });
/**
 * Combining diacritical marks (U+0300-U+036F) after a Latin or Greek letter,
 * once decomposed with NFKD. Only those are removed (`ação` -> `acao`,
 * `γειά` -> `γεια`): in Cyrillic `й` and `ё` are letters of their own.
 */
const DIACRITICS_RE = /(?<=[\p{Script=Latin}\p{Script=Greek}][\u0300-\u036f]*)[\u0300-\u036f]+/gu;
/** Anything that is not a letter, digit or combining mark splits a word (`snake_case`, `can't`, `3.14`). */
const SPLIT_RE = /[^\p{L}\p{N}\p{M}]+/u;
/** Scripts where a single character is often a whole word (Chinese/Japanese kanji, Korean syllables). */
const SINGLE_CHAR_WORD_RE = /^[\p{Script=Han}\p{Script=Hangul}]$/u;

interface Token {
  readonly term: string;
  /** Offset in the original text of the word the term came from. */
  readonly index: number;
}

/**
 * Split text into search terms with their position in the original text.
 * Words are found with `Intl.Segmenter`, lower-cased, stripped of accents on
 * Latin and Greek letters (`ação` -> `acao`), split again on punctuation, and filtered: stopwords and
 * one-character terms are dropped, except single Han or Hangul characters.
 */
function tokens(text: string): Token[] {
  const out: Token[] = [];
  for (const { segment, index, isWordLike } of SEGMENTER.segment(text)) {
    if (!isWordLike) continue;
    const normalized = segment.toLowerCase().normalize('NFKD').replace(DIACRITICS_RE, '').normalize('NFC');
    for (const term of normalized.split(SPLIT_RE)) {
      if (STOPWORDS.has(term)) continue;
      if (term.length > 1 || SINGLE_CHAR_WORD_RE.test(term)) out.push({ term, index });
    }
  }
  return out;
}

export function tokenize(text: string): string[] {
  return tokens(text).map((t) => t.term);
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

/**
 * Return a short excerpt around the first word of `text` that matches a query
 * term. Matching uses the same normalisation as the index, so `acao` finds `Ação`.
 */
export function snippet(text: string, query: string, radius = 80): string {
  const terms = new Set(tokenize(query));
  const at = terms.size === 0 ? -1 : (tokens(text).find((t) => terms.has(t.term))?.index ?? -1);
  const collapsed = (s: string) => s.replace(/\s+/g, ' ').trim();
  if (at === -1) return collapsed(text.slice(0, radius * 2)) + (text.length > radius * 2 ? '…' : '');
  const start = Math.max(0, at - radius);
  const end = Math.min(text.length, at + radius);
  return (start > 0 ? '…' : '') + collapsed(text.slice(start, end)) + (end < text.length ? '…' : '');
}
