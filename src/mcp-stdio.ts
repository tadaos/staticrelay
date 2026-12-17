// Serves the relay's MCP over stdio, for an ACP agent that only takes stdio
// servers: each `tools/list` and `tools/call` goes to the engine's local HTTP
// endpoint, whose private URL comes in the environment (never in the
// arguments, never in what this prints). Ends when stdin closes, whatever it
// is waiting for.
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

// The end of stdin is the end, also while the connection to the relay is still being made.
process.stdin.on('end', () => process.exit(0));
process.stdin.on('close', () => process.exit(0));

const client = new Client({ name: 'strelay-mcp-stdio', version: VERSION });
const server = new Server({ name: 'relay', version: VERSION }, { capabilities: { tools: {} } });
// Made once, in the background: stdin is read from the start, so its end is seen meanwhile.
const connected = client.connect(new StreamableHTTPClientTransport(new URL(url))).catch((error: unknown) => {
  // Not the error's own text: it may carry the URL.
  console.error(`could not reach the relay's MCP endpoint (${error instanceof Error ? error.name : 'error'})`);
  process.exit(1);
});
server.setRequestHandler(ListToolsRequestSchema, async (request) => {
  await connected;
  return client.listTools(request.params);
});
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  await connected;
  return client.callTool(request.params, undefined, { timeout: CALL_TIMEOUT_MS });
});
await server.connect(new StdioServerTransport());
