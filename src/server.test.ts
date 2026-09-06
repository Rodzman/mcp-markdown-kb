import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { connectedClient, firstText, loadFixtureKb } from './test-helpers.ts';

describe('MCP server', () => {
  it('advertises the tools and validates input', async () => {
    const kb = await loadFixtureKb();
    const { client, close } = await connectedClient(kb);
    try {
      const { tools } = await client.listTools();
      assert.deepEqual(
        tools.map((t) => t.name).sort(),
        ['get_backlinks', 'list_notes', 'list_tags', 'read_note', 'reindex', 'search_notes'],
      );
      const bad = await client.callTool({ name: 'search_notes', arguments: { query: '' } });
      assert.equal(bad.isError, true);
    } finally {
      await close();
    }
  });

  it('search_notes returns ranked hits as JSON', async () => {
    const kb = await loadFixtureKb();
    const { client, close } = await connectedClient(kb);
    try {
      const result = await client.callTool({ name: 'search_notes', arguments: { query: 'token bucket', limit: 2 } });
      const hits = JSON.parse(firstText(result)) as Array<{ path: string; score: number }>;
      assert.equal(hits[0]?.path, 'rate-limiting.md');
      assert.ok(hits.length <= 2);
    } finally {
      await close();
    }
  });

  it('read_note returns body and metadata, and errors on unknown paths', async () => {
    const kb = await loadFixtureKb();
    const { client, close } = await connectedClient(kb);
    try {
      const ok = await client.callTool({ name: 'read_note', arguments: { path: 'projects/api-gateway.md' } });
      const note = JSON.parse(firstText(ok)) as { title: string; body: string; links: string[] };
      assert.equal(note.title, 'API gateway');
      assert.ok(note.body.includes('Design doc'));
      assert.deepEqual(note.links, ['Rate limiting strategies', 'redis-notes']);

      const missing = await client.callTool({ name: 'read_note', arguments: { path: 'nope.md' } });
      assert.equal(missing.isError, true);
    } finally {
      await close();
    }
  });

  it('get_backlinks and list_tags work end to end', async () => {
    const kb = await loadFixtureKb();
    const { client, close } = await connectedClient(kb);
    try {
      const back = JSON.parse(firstText(await client.callTool({ name: 'get_backlinks', arguments: { path: 'rate-limiting.md' } })));
      assert.deepEqual(back, [{ path: 'projects/api-gateway.md', title: 'API gateway' }]);
      const tags = JSON.parse(firstText(await client.callTool({ name: 'list_tags', arguments: {} })));
      assert.equal(tags[0].tag, 'backend');
    } finally {
      await close();
    }
  });

  it('exposes notes as resources and reads them by URI', async () => {
    const kb = await loadFixtureKb();
    const { client, close } = await connectedClient(kb);
    try {
      const { resources } = await client.listResources();
      const uris = resources.map((r) => r.uri).sort();
      assert.deepEqual(uris, [
        'note:///projects/api-gateway.md',
        'note:///rate-limiting.md',
        'note:///recipe.md',
        'note:///redis-notes.md',
      ]);
      const read = await client.readResource({ uri: 'note:///projects/api-gateway.md' });
      const content = read.contents[0] as { text?: string; mimeType?: string };
      assert.equal(content.mimeType, 'text/markdown');
      assert.ok(content.text?.includes('# API gateway'));
    } finally {
      await close();
    }
  });
});
