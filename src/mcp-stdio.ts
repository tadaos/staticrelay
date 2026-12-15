// Serves the relay's MCP over stdio, for an ACP agent that only takes stdio
// servers: each `tools/list` and `tools/call` goes to the engine's local HTTP
// endpoint, whose private URL comes in the environment (never in the
// arguments, never in what this prints). Ends when stdin closes.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { VERSION } from './version.ts';

/** The same name as in `src/adapters/acp.ts`, which sets it. */
const MCP_URL_ENV = 'STRELAY_MCP_URL';
/** An `ask` lasts as long as the other agent's whole turn. */
const CALL_TIMEOUT_MS = 2 * 60 * 60 * 1000;

const url = process.env[MCP_URL_ENV];
delete process.env[MCP_URL_ENV];
if (!url) {
  console.error(`${MCP_URL_ENV} is not set`);
  process.exit(2);
}

const client = new Client({ name: 'strelay-mcp-stdio', version: VERSION });
const server = new Server({ name: 'relay', version: VERSION }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, (request) => client.listTools(request.params));
server.setRequestHandler(CallToolRequestSchema, (request) =>
  client.callTool(request.params, undefined, { timeout: CALL_TIMEOUT_MS }),
);

process.stdin.on('end', () => process.exit(0));
try {
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
} catch (error) {
  // Not the error's own text: it may carry the URL.
  console.error(`could not reach the relay's MCP endpoint (${error instanceof Error ? error.name : 'error'})`);
  process.exit(1);
}
await server.connect(new StdioServerTransport());
