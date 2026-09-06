import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Bm25Index, snippet, tokenize } from './search.ts';

describe('tokenize', () => {
  it('lower-cases, strips punctuation and diacritics, drops stopwords and single chars', () => {
    assert.deepEqual(tokenize('The Café is at 5 o-clock!'), ['cafe', 'clock']);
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

  it('falls back to the beginning when nothing matches', () => {
    assert.equal(snippet('short text', 'zzz'), 'short text');
  });
});
