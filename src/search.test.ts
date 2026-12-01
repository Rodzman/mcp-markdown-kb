import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Bm25Index, snippet, tokenize } from './search.ts';

describe('tokenize', () => {
  it('lower-cases, strips punctuation and diacritics, drops stopwords and single chars', () => {
    assert.deepEqual(tokenize('The Café is at 5 o-clock!'), ['cafe', 'clock']);
  });

  it('keeps splitting Latin words on punctuation, as before', () => {
    assert.deepEqual(tokenize("snake_case can't 3.14 example.org"), ['snake', 'case', 'can', '14', 'example', 'org']);
  });

  it('indexes Cyrillic, Greek, Arabic, Hebrew, Devanagari and Korean words', () => {
    assert.deepEqual(tokenize('Привет, База знаний!'), ['привет', 'база', 'знаний']);
    assert.deepEqual(tokenize('Γειά σου κόσμε'), ['γεια', 'σου', 'κοσμε']);
    // Accents are stripped from Latin and Greek letters only: Cyrillic й, ё and ї stay.
    assert.deepEqual(tokenize('Ёж и йод, їжак'), ['ёж', 'йод', 'їжак']);
    // Several stacked marks are removed too.
    assert.deepEqual(tokenize('Ñandú, Ǻngström, ῷδή'), ['nandu', 'angstrom', 'ωδη']);
    assert.deepEqual(tokenize('مرحبا بالعالم'), ['مرحبا', 'بالعالم']);
    assert.deepEqual(tokenize('שלום עולם'), ['שלום', 'עולם']);
    assert.deepEqual(tokenize('हिन्दी भाषा'), ['हिन्दी', 'भाषा']);
    assert.deepEqual(tokenize('한국어 형태소 분석'), ['한국어', '형태소', '분석']);
  });

  it('splits Chinese, Japanese and Thai text written without spaces', () => {
    // Exact word boundaries come from the ICU dictionary, so only check that words come out.
    for (const text of ['我喜欢机器学习', '東京都に住んでいます', 'ภาษาไทยไม่มีช่องว่าง']) {
      const terms = tokenize(text);
      assert.ok(terms.length >= 2, `${text} -> ${JSON.stringify(terms)}`);
      assert.ok(terms.every((t) => text.includes(t)), `${text} -> ${JSON.stringify(terms)}`);
    }
  });

  it('keeps single Han and Hangul characters but drops other one-character terms', () => {
    assert.deepEqual(tokenize('水 집 x 5'), ['水', '집']);
  });

  it('drops common Portuguese words, written with or without accents', () => {
    assert.deepEqual(tokenize('A busca de notas para o projeto, com uma ação'), ['busca', 'notas', 'projeto', 'acao']);
  });
});

describe('Bm25Index', () => {
  it('ranks documents with more matching terms higher and ignores non-matches', () => {
    const idx = new Bm25Index<string>();
    idx.add('a', [{ text: 'redis sliding window counter' }]);
    idx.add('b', [{ text: 'redis is a database' }]);
    idx.add('c', [{ text: 'sourdough bread recipe' }]);

    const hits = idx.search('redis sliding window');
    assert.deepEqual(hits.map((h) => h.id), ['a', 'b']);
    assert.ok((hits[0]?.score ?? 0) > (hits[1]?.score ?? 0));
  });

  it('boosts weighted fields', () => {
    const idx = new Bm25Index<string>();
    idx.add('title-match', [{ text: 'kubernetes', weight: 3 }, { text: 'some unrelated body text here' }]);
    idx.add('body-match', [{ text: 'other title', weight: 3 }, { text: 'kubernetes mentioned once in body' }]);
    assert.equal(idx.search('kubernetes')[0]?.id, 'title-match');
  });

  it('rewards rare terms over common ones (idf)', () => {
    const idx = new Bm25Index<string>();
    for (let i = 0; i < 5; i++) idx.add(`common-${i}`, [{ text: 'common common common' }]);
    idx.add('rare', [{ text: 'common rare' }]);
    assert.equal(idx.search('rare common')[0]?.id, 'rare');
  });

  it('supports replace and remove', () => {
    const idx = new Bm25Index<string>();
    idx.add('x', [{ text: 'alpha' }]);
    idx.add('x', [{ text: 'beta' }]);
    assert.deepEqual(idx.search('alpha'), []);
    assert.equal(idx.search('beta')[0]?.id, 'x');
    idx.remove('x');
    assert.equal(idx.size, 0);
    assert.deepEqual(idx.search('beta'), []);
  });

  it('finds documents in non-Latin scripts', () => {
    const idx = new Bm25Index<string>();
    idx.add('ru', [{ text: 'Заметки о базе знаний' }]);
    idx.add('zh', [{ text: '自然语言处理很有趣' }]);
    idx.add('ja', [{ text: '機械学習の入門ノート' }]);
    idx.add('en', [{ text: 'natural language processing' }]);
    assert.deepEqual(idx.search('знаний').map((h) => h.id), ['ru']);
    assert.deepEqual(idx.search('语言处理').map((h) => h.id), ['zh']);
    assert.deepEqual(idx.search('機械学習').map((h) => h.id), ['ja']);
  });

  it('matches accented and unaccented spellings both ways', () => {
    const idx = new Bm25Index<string>();
    idx.add('pt', [{ text: 'Configuração da autenticação' }]);
    assert.equal(idx.search('configuracao')[0]?.id, 'pt');
    assert.equal(idx.search('AUTENTICAÇÃO')[0]?.id, 'pt');
  });

  it('returns nothing for empty or stopword-only queries', () => {
    const idx = new Bm25Index<string>();
    idx.add('x', [{ text: 'the thing' }]);
    assert.deepEqual(idx.search('the'), []);
    assert.deepEqual(idx.search('   '), []);
  });
});

describe('snippet', () => {
  it('centres on the first matching term and marks truncation', () => {
    const text = `${'lorem '.repeat(50)}NEEDLE here ${'ipsum '.repeat(50)}`;
    const s = snippet(text, 'needle', 20);
    assert.ok(s.startsWith('…') && s.endsWith('…'), s);
    assert.ok(s.toLowerCase().includes('needle'));
    assert.ok(s.length < 60);
  });

  it('centres on accented words when the query has no accents', () => {
    const text = `${'lorem '.repeat(50)}Ação aqui ${'ipsum '.repeat(50)}`;
    const s = snippet(text, 'acao', 20);
    assert.ok(s.includes('Ação'), s);
  });

  it('centres on words in non-Latin scripts', () => {
    const text = `${'текст '.repeat(40)}Иголка здесь ${'текст '.repeat(40)}`;
    assert.ok(snippet(text, 'иголка', 20).includes('Иголка'));
    const cjk = `${'あ'.repeat(200)}。機械学習の入門。${'い'.repeat(200)}`;
    assert.ok(snippet(cjk, '機械学習', 20).includes('機械学習'));
  });

  it('matches whole words only', () => {
    // `limit` is not a word of the text, so the snippet starts at the beginning.
    const text = `${'lorem '.repeat(50)}rate limiting ${'ipsum '.repeat(50)}`;
    assert.ok(snippet(text, 'limit', 20).startsWith('lorem'));
  });

  it('falls back to the beginning when nothing matches', () => {
    assert.equal(snippet('short text', 'zzz'), 'short text');
  });
});
