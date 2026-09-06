import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { KnowledgeBase } from './kb.ts';
import { createServer } from './server.ts';

export const FIXTURES = fileURLToPath(new URL('../test/fixtures/notes/', import.meta.url));

export async function loadFixtureKb(): Promise<KnowledgeBase> {
  const kb = new KnowledgeBase(FIXTURES);
  await kb.load();
  return kb;
}

/** Spin up the server and a client joined by an in-memory transport. */
export async function connectedClient(kb: KnowledgeBase): Promise<{ client: Client; close: () => Promise<void> }> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createServer(kb);
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

export function firstText(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  const first = content[0];
  if (!first || first.type !== 'text' || first.text === undefined) throw new Error('expected text content');
  return first.text;
}
