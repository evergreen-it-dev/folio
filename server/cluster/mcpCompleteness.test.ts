/** MCP_TOOL_METADATA and MCP_METHOD_METADATA against what buildFolioMcpServer registers, in both directions. */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildFolioMcpServer } from '../mcp.js';
import { MCP_METHOD_METADATA, MCP_TOOL_METADATA, type RoutingMetadata } from './routeConfig.js';

let tools: Tool[] = [];
let methods: string[] = [];

beforeAll(async () => {
  const server = buildFolioMcpServer({
    user: { id: '00000000-0000-0000-0000-000000000001', email: 'agent@example.com', name: 'Agent', isAdmin: false, disabled: false, createdAt: new Date(0).toISOString() },
    scopes: ['read', 'write'],
    tokenId: 'completeness',
  });
  // Private in the SDK, and the only list that also shows a prompt or resource handler added later.
  methods = [...(server.server as unknown as { _requestHandlers: Map<string, unknown> })._requestHandlers.keys()];
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'mcp-completeness', version: '1.0.0' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  tools = (await client.listTools()).tools;
  await client.close();
});

const argumentOf = (meta: RoutingMetadata) => (meta.routing === 'space-scoped' && meta.space.in === 'argument' ? meta.space.name : undefined);

describe('MCP routing metadata', () => {
  it('lists exactly the registered tools', () => {
    expect(tools.length).toBeGreaterThan(50);
    expect(Object.keys(MCP_TOOL_METADATA).sort()).toEqual(tools.map((t) => t.name).sort());
  });

  it('lists exactly the methods the server answers, prompts and resources included', () => {
    expect(Object.keys(MCP_METHOD_METADATA).sort()).toEqual([...methods].sort());
  });

  it('finds the space of a tool only through an argument the tool requires', () => {
    const wrong = tools.filter(({ name, inputSchema }) => {
      const meta = MCP_TOOL_METADATA[name];
      if (!meta || meta.routing === 'any-pod' || meta.routing === 'space-create') return false;
      const argument = argumentOf(meta);
      return argument === undefined || !inputSchema.required?.includes(argument);
    });
    expect(wrong.map((t) => t.name)).toEqual([]);
  });
});
