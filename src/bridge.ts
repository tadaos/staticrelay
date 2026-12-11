import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import type { Engine } from './engine.ts';

export interface Bridge {
  urlFor(agent: string): string;
  close(): Promise<void>;
}

const text = (value: string, isError = false) => ({
  content: [{ type: 'text' as const, text: value }],
  isError,
});

/** The tools one specific agent sees. The caller is fixed by the URL, not by the model. */
function serverFor(engine: Engine, caller: string): McpServer {
  const server = new McpServer({ name: 'relay', version: '0.1.0' });
  const target = {
    agent: z.string().describe('Name of the agent to contact'),
    message: z.string().describe('Full message; include all the context the agent needs'),
  };

  server.registerTool(
    'list_agents',
    { description: 'List the agents you can contact, with their roles.', inputSchema: {} },
    async () => text(JSON.stringify(engine.peersOf(caller), null, 2)),
  );

  server.registerTool(
    'ask',
    {
      description:
        'Send a message to another agent and wait for its answer. Blocks until the agent finishes its turn; the result is its final message.',
      inputSchema: target,
    },
    async ({ agent, message }) => {
      try {
        return text(await engine.ask(caller, agent, message));
      } catch (error) {
        return text(error instanceof Error ? error.message : String(error), true);
      }
    },
  );

  server.registerTool(
    'send',
    {
      description:
        'Send a message to another agent without waiting. Returns as soon as the message is queued.',
      inputSchema: target,
    },
    async ({ agent, message }) => {
      try {
        engine.send(caller, agent, message);
        return text(`queued for ${agent}`);
      } catch (error) {
        return text(error instanceof Error ? error.message : String(error), true);
      }
    },
  );

  return server;
}

/** Loopback-only MCP endpoint, one URL per agent: /mcp/<agent>/<token>. */
export async function startBridge(engine: Engine): Promise<Bridge> {
  const token = randomBytes(16).toString('hex');

  const http = createServer(async (req, res) => {
    const [, root, caller, given] = (req.url ?? '').split('?')[0]!.split('/');
    if (root !== 'mcp' || given !== token || !caller || !engine.hasAgent(caller)) {
      res.writeHead(404).end();
      return;
    }
    if (req.method !== 'POST') {
      // Stateless server: no standalone SSE stream and no session to delete.
      res.writeHead(405, { Allow: 'POST' }).end();
      return;
    }
    const server = serverFor(engine, caller);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (error) {
      if (!res.headersSent) res.writeHead(500).end(String(error));
    }
  });
  // An `ask` stays open for as long as the other agent works.
  http.requestTimeout = 0;
  http.timeout = 0;

  await new Promise<void>((res, rej) => {
    http.once('error', rej);
    http.listen(0, '127.0.0.1', res);
  });
  const { port } = http.address() as AddressInfo;

  return {
    urlFor: (agent) => `http://127.0.0.1:${port}/mcp/${agent}/${token}`,
    close: () =>
      new Promise((res) => {
        http.closeAllConnections();
        http.close(() => res());
      }),
  };
}
