import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadFixtureKb } from './test-helpers.ts';

describe('KnowledgeBase', () => {
  it('indexes only markdown files, recursively, with posix paths', async () => {
    const kb = await loadFixtureKb();
    assert.deepEqual(
      kb.list().map((n) => n.path),
      ['projects/api-gateway.md', 'rate-limiting.md', 'recipe.md', 'redis-notes.md'],
    );
  });

  it('searches with title boost and tag filter', async () => {
    const kb = await loadFixtureKb();
    const hits = kb.search('redis');
    assert.equal(hits[0]?.path, 'redis-notes.md');
    assert.ok(hits[0]?.snippet.toLowerCase().includes('redis'));

    const cooking = kb.search('bake fold', { tag: 'cooking' });
    assert.deepEqual(cooking.map((h) => h.path), ['recipe.md']);
    assert.deepEqual(kb.search('redis', { tag: 'cooking' }), []);
  });

  it('resolves wikilinks by title, by file stem and by path, and computes backlinks', async () => {
    const kb = await loadFixtureKb();
    assert.equal(kb.resolveLink('Redis notes')?.path, 'redis-notes.md');
    assert.equal(kb.resolveLink('redis-notes')?.path, 'redis-notes.md');
    assert.equal(kb.resolveLink('projects/API gateway')?.path, undefined); // title differs in case only? no: alias is title
    assert.equal(kb.resolveLink('api-gateway')?.path, 'projects/api-gateway.md');
    assert.equal(kb.resolveLink('projects/api-gateway.md')?.path, 'projects/api-gateway.md');

    assert.deepEqual(kb.backlinks('redis-notes.md').map((n) => n.path), ['projects/api-gateway.md', 'rate-limiting.md']);
    assert.deepEqual(kb.backlinks('rate-limiting.md').map((n) => n.path), ['projects/api-gateway.md']);
    assert.deepEqual(kb.backlinks('recipe.md'), []);
  });

  it('counts tags', async () => {
    const kb = await loadFixtureKb();
    assert.deepEqual(kb.tags(), [
      { tag: 'backend', count: 2 },
      { tag: 'algorithms', count: 1 },
      { tag: 'cooking', count: 1 },
      { tag: 'databases', count: 1 },
    ]);
  });

  it('refuses paths that escape the root', async () => {
    const kb = await loadFixtureKb();
    assert.equal(kb.get('../../etc/passwd'), undefined);
    assert.equal(kb.get('/etc/passwd'), undefined);
    assert.equal(kb.get('./recipe.md')?.path, 'recipe.md');
  });
});
