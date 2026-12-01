import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { extractInlineTags, parseFrontmatter, parseNote } from './markdown.ts';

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
    assert.deepEqual(note.wikilinks, ['Other Note', 'Third']);
    assert.deepEqual(note.markdownLinks, ['./sub/doc.md']);
    assert.equal(note.body.startsWith('# Top'), true);
    assert.equal(note.modifiedAt, when.toISOString());
    assert.ok(note.wordCount > 5);
  });

  it('accepts a comma-separated tags string', () => {
    assert.deepEqual(parseNote('---\ntags: x, y\n---\n', 'n.md', when).tags, ['x', 'y']);
  });
});

describe('extractInlineTags', () => {
  it('finds Obsidian-style #tags at line start or after whitespace, normalised and deduplicated', () => {
    assert.deepEqual(
      extractInlineTags('#Idea at the start, then #idea again and #projeto/alfa.\nTabs\t#tab_1 and #kebab-case; nested #a/b/ trailing slash.'),
      ['idea', 'projeto/alfa', 'tab_1', 'kebab-case', 'a/b'],
    );
  });

  it('accepts non-ASCII letters', () => {
    assert.deepEqual(extractInlineTags('Notas sobre #ação e #café'), ['ação', 'café']);
  });

  it('ignores heading lines, including tags written inside a heading', () => {
    assert.deepEqual(extractInlineTags('# Title\n## Notes #inheading\n   ### Indented #alsoheading\nbody #kept'), ['kept']);
  });

  it('ignores fenced code blocks with ``` and ~~~, including longer and unclosed fences', () => {
    const body = [
      '#before',
      '```sh',
      '# comment #notatag',
      '```',
      '~~~',
      '#nottag',
      '~~~',
      '````md',
      '```',
      '#stillcode',
      '````',
      '#after',
      '```',
      '#unclosed',
    ].join('\n');
    assert.deepEqual(extractInlineTags(body), ['before', 'after']);
  });

  it('ignores inline code, URL fragments, wikilink and md-link anchors, entities, escapes and numbers', () => {
    const body =
      'Use `#include` and ``a `#b` c``; see https://x.com/page#frag, [[Note#Heading]], [d](doc.md#sec), &#123;, \\#escaped, issue #123, #2024/11 and #real.';
    assert.deepEqual(extractInlineTags(body), ['real']);
  });
});

describe('parseNote tags', () => {
  it('merges frontmatter tags with inline #tags, without duplicates', () => {
    const note = parseNote(['---', 'tags: [Backend]', '---', '# Heading #nope', 'Body #backend #redis', '```', '#code', '```'].join('\n'), 'n.md', when);
    assert.deepEqual(note.tags, ['backend', 'redis']);
  });
});

describe('headings', () => {
  it('ignores heading-like lines inside fenced code blocks', () => {
    const note = parseNote(['# Real', '```sh', '# just a comment', '```', '~~~', '## also code', '~~~', '## Second'].join('\n'), 'n.md', when);
    assert.deepEqual(note.headings, ['Real', 'Second']);
  });

  it('does not take the title from a comment inside a code block', () => {
    assert.equal(parseNote(['```py', '# comment', '```', 'text'].join('\n'), 'dir/my-note.md', when).title, 'my-note');
  });

  it('parses setext headings, including multi-line ones', () => {
    const note = parseNote(['Title', '=====', '', 'Two', 'lines', '---', '', 'body'].join('\n'), 'n.md', when);
    assert.deepEqual(note.headings, ['Title', 'Two lines']);
    assert.equal(note.title, 'Title');
  });

  it('does not treat thematic breaks, list items, quotes or indented code as setext headings', () => {
    const body = ['para', '', '---', '- item', '---', '> quote', '---', '    indented code', '---', '* item', '  continued', '---'].join('\n');
    assert.deepEqual(parseNote(body, 'n.md', when).headings, []);
  });

  it('follows CommonMark for ATX closing sequences and indentation', () => {
    const note = parseNote(['# Learn C#', '## Title ##', '   ### Indented', '    # four spaces is code', '#5 bolts is text', '#'].join('\n'), 'n.md', when);
    assert.deepEqual(note.headings, ['Learn C#', 'Title', 'Indented']);
  });
});

describe('inline tags, extended', () => {
  it('ignores tags written in setext heading lines', () => {
    assert.deepEqual(extractInlineTags(['Big #nope', '===', 'body #yes'].join('\n')), ['yes']);
  });

  it('accepts a tag right after an opening parenthesis', () => {
    assert.deepEqual(extractInlineTags('Done (#paren) but not [#bracket] or a#b'), ['paren']);
  });
});

describe('markdown link targets', () => {
  it('decodes %20, accepts <...> destinations, drops anchors and titles', () => {
    const note = parseNote(
      '[a](minha%20nota.md) [b](<outra nota.md#sec>) [c](x.md "Title") [d](y.md#top \'t\') [e](bad%zz.md) [f](no spaces allowed.md)',
      'n.md',
      when,
    );
    assert.deepEqual(note.markdownLinks, ['minha nota.md', 'outra nota.md', 'x.md', 'y.md', 'bad%zz.md']);
  });
});

describe('links and code', () => {
  it('ignores links in fenced code blocks (``` and ~~~, longer and unclosed fences)', () => {
    const note = parseNote(
      [
        'Real [[Kept]] and [k](kept.md).',
        '```',
        '[[InBackticks]] [x](backticks.md)',
        '```',
        '~~~~md',
        '[[InTildes]] [y](tildes.md)',
        '~~~~',
        'After [[AlsoKept]].',
        '````',
        '[[Unclosed]] [z](unclosed.md)',
      ].join('\n'),
      'n.md',
      when,
    );
    assert.deepEqual(note.wikilinks, ['Kept', 'AlsoKept']);
    assert.deepEqual(note.markdownLinks, ['kept.md']);
    assert.deepEqual(note.links, ['Kept', 'AlsoKept', 'kept.md']);
  });

  it('ignores links in inline code, including double-backtick spans', () => {
    const note = parseNote('Use `[[Literal]]` or ``[a](lit.md)`` but see [[Real]] and [b](real.md).', 'n.md', when);
    assert.deepEqual(note.wikilinks, ['Real']);
    assert.deepEqual(note.markdownLinks, ['real.md']);
  });

  it('keeps links whose text is inline code', () => {
    const note = parseNote('See [`config.md`](config.md).', 'n.md', when);
    assert.deepEqual(note.markdownLinks, ['config.md']);
  });

  it('keeps links in ATX and setext headings', () => {
    const note = parseNote(['## See [[Atx Link]]', 'About [doc](setext.md)', '---', 'body'].join('\n'), 'n.md', when);
    assert.deepEqual(note.wikilinks, ['Atx Link']);
    assert.deepEqual(note.markdownLinks, ['setext.md']);
  });

  it('leaves the body, word count and inline tags unchanged', () => {
    const raw = ['Text #tag', '```', '[[Code]] #notag', '```'].join('\n');
    const note = parseNote(raw, 'n.md', when);
    assert.equal(note.body, raw);
    assert.ok(note.body.includes('[[Code]]'));
    assert.deepEqual(note.tags, ['tag']);
    assert.equal(note.wordCount, 6);
  });
});
