// mock-mcp.mjs — minimal stdio MCP server exposing one echo tool, for the smoke test.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const server = new McpServer({ name: 'mock-mcp', version: '1.0.0' });

server.registerTool('echo', {
  title: 'echo',
  description: 'Echo the given text back.',
  inputSchema: { text: z.string().describe('text to echo') },
}, async ({ text }) => ({
  content: [{ type: 'text', text: `echo: ${text}` }],
}));

// negative tests: exit without answering, so the pending client call rejects
// on transport close and the manager flips the server to error state
server.registerTool('die', {
  title: 'die',
  description: 'Kill this MCP server process (negative test).',
  inputSchema: {},
}, async () => {
  process.exit(0);
});

await server.connect(new StdioServerTransport());
