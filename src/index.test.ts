import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as lib from './index.ts';
import { connectedClient, FIXTURES } from './test-helpers.ts';

describe('library entry point', () => {
  it('exports the public API without side effects', () => {
    for (const name of ['KnowledgeBase', 'createServer', 'parseNote', 'parseFrontmatter', 'extractInlineTags', 'fileStem', 'Bm25Index', 'tokenize', 'snippet']) {
      assert.equal(typeof (lib as Record<string, unknown>)[name], 'function', name);
    }
    assert.equal(lib.SERVER_NAME, 'markdown-kb');
  });

  it('reports the package.json version to MCP clients', async () => {
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    assert.equal(lib.SERVER_VERSION, pkg.version);

    const kb = new lib.KnowledgeBase(FIXTURES);
    await kb.load();
    const { client, close } = await connectedClient(kb);
    try {
      assert.deepEqual(client.getServerVersion(), { name: 'markdown-kb', version: pkg.version });
    } finally {
      await close();
    }
  });
});
