import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ResourceListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { KnowledgeBase, type RefreshResult } from './kb.ts';

const CLI = fileURLToPath(new URL('./cli.ts', import.meta.url));

async function write(root: string, rel: string, body: string): Promise<void> {
  await mkdir(dirname(join(root, rel)), { recursive: true });
  await writeFile(join(root, rel), body);
}

/** Reject if `promise` takes longer than `ms`, so a missing event fails the test instead of hanging it. */
function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

describe('KnowledgeBase.refresh', () => {
  let root: string;
  let kb: KnowledgeBase;

  beforeEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
    root = await mkdtemp(join(tmpdir(), 'mdkb-refresh-'));
    await write(root, 'a.md', '# Alpha\nfirst note about kiwis\n');
    await write(root, 'sub/b.md', '# Beta\nSee [[Alpha]].\n');
    kb = new KnowledgeBase(root);
    await kb.load();
  });

  after(() => rm(root, { recursive: true, force: true }));

  it('adds new notes and makes them searchable and linkable', async () => {
    await write(root, 'c.md', '# Gamma\nmangoes and [[Beta]]\n');
    const result = await kb.refresh(['c.md']);
    assert.deepEqual(result, { updated: ['c.md'], removed: [], listChanged: true });
    assert.equal(kb.search('mangoes')[0]?.path, 'c.md');
    assert.equal(kb.resolveLink('Gamma')?.path, 'c.md');
    assert.deepEqual(kb.backlinks('sub/b.md').map((n) => n.path), ['c.md']);
  });

  it('re-reads edited notes; body-only edits do not change the list', async () => {
    await write(root, 'a.md', '# Alpha\nnow about papayas\n');
    const body = await kb.refresh(['a.md']);
    assert.deepEqual(body, { updated: ['a.md'], removed: [], listChanged: false });
    assert.deepEqual(kb.search('kiwis'), []);
    assert.equal(kb.search('papayas')[0]?.path, 'a.md');

    await write(root, 'a.md', '# Alpha renamed\n#fruit papayas\n');
    const title = await kb.refresh(['a.md']);
    assert.equal(title.listChanged, true);
    assert.equal(kb.resolveLink('Alpha'), undefined);
    assert.equal(kb.resolveLink('Alpha renamed')?.path, 'a.md');
    assert.deepEqual(kb.list('fruit').map((n) => n.path), ['a.md']);
  });

  it('removes deleted notes, and follows renames reported as two paths', async () => {
    await rename(join(root, 'a.md'), join(root, 'z.md'));
    const result = await kb.refresh(['a.md', 'z.md']);
    assert.deepEqual(result, { updated: ['z.md'], removed: ['a.md'], listChanged: true });
    assert.equal(kb.get('a.md'), undefined);
    assert.equal(kb.resolveLink('Alpha')?.path, 'z.md');
  });

  it('handles folders that are moved or deleted as a whole', async () => {
    await rename(join(root, 'sub'), join(root, 'moved'));
    const moved = await kb.refresh(['sub', 'moved']);
    assert.deepEqual(moved, { updated: ['moved/b.md'], removed: ['sub/b.md'], listChanged: true });

    await rm(join(root, 'moved'), { recursive: true });
    const deleted = await kb.refresh(['moved']);
    assert.deepEqual(deleted, { updated: [], removed: ['moved/b.md'], listChanged: true });
    assert.deepEqual(kb.list().map((n) => n.path), ['a.md']);
  });

  it('handles a note file replaced by a folder of the same name, and the reverse', async () => {
    await rm(join(root, 'a.md'));
    await write(root, 'a.md/child.md', '# Child\n');
    const toFolder = await kb.refresh(['a.md']);
    assert.deepEqual(toFolder, { updated: ['a.md/child.md'], removed: ['a.md'], listChanged: true });

    await rm(join(root, 'a.md'), { recursive: true });
    await write(root, 'a.md', '# Alpha again\n');
    const toFile = await kb.refresh(['a.md']);
    assert.deepEqual(toFile, { updated: ['a.md'], removed: ['a.md/child.md'], listChanged: true });
    assert.deepEqual(kb.list().map((n) => n.path), ['a.md', 'sub/b.md']);
  });

  it('does not follow symbolic links, also in parent folders (like load)', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'mdkb-outside-'));
    try {
      await write(outside, 'secret.md', '# Secret\nhunter2\n');
      await symlink(outside, join(root, 'linked'));
      await symlink(join(outside, 'secret.md'), join(root, 'direct.md'));
      const result = await kb.refresh(['linked', 'linked/secret.md', 'direct.md']);
      assert.deepEqual(result, { updated: [], removed: [], listChanged: false });
      assert.deepEqual(kb.search('hunter2'), []);
      await kb.load();
      assert.deepEqual(kb.search('hunter2'), []);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('runs load() and refresh() one at a time, in call order', async () => {
    const done: string[] = [];
    const loading = kb.load().then(() => done.push('load'));
    await write(root, 'a.md', '# Alpha\nfresh guavas\n');
    const refreshing = kb.refresh(['a.md']).then(() => done.push('refresh'));
    await Promise.all([loading, refreshing]);
    assert.deepEqual(done, ['load', 'refresh']);
    assert.equal(kb.search('guavas')[0]?.path, 'a.md');
  });

  it('ignores hidden paths, node_modules, other files and paths outside the root', async () => {
    await write(root, '.obsidian/x.md', '# Hidden\n');
    await write(root, 'node_modules/pkg/readme.md', '# Pkg\n');
    await write(root, 'notes.txt', 'text');
    const result = await kb.refresh(['.obsidian/x.md', 'node_modules/pkg/readme.md', 'notes.txt', '../etc/passwd', '']);
    assert.deepEqual(result, { updated: [], removed: [], listChanged: false });
    assert.equal(kb.size, 2);
  });
});

describe('KnowledgeBase.watch', () => {
  let root: string;
  let kb: KnowledgeBase;

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'mdkb-watch-'));
    await write(root, 'a.md', '# Alpha\n');
    kb = new KnowledgeBase(root);
    await kb.load();
  });

  after(() => rm(root, { recursive: true, force: true }));

  it('refreshes notes created in nested folders, debounced into one change', async () => {
    const changes: RefreshResult[] = [];
    let resolveChange: (r: RefreshResult) => void = () => {};
    const changed = new Promise<RefreshResult>((resolve) => (resolveChange = resolve));
    const watcher = kb.watch({
      debounceMs: 50,
      onChange: (r) => {
        changes.push(r);
        if (kb.get('deep/er/c.md') && kb.get('b.md')) resolveChange(r);
      },
      onError: (error) => assert.fail(String(error)),
    });
    try {
      await write(root, 'b.md', '# Beta\nwatched kumquats\n');
      await write(root, 'deep/er/c.md', '# Gamma\n');
      await within(changed, 5000, 'the watcher to pick up both notes');
      assert.equal(kb.search('kumquats')[0]?.path, 'b.md');
      assert.ok(changes.every((c) => c.listChanged));
    } finally {
      watcher.close();
    }
  });
});

describe('CLI watch mode', () => {
  let root: string;

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'mdkb-cli-'));
    await write(root, 'a.md', '# Alpha\n');
  });

  after(() => rm(root, { recursive: true, force: true }));

  it('notifies clients with resources/list_changed when a note is added', async () => {
    const transport = new StdioClientTransport({ command: process.execPath, args: [CLI, root], stderr: 'pipe' });
    const client = new Client({ name: 'watch-test', version: '0.0.0' });
    let resolveNotified: () => void = () => {};
    const notified = new Promise<void>((resolve) => (resolveNotified = resolve));
    client.setNotificationHandler(ResourceListChangedNotificationSchema, () => resolveNotified());
    await client.connect(transport);
    try {
      await write(root, 'new.md', '# Fresh note\n');
      await within(notified, 5000, 'resources/list_changed');
      const { resources } = await client.listResources();
      assert.ok(resources.some((r) => r.uri === 'note:///new.md'));
    } finally {
      await client.close();
    }
  });

  it('exits when the client closes stdin, even while watching', async () => {
    const child = spawn(process.execPath, [CLI, root], { stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    const exited = once(child, 'exit');
    child.stdin.end();
    try {
      const [code] = await within(exited, 5000, 'the server to exit');
      assert.equal(code, 0);
      assert.match(stderr, /watching for changes/);
    } finally {
      child.kill();
    }
  });

  it('does not watch with --no-watch', async () => {
    const transport = new StdioClientTransport({ command: process.execPath, args: [CLI, '--no-watch', root], stderr: 'pipe' });
    let stderr = '';
    transport.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    const client = new Client({ name: 'no-watch-test', version: '0.0.0' });
    await client.connect(transport);
    try {
      // The banner is written before the server connects, so it is complete once connect() returns.
      assert.match(stderr, /indexed \d+ notes/);
      assert.doesNotMatch(stderr, /watching/);
    } finally {
      await client.close();
    }
  });
});
