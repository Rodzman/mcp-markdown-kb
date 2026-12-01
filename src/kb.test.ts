import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { KnowledgeBase } from './kb.ts';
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

  describe('relative markdown links', () => {
    let root: string;
    let kb: KnowledgeBase;

    before(async () => {
      root = await mkdtemp(join(tmpdir(), 'mdkb-links-'));
      const files: Record<string, string> = {
        'rate.md': '# Rate\n',
        'other.md': '# Other\n',
        'sub/child.md': '# Child\nSee [rate](../rate.md) and [sibling](./sibling.md#top) and [same](sibling.md). Spaces: [n](minha%20nota.md) [n2](<minha nota.md>).\n',
        'sub/minha nota.md': '# Minha nota\n',
        'sub/sibling.md': '# Sibling\nRoot-relative [other](/other.md).\n',
        'sub/deep/leaf.md': '# Leaf\nUp two: [rate](../../rate.md). Escapes root: [other](../../../outside/other.md). External: [x](https://example.com/rate.md).\n',
        'projects/legacy.md': '# Legacy\nWritten from the root: [sibling](sub/sibling.md).\n',
      };
      for (const [rel, body] of Object.entries(files)) {
        await mkdir(dirname(join(root, rel)), { recursive: true });
        await writeFile(join(root, rel), body);
      }
      kb = new KnowledgeBase(root);
      await kb.load();
    });

    after(() => rm(root, { recursive: true, force: true }));

    it('resolves ../ from the linking note folder (sub/ -> ../rate.md)', () => {
      assert.equal(kb.resolveMarkdownLink('../rate.md', 'sub/child.md')?.path, 'rate.md');
      assert.deepEqual(
        kb.backlinks('rate.md').map((n) => n.path),
        ['sub/child.md', 'sub/deep/leaf.md'],
      );
    });

    it('resolves ./ and bare names against the note folder, / against the root', () => {
      assert.equal(kb.resolveMarkdownLink('./sibling.md', 'sub/child.md')?.path, 'sub/sibling.md');
      assert.equal(kb.resolveMarkdownLink('sibling.md', 'sub/child.md')?.path, 'sub/sibling.md');
      assert.equal(kb.resolveMarkdownLink('/other.md', 'sub/sibling.md')?.path, 'other.md');
    });

    it('falls back to root-relative resolution for links that worked before', () => {
      assert.equal(kb.resolveMarkdownLink('sub/sibling.md', 'projects/legacy.md')?.path, 'sub/sibling.md');
      assert.deepEqual(
        kb.backlinks('sub/sibling.md').map((n) => n.path),
        ['projects/legacy.md', 'sub/child.md'],
      );
    });

    it('resolves links to file names with spaces (%20 and <...>)', () => {
      assert.deepEqual(kb.backlinks('sub/minha nota.md').map((n) => n.path), ['sub/child.md']);
    });

    it('falls back to the file name when a link escapes the root, and ignores URLs', () => {
      assert.equal(kb.resolveMarkdownLink('../../../outside/other.md', 'sub/deep/leaf.md')?.path, 'other.md');
      assert.equal(kb.resolveMarkdownLink('https://example.com/rate.md', 'sub/deep/leaf.md'), undefined);
      assert.equal(kb.resolveMarkdownLink('../missing.md', 'sub/child.md'), undefined);
    });
  });

  describe('links inside code', () => {
    let root: string;
    let kb: KnowledgeBase;

    before(async () => {
      root = await mkdtemp(join(tmpdir(), 'mdkb-code-'));
      const files: Record<string, string> = {
        'target.md': '# Target\n',
        'real.md': '# Real\nSee [[Target]].\n',
        'fenced.md': '# Fenced\n```\n[[Target]] [t](target.md)\n```\n',
        'inline.md': '# Inline\nWrite `[[Target]]` or `[t](target.md)`.\n',
      };
      for (const [rel, body] of Object.entries(files)) await writeFile(join(root, rel), body);
      kb = new KnowledgeBase(root);
      await kb.load();
    });

    after(() => rm(root, { recursive: true, force: true }));

    it('does not count links in fenced or inline code as backlinks', () => {
      assert.deepEqual(kb.backlinks('target.md').map((n) => n.path), ['real.md']);
    });
  });
});
