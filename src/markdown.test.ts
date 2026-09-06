import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseFrontmatter, parseNote } from './markdown.ts';

const when = new Date('2026-01-01T00:00:00Z');

describe('parseFrontmatter', () => {
  it('parses scalars, inline lists and block lists', () => {
    const fm = parseFrontmatter(['title: "Hello: world"', 'tags: [a, "b", c]', 'authors:', '  - ann', "  - 'bob'", 'draft: true'].join('\n'));
    assert.deepEqual(fm, { title: 'Hello: world', tags: ['a', 'b', 'c'], authors: ['ann', 'bob'], draft: 'true' });
  });

  it('ignores comments and blank lines', () => {
    assert.deepEqual(parseFrontmatter('# note\n\nkey: v\n'), { key: 'v' });
  });
});

describe('parseNote', () => {
  it('prefers frontmatter title, then first heading, then file stem', () => {
    assert.equal(parseNote('---\ntitle: FM\n---\n# H1\n', 'a.md', when).title, 'FM');
    assert.equal(parseNote('# H1\ntext', 'a.md', when).title, 'H1');
    assert.equal(parseNote('just text', 'dir/my-note.md', when).title, 'my-note');
  });

  it('extracts headings, normalised tags, wikilinks and relative md links', () => {
    const note = parseNote(
      ['---', 'tags: [Backend, backend, Algo]', '---', '# Top', 'See [[Other Note|alias]] and [[Third#section]] and [doc](./sub/doc.md#x).', '## Sub ##', ''].join('\n'),
      'n.md',
      when,
    );
    assert.deepEqual(note.headings, ['Top', 'Sub']);
    assert.deepEqual(note.tags, ['backend', 'algo']);
    assert.deepEqual(note.links, ['Other Note', 'Third', './sub/doc.md']);
    assert.equal(note.body.startsWith('# Top'), true);
    assert.equal(note.modifiedAt, when.toISOString());
    assert.ok(note.wordCount > 5);
  });

  it('accepts a comma-separated tags string', () => {
    assert.deepEqual(parseNote('---\ntags: x, y\n---\n', 'n.md', when).tags, ['x', 'y']);
  });
});
